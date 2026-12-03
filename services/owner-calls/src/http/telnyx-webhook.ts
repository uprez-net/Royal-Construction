import type { Context } from "hono";

import { applyCallEvent } from "../domain/call-events.js";
import { CommsError } from "../lib/comms.js";
import { CARRIER_PRINCIPAL } from "../lib/principal.js";
import { reportError } from "../lib/report.js";
import { parseTelnyxWebhook } from "../telnyx/parse.js";
import type { Runtime } from "./runtime.js";

// POST /telnyx/voice: Telnyx's Call Control events for Hermes's number. On
// the open internet (through Caddy), so nothing happens until the Ed25519
// signature checks out against the raw bytes.
//
//   bad signature             401, nothing read
//   not a webhook             400
//   applied                   200, then the next step (Mili, hang-up) is
//                             issued on the live call, a ready handoff starts
//                             going to Hermes, a new recording is queued
//   the database failed       500, reported: Telnyx redelivers, and every
//                             event is idempotent (call-events.ts)
//
// A redelivery Telnyx already got a 200 for is skipped by its event id.

const MAX_BODY_BYTES = 256 * 1024;
const SEEN_LIMIT = 2_000;

export function telnyxWebhook(runtime: Runtime) {
  const seen = new Set<string>();
  const remember = (id: string) => {
    seen.add(id);
    if (seen.size > SEEN_LIMIT) {
      const oldest = seen.values().next().value;
      if (oldest !== undefined) seen.delete(oldest);
    }
  };

  return async (c: Context) => {
    const telnyx = runtime.telnyx;
    if (!telnyx) return c.text("Not found", 404);
    const length = Number(c.req.header("content-length") ?? "0");
    if (length > MAX_BODY_BYTES) return c.text("Too large", 413);
    const rawBody = await c.req.text();
    if (rawBody.length > MAX_BODY_BYTES) return c.text("Too large", 413);
    const now = new Date();
    if (!telnyx.verifyWebhook({ headers: c.req.raw.headers, now, rawBody })) {
      return c.text("Unauthorized", 401);
    }
    const parsed = parseTelnyxWebhook(rawBody, now);
    if (!parsed) return c.text("Bad request", 400);
    if (seen.has(parsed.dedupeKey) || parsed.events.length === 0) {
      return c.body(null, 200);
    }

    const followUps: (() => Promise<void>)[] = [];
    try {
      for (const event of parsed.events) {
        const outcome = await applyCallEvent(
          CARRIER_PRINCIPAL,
          event,
          runtime.db,
          { provider: "telnyx", voiceAgent: runtime.voiceAgent },
        );
        if (outcome.recordingId) {
          runtime.recordings.enqueue([outcome.recordingId]);
        }
        if (outcome.handoffId) {
          runtime.deliveries.start([outcome.handoffId]);
        }
        const instructions = outcome.instructions;
        if (instructions?.length) {
          followUps.push(() =>
            telnyx.execute(event.providerCallId, outcome.callId, instructions),
          );
        }
      }
    } catch (error) {
      reportError(error, {
        ids: { eventId: parsed.dedupeKey },
        source: "telnyx:webhook",
      });
      return c.text("Error", 500);
    }
    remember(parsed.dedupeKey);
    // Issued after the event is on record, and never failing the webhook: a
    // redelivery finds the call already moved on, so it could not issue the
    // command either. The call's time limit ends a call left up.
    for (const run of followUps) {
      try {
        await run();
      } catch (error) {
        console.error(
          `[telnyx] a call command failed (${
            error instanceof CommsError ? error.providerCode : "error"
          }).`,
        );
        if (!(error instanceof CommsError) || error.kind !== "rejected") {
          reportError(error, { source: "telnyx:command" });
        }
      }
    }
    return c.body(null, 200);
  };
}
