import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";

import { test } from "vitest";

import {
  createTelnyxVoice,
  mediaStreamUrl,
  voiceWebhookUrl,
} from "../src/telnyx/client.js";
import {
  decodeClientState,
  encodeClientState,
} from "../src/telnyx/client-state.js";
import { parseTelnyxWebhook } from "../src/telnyx/parse.js";
import { verifyStreamToken } from "../src/voice/token.js";

// Hermes's Telnyx number: the calls-only adapter. Every command names this
// service's own webhook URL, the stream URL carries a token signed for that
// one call, and a webhook is believed only with a valid signature.

const NOW = new Date("2026-12-03T00:00:00Z");
const SECRET = "x".repeat(40);
const ORIGIN = "https://calls.example";

const keys = generateKeyPairSync("ed25519");
const PUBLIC_KEY = (
  keys.publicKey.export({ format: "der", type: "spki" }) as Buffer
)
  .subarray(12)
  .toString("base64");

function event(type: string, payload: Record<string, unknown>) {
  return JSON.stringify({
    data: {
      event_type: type,
      id: `ev-${type}`,
      occurred_at: NOW.toISOString(),
      payload,
    },
  });
}

const STATE = encodeClientState({ c: "call-1", r: "a" });

test("client state round-trips and refuses anything else", () => {
  assert.deepEqual(decodeClientState(STATE), { c: "call-1", r: "a" });
  assert.equal(decodeClientState("not base64 json"), null);
  assert.equal(
    decodeClientState(Buffer.from('{"r":"z"}').toString("base64")),
    null,
  );
});

test("the owner answering, hanging up, a saved recording and a failed stream become call events", () => {
  const answered = parseTelnyxWebhook(
    event("call.answered", { call_control_id: "v3:1", client_state: STATE }),
    NOW,
  );
  assert.deepEqual(answered?.events, [
    { callId: "call-1", providerCallId: "v3:1", type: "call.answered" },
  ]);

  const hangup = parseTelnyxWebhook(
    event("call.hangup", {
      call_control_id: "v3:1",
      client_state: STATE,
      end_time: "2026-12-03T00:02:00Z",
      hangup_cause: "normal_clearing",
      start_time: "2026-12-03T00:00:30Z",
    }),
    NOW,
  );
  assert.equal(hangup?.events[0]?.type, "call.status");
  assert.equal(
    hangup?.events[0]?.type === "call.status" && hangup.events[0].state,
    "completed",
  );
  assert.equal(
    hangup?.events[0]?.type === "call.status"
      && hangup.events[0].durationSeconds,
    90,
  );

  const saved = parseTelnyxWebhook(
    event("call.recording.saved", {
      call_control_id: "v3:1",
      client_state: encodeClientState({ c: "call-1", r: "a", rk: 1 }),
      recording_id: "rec-9",
    }),
    NOW,
  );
  assert.equal(
    saved?.events[0]?.type === "call.recording"
      && saved.events[0].providerRecordingId,
    "rec-9",
  );

  const failed = parseTelnyxWebhook(
    event("streaming.failed", { call_control_id: "v3:1", client_state: STATE }),
    NOW,
  );
  assert.equal(
    failed?.events[0]?.type === "call.agentEnded" && failed.events[0].outcome,
    "failed",
  );
});

test("a call the service did not place, another leg, or an unknown event is acknowledged and ignored", () => {
  const incoming = parseTelnyxWebhook(
    event("call.initiated", { call_control_id: "v3:2", direction: "incoming" }),
    NOW,
  );
  assert.deepEqual(incoming?.events, []);
  const staffLeg = parseTelnyxWebhook(
    event("call.answered", {
      call_control_id: "v3:3",
      client_state: encodeClientState({ c: "call-1", r: "b" }),
    }),
    NOW,
  );
  assert.deepEqual(staffLeg?.events, []);
  const other = parseTelnyxWebhook(
    event("call.dtmf.received", {
      call_control_id: "v3:1",
      client_state: STATE,
    }),
    NOW,
  );
  assert.deepEqual(other?.events, []);
  assert.equal(parseTelnyxWebhook("{", NOW), null);
});

function fakeFetch(answers: Record<string, unknown> = {}) {
  const sent: { url: string; body: Record<string, unknown> | null }[] = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    sent.push({
      body: init.body
        ? (JSON.parse(String(init.body)) as Record<string, unknown>)
        : null,
      url,
    });
    const path = new URL(url).pathname;
    return new Response(JSON.stringify(answers[path] ?? { data: {} }), {
      status: 200,
    });
  }) as typeof fetch;
  return { fetcher, sent };
}

const CONFIG = {
  apiKey: "KEY",
  connectionId: "conn-hermes",
  publicKey: PUBLIC_KEY,
  publicOrigin: ORIGIN,
  streamSecret: SECRET,
};

test("placing: from Hermes's number, on its own connection, with this service's webhook", async () => {
  const { fetcher, sent } = fakeFetch({
    "/v2/calls": { data: { call_control_id: "v3:new" } },
  });
  const voice = createTelnyxVoice(CONFIG, fetcher);
  const placed = await voice.placeCall({
    callId: "call-1",
    from: "+61280009999",
    timeLimitSeconds: 1200,
    timeoutSeconds: 30,
    to: "+61411111111",
  });
  assert.equal(placed.providerCallId, "v3:new");
  const body = sent[0]?.body ?? {};
  assert.equal(body.connection_id, "conn-hermes");
  assert.equal(body.from, "+61280009999");
  assert.equal(body.webhook_url, `${ORIGIN}/telnyx/voice`);
  assert.deepEqual(decodeClientState(body.client_state), {
    c: "call-1",
    r: "a",
  });
});

test("Mili takes it: a dual-channel recording, then a stream whose token opens only this call", async () => {
  const { fetcher, sent } = fakeFetch();
  const voice = createTelnyxVoice(CONFIG, fetcher);
  await voice.execute("v3:1", "call-1", [
    { maxSeconds: 900, op: "connectAgent", record: true },
  ]);
  assert.deepEqual(
    sent.map((s) => new URL(s.url).pathname),
    [
      "/v2/calls/v3%3A1/actions/record_start",
      "/v2/calls/v3%3A1/actions/streaming_start",
    ],
  );
  assert.equal(sent[0]?.body?.channels, "dual");
  const streamUrl = new URL(String(sent[1]?.body?.stream_url));
  assert.equal(
    `${streamUrl.origin}${streamUrl.pathname}`,
    "wss://calls.example/telnyx/stream",
  );
  const claims = verifyStreamToken(streamUrl.searchParams.get("token"), SECRET);
  assert.equal(claims?.callId, "call-1");
  assert.equal(claims?.callControlId, "v3:1");
  assert.equal(claims?.maxSeconds, 900);
  assert.equal(
    verifyStreamToken(streamUrl.searchParams.get("token"), "y".repeat(40)),
    null,
  );
});

test("hanging up a call that already ended is not a failure", async () => {
  const voice = createTelnyxVoice(
    CONFIG,
    (async () =>
      new Response(JSON.stringify({ errors: [{ code: "90018" }] }), {
        status: 422,
      })) as typeof fetch,
  );
  await voice.hangup("v3:gone");
});

test("a webhook is believed only with a fresh, valid signature over the raw body", () => {
  const voice = createTelnyxVoice(CONFIG, fakeFetch().fetcher);
  const rawBody = event("call.answered", { call_control_id: "v3:1" });
  const timestamp = String(Math.floor(NOW.getTime() / 1000));
  const signature = sign(
    null,
    Buffer.from(`${timestamp}|${rawBody}`),
    keys.privateKey,
  ).toString("base64");
  const headers = (sig: string, ts = timestamp) =>
    new Headers({
      "telnyx-signature-ed25519": sig,
      "telnyx-timestamp": ts,
    });
  assert.equal(
    voice.verifyWebhook({ headers: headers(signature), now: NOW, rawBody }),
    true,
  );
  assert.equal(
    voice.verifyWebhook({
      headers: headers(signature),
      now: NOW,
      rawBody: `${rawBody} `,
    }),
    false,
  );
  assert.equal(
    voice.verifyWebhook({
      headers: headers(signature),
      now: new Date(NOW.getTime() + 10 * 60_000),
      rawBody,
    }),
    false,
    "a replay ten minutes on is refused",
  );
});

test("the public paths are the webhook and the media stream, on the configured origin", () => {
  assert.equal(voiceWebhookUrl(ORIGIN), "https://calls.example/telnyx/voice");
  assert.equal(mediaStreamUrl(ORIGIN), "wss://calls.example/telnyx/stream");
});
