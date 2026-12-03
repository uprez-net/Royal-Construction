import { z } from "zod";

import type { CallEvent, CallState } from "../lib/comms.js";
import { decodeClientState } from "./client-state.js";

// Telnyx's Call Control webhooks → the CallEvents an owner call needs: the
// voice slice of the app's lib/comms/providers/telnyx/parse.ts. Strict about
// the fields it uses and lenient about the rest, so an unexpected event is
// acknowledged and ignored, not guessed at.

const envelope = z.object({
  data: z
    .object({
      event_type: z.string().min(1),
      id: z.string().min(1),
      occurred_at: z.string().optional(),
      payload: z.record(z.string(), z.unknown()).default({}),
    })
    .passthrough(),
});

type Payload = Record<string, unknown>;

export type ParsedTelnyxWebhook = {
  /** Telnyx's event id: a redelivery carries the same one. */
  readonly dedupeKey: string;
  readonly events: readonly CallEvent[];
  readonly ignoredReason?: string;
};

function str(payload: Payload, key: string): string | null {
  const value = payload[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function at(raw: string | null | undefined, fallback: Date): Date {
  const parsed = raw ? new Date(raw) : null;
  return parsed && !Number.isNaN(parsed.getTime()) ? parsed : fallback;
}

function secondsBetween(
  start: string | null,
  end: string | null,
): number | null {
  if (!start || !end) return null;
  const ms = new Date(end).getTime() - new Date(start).getTime();
  return Number.isFinite(ms) && ms >= 0 ? Math.round(ms / 1000) : null;
}

/** Telnyx's hangup causes, as the app maps them. */
export function stateFromHangupCause(cause: string | null): CallState {
  switch (cause) {
    case "normal_clearing":
      return "completed";
    case "user_busy":
    case "call_rejected":
      return "busy";
    case "no_answer":
    case "timeout":
      return "no-answer";
    case "originator_cancel":
      return "canceled";
    default:
      return "failed";
  }
}

export function parseTelnyxWebhook(
  rawBody: string,
  now: Date,
): ParsedTelnyxWebhook | null {
  let json: unknown;
  try {
    json = JSON.parse(rawBody);
  } catch {
    return null;
  }
  const parsed = envelope.safeParse(json);
  if (!parsed.success) return null;
  const { event_type: type, id: eventId, payload } = parsed.data.data;
  const occurredAt = at(parsed.data.data.occurred_at, now);
  const ack = (events: CallEvent[]): ParsedTelnyxWebhook => ({
    dedupeKey: eventId,
    events,
  });
  const ignore = (reason: string): ParsedTelnyxWebhook => ({
    dedupeKey: eventId,
    events: [],
    ignoredReason: reason,
  });

  const callControlId = str(payload, "call_control_id");
  if (!callControlId) return ignore(`event ${type} without a call`);
  const state = decodeClientState(payload.client_state);
  const callId = state?.c ?? null;
  // An owner call has one leg, and every command on it carries "a". Anything
  // else (a call the number received, another leg) is not this service's.
  if (state && state.r !== "a") return ignore("not the owner's leg");

  switch (type) {
    case "call.initiated":
      if (!state) return ignore("a call this service did not place");
      return ack([
        {
          callId,
          durationSeconds: null,
          hangupCause: null,
          occurredAt,
          providerCallId: callControlId,
          state: "initiated",
          type: "call.status",
        },
      ]);
    case "call.answered":
      return ack([
        { callId, providerCallId: callControlId, type: "call.answered" },
      ]);
    case "call.hangup": {
      const cause = str(payload, "hangup_cause");
      return ack([
        {
          callId,
          durationSeconds: secondsBetween(
            str(payload, "start_time"),
            str(payload, "end_time"),
          ),
          hangupCause: cause,
          occurredAt,
          providerCallId: callControlId,
          state: stateFromHangupCause(cause),
          type: "call.status",
        },
      ]);
    }
    case "call.recording.saved": {
      const recordingId = str(payload, "recording_id");
      if (!recordingId) return ignore("recording without an id");
      return ack([
        {
          callId,
          durationSeconds: secondsBetween(
            str(payload, "recording_started_at"),
            str(payload, "recording_ended_at"),
          ),
          providerCallId: callControlId,
          providerRecordingId: recordingId,
          type: "call.recording",
        },
      ]);
    }
    case "streaming.failed":
      // The media stream could not reach this service: Mili never picked up.
      return ack([
        {
          callId,
          outcome: "failed",
          providerCallId: callControlId,
          transcript: null,
          type: "call.agentEnded",
        },
      ]);
    default:
      return ignore(`call event ${type}`);
  }
}
