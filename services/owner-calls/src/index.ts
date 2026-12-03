import { createServer, type Server } from "node:http";

import { serve } from "@hono/node-server";

import { readConfig } from "./config.js";
import { hermesAssistant } from "./hermes/assistant.js";
import { buildApp } from "./http/app.js";
import type { Runtime } from "./http/runtime.js";
import { startBackstop } from "./jobs/backstop.js";
import { HandoffDeliveries } from "./jobs/handoff-deliveries.js";
import { OwnerCallTimers } from "./jobs/owner-call-timers.js";
import { RecordingJobs } from "./jobs/recordings.js";
import { vercelRecordingStore } from "./lib/blob.js";
import { createPool, createPrisma } from "./lib/prisma.js";
import {
  flushErrorReporting,
  initErrorReporting,
  reportError,
} from "./lib/report.js";
import {
  gatewayCallTranscription,
  gatewayTranscriptSpeakers,
} from "./recording/transcription.js";
import { createTelnyxVoice } from "./telnyx/client.js";
import { voiceAgentVoice } from "./voice/settings.js";
import { mediaStreamUpgrade } from "./voice/stream-handler.js";

// Royal's owner-calls service: Mili rings the owner for Hermes, from Hermes's
// own Telnyx number, on the Hermes server. See README.md.

/** A deploy waits this long for a call in progress (Mili's 15-minute ceiling + a bit). */
const DRAIN_TIMEOUT_MS = 16 * 60 * 1000;

function main(): void {
  const config = readConfig();
  initErrorReporting({
    dsn: config.sentryDsn,
    environment: config.environment,
    release: config.release,
  });
  for (const problem of config.problems) console.warn(`[config] ${problem}`);

  const pool = createPool(config.databaseUrl);
  // A dropped idle connection is not a crash; the pool replaces it.
  pool.on("error", (error) => {
    console.error("[db] idle connection error:", error.message);
  });
  const db = createPrisma(pool);

  const telnyx =
    config.telnyx && config.publicOrigin && config.streamSecret
      ? createTelnyxVoice({
          apiKey: config.telnyx.apiKey,
          connectionId: config.telnyx.connectionId,
          publicKey: config.telnyx.publicKey,
          publicOrigin: config.publicOrigin,
          streamSecret: config.streamSecret,
        })
      : null;
  const voiceAgent =
    telnyx !== null && config.streamSecret !== null && config.aiGateway;
  const assistant = hermesAssistant(config.hermes);
  const store = config.blobToken
    ? vercelRecordingStore(config.blobToken)
    : null;

  const timers = new OwnerCallTimers({
    blockedNumbers: config.blockedNumbers,
    db,
    from: config.telnyx?.fromNumber ?? null,
    voice: telnyx,
    voiceAgent,
  });
  const deliveries = new HandoffDeliveries({ assistant, db });
  const recordings = new RecordingJobs({
    db,
    put: store?.put ?? null,
    recordings: telnyx,
    speakers: config.aiGateway ? gatewayTranscriptSpeakers : undefined,
    transcribe:
      store && config.aiGateway ? gatewayCallTranscription(store) : null,
  });

  const runtime: Runtime = {
    assistant,
    config,
    db,
    deliveries,
    recordings,
    telnyx,
    timers,
    voiceAgent,
  };
  const app = buildApp(runtime);
  const media =
    telnyx && config.streamSecret
      ? mediaStreamUpgrade({
          assistant,
          db,
          onHandoffReady: (ids) => Promise.resolve(deliveries.start(ids)),
          streamSecret: config.streamSecret,
          telnyx,
          voice: voiceAgentVoice({
            OWNER_CALLS_VOICE: config.voice ?? undefined,
          }),
        })
      : null;

  const server = serve({
    createServer,
    fetch: app.fetch,
    hostname: config.host,
    port: config.port,
  }) as Server;
  server.on("upgrade", (request, socket, head) => {
    if (media) media.handle(request, socket, head);
    else socket.destroy();
  });
  console.info(
    `[owner-calls] listening on ${config.host}:${config.port} (calls ${telnyx ? "on" : "off"}, Mili ${voiceAgent ? "on" : "off"}, Agent Factory ${assistant ? "connected" : "not connected"})`,
  );

  const stopBackstop = startBackstop({ db, deliveries, recordings, timers });

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    console.info(`[owner-calls] ${signal}: stopping`);
    stopBackstop();
    timers.stop();
    server.close();
    // A call in progress is let finish (and its transcript written); what
    // else was waiting (a handoff's next try, a timer) the next process's
    // backstop finds in the database.
    if (media?.active()) {
      console.info(
        `[owner-calls] waiting for ${media.active()} call(s) in progress to end`,
      );
      await Promise.race([
        media.drained(),
        new Promise((resolve) => setTimeout(resolve, DRAIN_TIMEOUT_MS)),
      ]);
    }
    await flushErrorReporting();
    await db.$disconnect().catch(() => undefined);
    await pool.end().catch(() => undefined);
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("unhandledRejection", (reason) => {
    reportError(reason, { source: "process:unhandled-rejection" });
  });
}

try {
  main();
} catch (error) {
  console.error(
    "[owner-calls] failed to start:",
    error instanceof Error ? error.message : error,
  );
  void flushErrorReporting().finally(() => process.exit(1));
}
