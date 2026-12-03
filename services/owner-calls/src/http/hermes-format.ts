import { z } from "zod";

import {
  OWNER_CALL_HANDOFF_LIMITS,
  type OwnerCallHandoffDetail,
  type OwnerCallHandoffSummary,
} from "../domain/owner-call-handoff.js";
import {
  OWNER_CALL_LIMITS,
  type OwnerCallSummary,
} from "../domain/owner-call.js";
import { OWNER_CALL_CATEGORIES } from "../domain/voice-agent-owner-call.js";

// What Hermes sends and reads on the local API: the same snake_case shapes
// and wording the Eve MCP tools used (the app's agent/lib/owner-calls.ts), so
// the skill reads like the tools it replaces.

const iso = (date: Date | null) => (date ? date.toISOString() : null);

/** An owner call, as Hermes reads it: snake_case, lower-case status, ISO dates. */
export function ownerCallForHermes(ownerCall: OwnerCallSummary) {
  const call = ownerCall.call;
  return {
    call: call
      ? {
          answered: call.answered,
          answered_at: iso(call.answeredAt),
          call_id: call.callId,
          duration_seconds: call.durationSeconds,
          ended_at: iso(call.endedAt),
          needs_reconciliation: call.needsReconciliation,
          problem: call.problem,
          recording_saved: call.recordings.some((r) => r.available),
          status: call.status.toLowerCase(),
          transcript: call.transcript,
        }
      : null,
    call_at: iso(ownerCall.callAt),
    canceled_at: iso(ownerCall.canceledAt),
    category: ownerCall.category,
    failure_reason: ownerCall.failureReason,
    from_handoff_id: ownerCall.fromHandoffId,
    handoff: ownerCall.handoff
      ? {
          handoff_id: ownerCall.handoff.id,
          status: ownerCall.handoff.status.toLowerCase(),
        }
      : null,
    owner_call_id: ownerCall.id,
    placed_at: iso(ownerCall.placedAt),
    questions_asked: ownerCall.questionsAsked,
    reference: ownerCall.reference,
    status: ownerCall.status.toLowerCase(),
    subject: ownerCall.subject,
    to: ownerCall.to,
  };
}

/** A post-call handoff, as Hermes reads it. */
export function handoffForHermes(
  handoff: OwnerCallHandoffSummary | OwnerCallHandoffDetail,
) {
  return {
    attempts: handoff.attempts,
    call: handoff.call
      ? {
          answered: handoff.call.answered,
          call_id: handoff.call.callId,
          duration_seconds: handoff.call.durationSeconds,
          status: handoff.call.status.toLowerCase(),
        }
      : null,
    callback_owner_call_id: handoff.callbackOwnerCallId,
    delivered_at: iso(handoff.deliveredAt),
    handoff_id: handoff.id,
    last_error: handoff.lastError,
    owner_call_id: handoff.ownerCallId,
    ready_at: iso(handoff.readyAt),
    reference: handoff.reference,
    requests: handoff.requests.map((request) => ({
      call_back: request.callBack,
      noted_at: request.at.toISOString(),
      request: request.request,
      source: request.source,
      timing: request.timing,
    })),
    resolution: handoff.resolution,
    resolved_at: iso(handoff.resolvedAt),
    revision: handoff.revision,
    status: handoff.status.toLowerCase(),
    subject: handoff.subject,
    ...("transcript" in handoff ? { transcript: handoff.transcript } : {}),
  };
}

const handoffRevision = z.number().int().min(0);

export const scheduleOwnerCallInput = z.object({
  agenda: z
    .array(z.string().max(OWNER_CALL_LIMITS.agendaItemMaxChars))
    .max(OWNER_CALL_LIMITS.agendaMaxItems)
    .default([]),
  call_at: z.iso.datetime({ offset: true }).optional(),
  category: z.enum(OWNER_CALL_CATEGORIES),
  context: z.string().max(OWNER_CALL_LIMITS.contextMaxChars).default(""),
  event_at: z.iso.datetime({ offset: true }).optional(),
  handoff_id: z.string().trim().min(1).max(100).optional(),
  handoff_revision: handoffRevision.optional(),
  idempotency_key: z.string().trim().min(1).max(200),
  reference: z.string().max(OWNER_CALL_LIMITS.referenceMaxChars).optional(),
  subject: z.string().max(OWNER_CALL_LIMITS.subjectMaxChars),
});

export const resolveHandoffInput = z.object({
  handoff_revision: handoffRevision,
  resolution: z
    .string()
    .trim()
    .min(1)
    .max(OWNER_CALL_HANDOFF_LIMITS.resolutionMaxChars),
});
