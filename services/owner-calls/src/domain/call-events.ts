import {
  CallAnsweredBy,
  CallFlowStep,
  CallRecordingKind,
  CallStaffTarget,
  CallStatus,
  CommsDirection,
  type Prisma,
} from "@prisma/client";

import type {
  CallEvent,
  CallInstruction,
  CommsProviderName,
} from "../lib/comms.js";
import type { DomainDb, TransactionalDomainDb } from "../lib/db.js";
import { DomainAuthorizationError } from "../lib/errors.js";
import type { DomainPrincipal } from "../lib/principal.js";
import { markOwnerCallEnded } from "./owner-call-handoff.js";
import { providerColumn } from "./shared.js";
import {
  callStatusAdvances,
  callStatusOf,
  isTerminalCallStatus,
} from "./state.js";
import { OWNER_CALL_MAX_SECONDS } from "./voice-agent-owner-call.js";

// A verified Telnyx event about an owner call, applied to the Call row: the
// owner-call slice of the app's lib/domain/comms/calls/events.ts and flow.ts.
//
//   answered      → Mili takes it at once: recorded (dual channel), with no
//                   declaration — it is the business owner's own call, placed
//                   on their own assistant's request — for up to
//                   OWNER_CALL_MAX_SECONDS
//   status        → the status only moves forward; a terminal one ends the
//                   call and readies its handoff for Hermes
//   recording     → a CallRecording row, to be copied off the carrier
//   agent ended   → the transcript is kept and the call hangs up, however
//                   Mili ended: nobody else is ever rung on an owner call
//
// Idempotent by construction, as in the app: statuses only move forward, a
// flow step is only left from the step it belongs to, and a recording is
// unique per carrier id. The webhook also skips deliveries it has processed.

export type CallEventContext = {
  readonly provider: CommsProviderName;
  /** False when Mili cannot run (no AI Gateway key): an answer hangs up. */
  readonly voiceAgent: boolean;
  readonly now?: Date;
};

export type CallEventOutcome = {
  readonly outcome: "applied" | "ignored" | "unknown_call";
  readonly callId: string | null;
  /** Null: nothing to tell the carrier beyond acknowledging the event. */
  readonly instructions: readonly CallInstruction[] | null;
  /** A recording newly on record, to be copied into storage. */
  readonly recordingId: string | null;
  /** An owner call's handoff this event made ready, to deliver after commit. */
  readonly handoffId?: string | null;
};

const CALL_FOR_EVENT = {
  answeredAt: true,
  answeredBy: true,
  connectedAt: true,
  direction: true,
  durationSeconds: true,
  flowStep: true,
  id: true,
  staffTarget: true,
  status: true,
} satisfies Prisma.CallSelect;

type CallForEvent = Prisma.CallGetPayload<{ select: typeof CALL_FOR_EVENT }>;

function ignored(callId: string | null): CallEventOutcome {
  return { callId, instructions: null, outcome: "ignored", recordingId: null };
}

/** Only a call Mili placed herself to the owner is this service's. */
function isOwnerCall(call: {
  readonly direction: CommsDirection;
  readonly staffTarget: CallStaffTarget | null;
}): boolean {
  return (
    call.direction === CommsDirection.OUTBOUND
    && call.staffTarget === CallStaffTarget.AGENT
  );
}

/** What the owner hears once they pick up: Mili, or (if she is off) nothing. */
export function answerOwnerCall(voiceAgent: boolean): {
  readonly step: CallFlowStep;
  readonly instructions: readonly CallInstruction[];
} {
  if (!voiceAgent) {
    return { instructions: [{ op: "hangup" }], step: CallFlowStep.ENDED };
  }
  return {
    instructions: [
      { maxSeconds: OWNER_CALL_MAX_SECONDS, op: "connectAgent", record: true },
    ],
    step: CallFlowStep.AGENT,
  };
}

async function findCall(
  db: DomainDb,
  provider: CommsProviderName,
  ids: { callId: string | null; providerCallId: string | null },
): Promise<CallForEvent | null> {
  if (ids.callId) {
    const byId = await db.call.findUnique({
      select: { ...CALL_FOR_EVENT, provider: true },
      where: { id: ids.callId },
    });
    // An event naming another carrier's call is not this call's.
    if (byId && byId.provider === providerColumn(provider)) return byId;
  }
  if (!ids.providerCallId) return null;
  return db.call.findUnique({
    select: CALL_FOR_EVENT,
    where: {
      provider_providerCallId: {
        provider: providerColumn(provider),
        providerCallId: ids.providerCallId,
      },
    },
  });
}

export async function applyCallEvent(
  principal: DomainPrincipal,
  event: CallEvent,
  db: TransactionalDomainDb,
  context: CallEventContext,
): Promise<CallEventOutcome> {
  if (principal.kind !== "system") {
    throw new DomainAuthorizationError(
      "Only a verified carrier event may change a call.",
    );
  }
  const now = context.now ?? new Date();

  return db.$transaction(async (tx) => {
    const call = await findCall(tx, context.provider, {
      callId: event.callId,
      providerCallId: event.providerCallId,
    });
    // Not ours (another number on the same Telnyx account, or the app's own
    // calls): acknowledged and left alone.
    if (!call || !isOwnerCall(call)) {
      return {
        callId: null,
        instructions: null,
        outcome: "unknown_call" as const,
        recordingId: null,
      };
    }

    switch (event.type) {
      case "call.answered": {
        if (call.flowStep !== CallFlowStep.DIALING_CUSTOMER) {
          // A repeated answer: Mili already has it, or the call is over.
          return ignored(call.id);
        }
        const decision = answerOwnerCall(context.voiceAgent);
        await tx.call.update({
          data: {
            answeredAt: call.answeredAt ?? now,
            flowStep: decision.step,
            providerCallId: event.providerCallId,
            ...(decision.step === CallFlowStep.AGENT
              ? {
                  answeredBy: CallAnsweredBy.AGENT,
                  connectedAt: call.connectedAt ?? now,
                }
              : {}),
            ...(callStatusAdvances(call.status, CallStatus.IN_PROGRESS)
              ? { status: CallStatus.IN_PROGRESS }
              : {}),
          },
          where: { id: call.id },
        });
        return {
          callId: call.id,
          instructions: decision.instructions,
          outcome: "applied" as const,
          recordingId: null,
        };
      }

      case "call.status": {
        const next = callStatusOf(event.state);
        const terminal = isTerminalCallStatus(next);
        if (!callStatusAdvances(call.status, next)) {
          // A terminal call may still learn its duration from a late event.
          if (
            isTerminalCallStatus(call.status)
            && call.durationSeconds === null
            && event.durationSeconds !== null
          ) {
            await tx.call.update({
              data: { durationSeconds: event.durationSeconds },
              where: { id: call.id },
            });
            return {
              callId: call.id,
              instructions: null,
              outcome: "applied" as const,
              recordingId: null,
            };
          }
          return ignored(call.id);
        }
        await tx.call.update({
          data: {
            status: next,
            ...(next === CallStatus.IN_PROGRESS
              ? { answeredAt: call.answeredAt ?? event.occurredAt }
              : {}),
            ...(terminal
              ? {
                  durationSeconds:
                    event.durationSeconds ?? call.durationSeconds,
                  endedAt: event.occurredAt,
                  flowStep: CallFlowStep.ENDED,
                  hangupCause: event.hangupCause,
                }
              : {}),
          },
          where: { id: call.id },
        });
        // The owner call is over: what it left for Hermes is ready to go.
        const handoffId = terminal
          ? await markOwnerCallEnded(tx, { callId: call.id, now })
          : null;
        return {
          callId: call.id,
          handoffId,
          instructions: null,
          outcome: "applied" as const,
          recordingId: null,
        };
      }

      case "call.recording": {
        const existing = await tx.callRecording.findUnique({
          select: { id: true },
          where: {
            provider_providerRecordingId: {
              provider: providerColumn(context.provider),
              providerRecordingId: event.providerRecordingId,
            },
          },
        });
        if (existing) return ignored(call.id);
        const recording = await tx.callRecording.create({
          data: {
            callId: call.id,
            durationSeconds: event.durationSeconds,
            kind: CallRecordingKind.CALL,
            provider: providerColumn(context.provider),
            providerRecordingId: event.providerRecordingId,
          },
          select: { id: true },
        });
        return {
          callId: call.id,
          instructions: null,
          outcome: "applied" as const,
          recordingId: recording.id,
        };
      }

      case "call.agentEnded": {
        const transcript = event.transcript
          ? { agentTranscript: event.transcript }
          : {};
        if (call.flowStep !== CallFlowStep.AGENT) {
          // The owner hung up first, or a repeated report: keep what was
          // said, and leave the call where it is.
          if (event.transcript) {
            await tx.call.update({ data: transcript, where: { id: call.id } });
          }
          return ignored(call.id);
        }
        await tx.call.update({
          data: {
            ...transcript,
            flowStep: CallFlowStep.ENDED,
            // Mili never got going: the owner was never really answered.
            ...(event.outcome === "failed" && !event.transcript
              ? { answeredBy: null, connectedAt: null }
              : {}),
          },
          where: { id: call.id },
        });
        // Mili is done with the owner: the call is ending (an owner call is
        // never passed on), so its handoff is ready, transcript and all.
        const handoffId = await markOwnerCallEnded(tx, {
          callId: call.id,
          now,
        });
        return {
          callId: call.id,
          handoffId,
          instructions: [{ op: "hangup" as const }],
          outcome: "applied" as const,
          recordingId: null,
        };
      }
    }
  });
}
