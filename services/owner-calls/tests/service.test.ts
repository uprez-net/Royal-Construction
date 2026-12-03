import assert from "node:assert/strict";

import type { PrismaClient } from "@prisma/client";
import { test } from "vitest";

import { readConfig, type ServiceConfig } from "../src/config.js";
import { hermesApi } from "../src/http/api.js";
import type { Runtime } from "../src/http/runtime.js";
import {
  ARM_HORIZON_MS,
  OwnerCallTimers,
} from "../src/jobs/owner-call-timers.js";
import { recordingDb } from "./support/domain-harness.js";

// The parts that are this service's own: its configuration, the local API
// Hermes's skill calls, and the timers that ring scheduled calls.

const TOKEN = "t".repeat(40);
const BASE_ENV = {
  AI_GATEWAY_API_KEY: "gw",
  BLOB_READ_WRITE_TOKEN: "blob",
  DATABASE_URL: "postgresql://localhost/royal",
  HERMES_API_KEY: "hermes",
  OWNER_CALLS_API_TOKEN: TOKEN,
  OWNER_CALLS_STREAM_SECRET: "s".repeat(40),
  PUBLIC_ORIGIN: "https://calls.example",
  TELNYX_API_KEY: "KEY",
  TELNYX_CONNECTION_ID: "conn",
  TELNYX_FROM_NUMBER: "+61280009999",
  TELNYX_PUBLIC_KEY: "pk",
};

test("config: everything set is no problems; loopback by default", () => {
  const config = readConfig(BASE_ENV);
  assert.deepEqual(config.problems, []);
  assert.equal(config.host, "127.0.0.1");
  assert.equal(config.port, 8650);
  assert.equal(config.telnyx?.fromNumber, "+61280009999");
  assert.equal(config.hermes.server?.url, "http://127.0.0.1:8642/");
});

test("config: what is missing switches that part off and says so, without values", () => {
  const config = readConfig({
    ...BASE_ENV,
    OWNER_CALLS_API_TOKEN: "short",
    OWNER_CALLS_STREAM_SECRET: "",
    PUBLIC_ORIGIN: "http://calls.example",
    TELNYX_FROM_NUMBER: "0280009999",
  });
  assert.equal(config.apiToken, null);
  assert.equal(config.streamSecret, null);
  assert.equal(config.publicOrigin, null);
  assert.equal(config.telnyx, null);
  assert.equal(config.problems.length, 4);
  for (const problem of config.problems) {
    assert.doesNotMatch(problem, /short|0280009999/);
  }
  assert.throws(() => readConfig({}), /DATABASE_URL/);
});

function runtime(config: ServiceConfig = readConfig(BASE_ENV)): Runtime {
  const recorder = recordingDb({
    "ownerCall.findMany": [],
  });
  return {
    assistant: null,
    config,
    db: recorder.transactionalDb as unknown as PrismaClient,
    deliveries: { size: 0, start: () => 0 } as never,
    recordings: { enqueue: () => 0, size: 0 } as never,
    telnyx: null,
    timers: { arm: async () => 0, size: 0 } as never,
    voiceAgent: false,
  };
}

test("api: no token, a wrong token, or a request that came through the proxy is refused", async () => {
  const api = hermesApi(runtime());
  const none = await api.request("/handoffs/h-1");
  assert.equal(none.status, 401);
  const wrong = await api.request("/handoffs/h-1", {
    headers: { authorization: `Bearer ${"u".repeat(40)}` },
  });
  assert.equal(wrong.status, 401);
  const proxied = await api.request("/handoffs/h-1", {
    headers: { authorization: `Bearer ${TOKEN}`, "x-forwarded-for": "1.2.3.4" },
  });
  assert.equal(proxied.status, 404);
  const closed = hermesApi(
    runtime({ ...readConfig(BASE_ENV), apiToken: null }),
  );
  const noConfig = await closed.request("/handoffs/h-1", {
    headers: { authorization: `Bearer ${TOKEN}` },
  });
  assert.equal(noConfig.status, 401, "no token configured: the API is closed");
});

test("api: a bad request comes back as the domain's refusal, naming the field", async () => {
  const api = hermesApi(runtime());
  const response = await api.request("/owner-calls", {
    body: JSON.stringify({ category: "not_a_category", subject: "x" }),
    headers: { authorization: `Bearer ${TOKEN}` },
    method: "POST",
  });
  assert.equal(response.status, 400);
  const body = (await response.json()) as { ok: boolean; refusal: string };
  assert.equal(body.ok, false);
  assert.match(body.refusal, /^(category|idempotency_key)/);

  const callback = await api.request("/owner-calls", {
    body: JSON.stringify({
      category: "task_update",
      handoff_id: "h-1",
      idempotency_key: "k",
      subject: "x",
    }),
    headers: { authorization: `Bearer ${TOKEN}` },
    method: "POST",
  });
  const refused = (await callback.json()) as { refusal: string };
  assert.match(refused.refusal, /handoff_revision/);
});

test("timers: only calls due within the horizon are armed; later ones wait for the backstop", async () => {
  const now = new Date("2026-12-03T00:00:00Z");
  const soon = new Date(now.getTime() + 10 * 60_000);
  const later = new Date(now.getTime() + ARM_HORIZON_MS + 60_000);
  const recorder = recordingDb({
    "ownerCall.findMany": [
      { callAt: soon, id: "oc-soon" },
      { callAt: later, id: "oc-later" },
    ],
  });
  const timers = new OwnerCallTimers({
    blockedNumbers: [],
    db: recorder.transactionalDb,
    from: "+61280009999",
    now: () => now,
    voice: null,
    voiceAgent: true,
  });
  try {
    assert.equal(
      await timers.arm({ ownerCallIds: ["oc-soon", "oc-later"] }),
      1,
    );
    assert.equal(timers.size, 1);
    // Arming the same call again replaces its timer rather than adding one.
    await timers.arm({ ownerCallIds: ["oc-soon"] });
    assert.equal(timers.size, 1);
  } finally {
    timers.stop();
  }
});
