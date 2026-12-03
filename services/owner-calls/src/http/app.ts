import { Hono } from "hono";

import { hermesApi } from "./api.js";
import type { Runtime } from "./runtime.js";
import { telnyxWebhook } from "./telnyx-webhook.js";

// The service's HTTP surface (the media stream's WebSocket upgrade is wired on
// the Node server in src/index.ts):
//
//   GET  /healthz        liveness and what is configured, no secrets; the
//                        deploy checks it before keeping a release
//   POST /telnyx/voice   Telnyx's signed call events (public, via Caddy)
//   /v1/*                Hermes's skill (loopback, bearer token)

export function buildApp(runtime: Runtime): Hono {
  const app = new Hono();

  app.get("/healthz", async (c) => {
    let database = "ok";
    try {
      await runtime.db.$queryRaw`SELECT 1`;
    } catch {
      database = "unreachable";
    }
    const body = {
      agentFactory: runtime.assistant !== null,
      api: runtime.config.apiToken !== null,
      calls: runtime.telnyx !== null,
      database,
      mili: runtime.voiceAgent,
      ok: database === "ok",
      pending: {
        handoffs: runtime.deliveries.size,
        recordings: runtime.recordings.size,
        timers: runtime.timers.size,
      },
      release: runtime.config.release,
    };
    // Only loopback sees the detail; Caddy does not route /healthz at all.
    return c.json(body, body.ok ? 200 : 503);
  });

  app.post("/telnyx/voice", telnyxWebhook(runtime));
  app.route("/v1", hermesApi(runtime));
  app.notFound((c) => c.text("Not found", 404));
  return app;
}
