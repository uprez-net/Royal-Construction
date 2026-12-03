import {
  CallFlowStep,
  CallStaffTarget,
  CallStatus,
  CommsDirection,
  OwnerCallHandoffStatus,
  OwnerCallStatus,
  Prisma,
} from "@prisma/client";

import {
  commsDefinitelyNotSent,
  isCommsError,
  type PlaceCallRequest,
} from "../lib/comms.js";
import type { DomainDb, TransactionalDomainDb } from "../lib/db.js";
import {
  DomainNotFoundError,
  DomainSideEffectError,
  DomainTransitionError,
  DomainValidationError,
  isDomainError,
} from "../lib/errors.js";
import type { OwnerAssistantPort } from "../lib/owner-assistant.js";
import {
  describePrincipal,
  requireAdminPrincipal,
  type DomainPrincipal,
} from "../lib/principal.js";
import { AGENT_CALL_EVENT, recordAgentCallEvent } from "./agent-events.js";
import { isBusinessNumber, readOwnerLine } from "./owner-line.js";
import {
  claimHandoffForCallback,
  handoffForCallback,
  reopenHandoffForFailedCallback,
  resolveHandoffByCallback,
} from "./owner-call-handoff.js";
import { maskNumber } from "./shared.js";
import { CALL_TIME_LIMIT_SECONDS } from "./state.js";
import type { VoiceCallAuthority } from "./voice-call.js";
import {
  ASK_HERMES_ANSWER_MAX_CHARS,
  ASK_HERMES_MAX_PER_CALL,
  ASK_HERMES_QUESTION_MAX_CHARS,
  isOwnerCallCategory,
  OWNER_CALL_CATEGORIES,
  type OwnerCallCategory,
  type OwnerCallVoiceBriefing,
} from "./voice-agent-owner-call.js";

// Mili ringing the owner for Hermes: the one implementation. Ported from the
// app's lib/domain/comms/calls/owner-call.ts when owner calls moved onto the
// Hermes server; the app keeps only the admin's read-only view of these rows.
//
// Hermes — the owner's personal assistant, on this server — runs
// schedule_owner_call through its royal-owner-calls skill, which calls this
// service's local API (src/http/api.ts) with what the call is about and,
// optionally, when. That is an OwnerCall: SCHEDULED until it is due, then
// placed on the owner line (owner-line.ts) by this file — straight away for
// "now", or by its timer (src/jobs/owner-call-timers.ts, an in-process timer
// re-armed from the database at startup and by the hourly backstop, so
// nothing polls the database) for a later time. It rings from Hermes's own
// Telnyx number. When the owner picks up, the call events (call-events.ts)
// hand the call to Mili, who opens with the briefing
// (voice-agent-owner-call.ts). Nobody on the team is rung. Every step is
// logged as an AgentCallEvent (agent-events.ts).
//
// The number is never Hermes's to choose: always the owner line an admin set
// in the app, so a leaked API token can ring the owner and nobody else. One
// call at a time and an hourly cap bound even that.
//
// Once: every request carries Hermes's idempotency key, unique on the
// OwnerCall. A retried request answers with the request it made; a call is
// placed under its own key (the Call row's idempotencyKey), and the
// SCHEDULED → PLACING claim means a timer and an immediate request racing for
// it ring once. An ambiguous carrier answer is never retried.

export const OWNER_CALL_LIMITS = {
  agendaItemMaxChars: 300,
  agendaMaxItems: 12,
  contextMaxChars: 12_000,
  referenceMaxChars: 200,
  subjectMaxChars: 160,
  /** Briefing calls rung in the last hour, at most. */
  perHour: 6,
  /** How far ahead a call may be scheduled. */
  scheduleMaxDays: 60,
  /**
   * A scheduled call still held up (Mili busy, the cap) this long after its
   * time is not rung late: a reminder for a meeting that has started is noise.
   */
  missedAfterMinutes: 30,
} as const;

/** A time this close to now is "now". */
const NOW_WINDOW_MS = 30_000;
/** A call to the owner not settled after this long no longer blocks the next. */
const STALE_LIVE_CALL_MS = 20 * 60 * 1000;
/**
 * A claim still PLACING after this long was abandoned mid-placement (a
 * database failure, a function cut off): placing never takes this long.
 */
const STALE_PLACING_MS = 15 * 60 * 1000;
/** Held while a placement checks the limits and reserves its call row. */
const PLACE_LOCK_KEY = "owner-call:place";

export const OWNER_CALL_REFUSALS = {
  noLine:
    "No owner line is set, so there is nobody for Mili to ring. An admin can set it under Admin → Phone & SMS.",
  busy: "Mili is already on a call to the owner. Try again once it has finished, or schedule it with call_at.",
  tooMany: `Mili has rung the owner ${OWNER_CALL_LIMITS.perHour} times in the last hour. Try again later, or put the rest in one call.`,
  missed: `Mili couldn't ring within ${OWNER_CALL_LIMITS.missedAfterMinutes} minutes of the scheduled time (she was busy or the hourly limit was reached), so the call was dropped.`,
  businessNumber:
    "The owner line is now one of the business numbers, so Mili won't ring it. An admin can change it under Admin → Phone & SMS.",
  uncertain:
    "Placing this call was interrupted and the carrier never confirmed it, so it may have rung. Check the carrier's call log; it won't be rung again.",
  notScheduled:
    "This call has already rung (or was cancelled), so it can no longer be cancelled.",
  keyForOtherRevision:
    "That idempotency_key already scheduled a callback for an earlier revision of this handoff. Use a new key for this revision.",
  keyForOtherHandoff:
    "This idempotency_key was already used for a different call. Use a new key for each callback you schedule, including a replacement for one that didn't reach the owner.",
} as const;

export type RequestOwnerCallInput = {
  /** Required: a retried request must not ring the owner twice. */
  readonly idempotencyKey: string;
  readonly category: string;
  readonly subject: string;
  readonly agenda: readonly string[];
  readonly context: string;
  /** The requester's own id for this (a Hermes task or calendar event). */
  readonly reference?: string | null;
  /** When the event the call is about starts, if it is about one. */
  readonly eventAt?: Date | null;
  /** When to ring. Absent, past or within half a minute: now. */
  readonly callAt?: Date | null;
  /**
   * The post-call handoff this is the callback for (owner-call-handoff.ts).
   * One callback per handoff: a second request for it answers with the first.
   */
  readonly handoffId?: string | null;
  /**
   * The revision of that handoff the caller read. A newer one is refused, so a
   * turn that has not seen the reopened handoff cannot schedule against it.
   */
  readonly handoffRevision?: number | null;
  readonly now?: Date;
};

/** The call itself, once it has rung. */
export type OwnerCallLeg = {
  readonly callId: string;
  readonly status: CallStatus;
  readonly flowStep: CallFlowStep;
  readonly answered: boolean;
  readonly answeredAt: Date | null;
  readonly endedAt: Date | null;
  readonly durationSeconds: number | null;
  /** The provider may have rung the owner but never confirmed it. */
  readonly needsReconciliation: boolean;
  readonly problem: string | null;
  /** What the owner and Mili said, one "Speaker: text" line per turn. */
  readonly transcript: string | null;
  readonly recordings: readonly {
    readonly id: string;
    readonly available: boolean;
    readonly transcript: string | null;
  }[];
};

export type OwnerCallSummary = {
  readonly id: string;
  readonly status: OwnerCallStatus;
  readonly callAt: Date;
  readonly placedAt: Date | null;
  readonly canceledAt: Date | null;
  readonly failureReason: string | null;
  readonly source: string;
  readonly category: string;
  readonly subject: string;
  readonly reference: string | null;
  readonly eventAt: Date | null;
  readonly questionsAsked: number;
  /** The owner line it rang, masked; null until it rang. */
  readonly to: string | null;
  readonly call: OwnerCallLeg | null;
  /** The handoff this call is the callback for, if it is one. */
  readonly fromHandoffId: string | null;
  /** What this call left for Hermes once it ended, if anything yet. */
  readonly handoff: {
    readonly id: string;
    readonly status: OwnerCallHandoffStatus;
  } | null;
  readonly createdAt: Date;
};

export type RequestOwnerCallResult = {
  readonly ownerCall: OwnerCallSummary;
  /** True when this key had already made the request; nothing new was done. */
  readonly alreadyRequested: boolean;
};

export type PlaceOwnerCallOutcome =
  | "placed"
  | "deferred"
  | "failed"
  /** Not SCHEDULED any more (placed elsewhere, cancelled): nothing done. */
  | "skipped";

/** The Call row's idempotency key for an owner call: one ring per request. */
export function ownerCallOutboxKey(ownerCallId: string): string {
  return `owner-call:${ownerCallId}`;
}

/** The key a caller sent, checked: a call without one could ring twice. */
export function requireCallKey(raw: string): string {
  const idempotencyKey = raw.trim();
  if (!idempotencyKey || idempotencyKey.length > 200) {
    throw new DomainValidationError(
      "A call needs an idempotency key so a retry cannot ring the owner twice.",
      "idempotencyKey",
    );
  }
  return idempotencyKey;
}

// ── Reading ─────────────────────────────────────────────────────────────

const SUMMARY_SELECT = {
  callAt: true,
  canceledAt: true,
  category: true,
  createdAt: true,
  eventAt: true,
  failureReason: true,
  fromHandoffId: true,
  handoff: { select: { id: true, status: true } },
  id: true,
  placedAt: true,
  questionsAsked: true,
  reference: true,
  source: true,
  status: true,
  subject: true,
  call: {
    select: {
      agentTranscript: true,
      answeredBy: true,
      answeredAt: true,
      customerNumber: true,
      durationSeconds: true,
      endedAt: true,
      flowStep: true,
      id: true,
      needsReconciliation: true,
      providerErrorTitle: true,
      recordings: {
        orderBy: { createdAt: "asc" },
        select: { id: true, status: true, transcript: true },
      },
      status: true,
    },
  },
} satisfies Prisma.OwnerCallSelect;

type SummaryRow = Prisma.OwnerCallGetPayload<{ select: typeof SUMMARY_SELECT }>;

function toSummary(row: SummaryRow): OwnerCallSummary {
  const call = row.call;
  return {
    call: call
      ? {
          answered: call.answeredBy !== null,
          answeredAt: call.answeredAt,
          callId: call.id,
          durationSeconds: call.durationSeconds,
          endedAt: call.endedAt,
          flowStep: call.flowStep,
          needsReconciliation: call.needsReconciliation,
          problem: call.providerErrorTitle,
          recordings: call.recordings.map((recording) => ({
            available: recording.status === "STORED",
            id: recording.id,
            transcript: recording.transcript,
          })),
          status: call.status,
          transcript: call.agentTranscript,
        }
      : null,
    callAt: row.callAt,
    canceledAt: row.canceledAt,
    category: row.category,
    createdAt: row.createdAt,
    eventAt: row.eventAt,
    failureReason: row.failureReason,
    fromHandoffId: row.fromHandoffId ?? null,
    handoff: row.handoff ?? null,
    id: row.id,
    placedAt: row.placedAt,
    questionsAsked: row.questionsAsked,
    reference: row.reference,
    source: row.source,
    status: row.status,
    subject: row.subject,
    to: call ? maskNumber(call.customerNumber) : null,
  };
}

async function summaryById(
  db: DomainDb,
  ownerCallId: string,
): Promise<OwnerCallSummary> {
  const row = await db.ownerCall.findUnique({
    select: SUMMARY_SELECT,
    where: { id: ownerCallId },
  });
  if (!row) throw new DomainNotFoundError("That owner call was not found.");
  return toSummary(row);
}

/** One owner call, for Hermes. Never any other call. */
export async function readOwnerCall(
  principal: DomainPrincipal,
  input: { readonly ownerCallId: string },
  db: DomainDb,
): Promise<OwnerCallSummary> {
  requireAdminPrincipal(principal);
  return summaryById(db, input.ownerCallId);
}

/**
 * Hermes's list: everything still to ring (soonest first), then the most
 * recent that have rung, failed or been cancelled — and, however old, every
 * call whose handoff never reached Hermes.
 */
export async function listOwnerCalls(
  principal: DomainPrincipal,
  db: DomainDb,
  input: { readonly recentLimit?: number } = {},
): Promise<{
  readonly pending: readonly OwnerCallSummary[];
  readonly recent: readonly OwnerCallSummary[];
  readonly handoffFailed: readonly OwnerCallSummary[];
}> {
  requireAdminPrincipal(principal);
  const open = [OwnerCallStatus.SCHEDULED, OwnerCallStatus.PLACING];
  const [pending, recent, handoffFailed] = await Promise.all([
    db.ownerCall.findMany({
      orderBy: { callAt: "asc" },
      select: SUMMARY_SELECT,
      take: 200,
      where: { status: { in: open } },
    }),
    db.ownerCall.findMany({
      orderBy: { createdAt: "desc" },
      select: SUMMARY_SELECT,
      take: Math.min(Math.max(input.recentLimit ?? 50, 1), 200),
      where: { status: { notIn: open } },
    }),
    db.ownerCall.findMany({
      orderBy: { createdAt: "asc" },
      select: SUMMARY_SELECT,
      take: 200,
      where: { handoff: { is: { status: OwnerCallHandoffStatus.FAILED } } },
    }),
  ]);
  return {
    handoffFailed: handoffFailed.map(toSummary),
    pending: pending.map(toSummary),
    recent: recent.map(toSummary),
  };
}

// ── Asking ──────────────────────────────────────────────────────────────

type CleanBriefing = {
  readonly category: OwnerCallCategory;
  readonly subject: string;
  readonly agenda: string[];
  readonly context: string;
  readonly reference: string | null;
  readonly eventAt: Date | null;
};

function oneLine(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

/** The briefing as the business takes it: bounded, so it fits a phone call. */
function cleanBriefing(input: RequestOwnerCallInput): CleanBriefing {
  const L = OWNER_CALL_LIMITS;
  if (!isOwnerCallCategory(input.category)) {
    throw new DomainValidationError(
      `category must be one of ${OWNER_CALL_CATEGORIES.join(", ")}.`,
      "category",
    );
  }
  const subject = oneLine(input.subject);
  if (!subject) {
    throw new DomainValidationError("Give the call a subject.", "subject");
  }
  if (subject.length > L.subjectMaxChars) {
    throw new DomainValidationError(
      `Keep the subject to ${L.subjectMaxChars} characters.`,
      "subject",
    );
  }
  const agenda = input.agenda.map(oneLine).filter(Boolean);
  if (agenda.length > L.agendaMaxItems) {
    throw new DomainValidationError(
      `Keep the agenda to ${L.agendaMaxItems} points; put the detail in the context.`,
      "agenda",
    );
  }
  if (agenda.some((item) => item.length > L.agendaItemMaxChars)) {
    throw new DomainValidationError(
      `Keep each agenda point to ${L.agendaItemMaxChars} characters; put the detail in the context.`,
      "agenda",
    );
  }
  const context = input.context.trim();
  if (context.length > L.contextMaxChars) {
    throw new DomainValidationError(
      `Keep the context to ${L.contextMaxChars} characters: it is read on a phone call.`,
      "context",
    );
  }
  if (!context && agenda.length === 0) {
    throw new DomainValidationError(
      "Give Mili something to say: an agenda, a context, or both.",
      "context",
    );
  }
  const reference = input.reference ? oneLine(input.reference) : null;
  if (reference && reference.length > L.referenceMaxChars) {
    throw new DomainValidationError(
      `Keep the reference to ${L.referenceMaxChars} characters.`,
      "reference",
    );
  }
  const eventAt = input.eventAt ?? null;
  if (eventAt && Number.isNaN(eventAt.getTime())) {
    throw new DomainValidationError("eventAt is not a date.", "eventAt");
  }
  return {
    agenda,
    category: input.category,
    context,
    eventAt,
    reference: reference || null,
    subject,
  };
}

/** When to ring, or null for now. */
function cleanCallAt(raw: Date | null | undefined, now: Date): Date | null {
  if (!raw) return null;
  if (Number.isNaN(raw.getTime())) {
    throw new DomainValidationError("call_at is not a date.", "callAt");
  }
  if (raw.getTime() <= now.getTime() + NOW_WINDOW_MS) return null;
  const latest =
    now.getTime() + OWNER_CALL_LIMITS.scheduleMaxDays * 24 * 60 * 60 * 1000;
  if (raw.getTime() > latest) {
    throw new DomainValidationError(
      `A call can be scheduled up to ${OWNER_CALL_LIMITS.scheduleMaxDays} days ahead.`,
      "callAt",
    );
  }
  return raw;
}

/**
 * Why Mili may not ring the owner now, or null: she is already on a call to
 * them, or has rung OWNER_CALL_LIMITS.perHour times in the last hour.
 */
async function ownerCallBlocker(
  db: DomainDb,
  now: Date,
  /** The call row this placement has just reserved, not counted against it. */
  exceptCallId?: string,
): Promise<string | null> {
  const owned = {
    direction: CommsDirection.OUTBOUND,
    staffTarget: CallStaffTarget.AGENT,
    ...(exceptCallId ? { id: { not: exceptCallId } } : {}),
  };
  const [live, lastHour] = await Promise.all([
    db.call.count({
      where: {
        ...owned,
        startedAt: { gte: new Date(now.getTime() - STALE_LIVE_CALL_MS) },
        status: {
          in: [
            CallStatus.QUEUED,
            CallStatus.INITIATED,
            CallStatus.RINGING,
            CallStatus.IN_PROGRESS,
          ],
        },
      },
    }),
    db.call.count({
      where: {
        ...owned,
        startedAt: { gte: new Date(now.getTime() - 60 * 60 * 1000) },
        status: { not: CallStatus.FAILED },
      },
    }),
  ]);
  if (live > 0) return OWNER_CALL_REFUSALS.busy;
  if (lastHour >= OWNER_CALL_LIMITS.perHour) return OWNER_CALL_REFUSALS.tooMany;
  return null;
}

/**
 * The limits failed when checked again inside the transaction that reserves
 * the call row (placeOwnerCall's `prepare`). Thrown to roll that transaction
 * back, so nothing of the attempt is kept.
 */
class OwnerCallHeldError extends DomainTransitionError {}

function isUniqueViolation(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError
    && error.code === "P2002"
  );
}

/** What placing a call needs from the carrier, and where it rings from. */
export type OwnerCallVoicePort = {
  /** Ring the owner. Throws CommsError. */
  readonly placeCall: (
    request: PlaceCallRequest,
  ) => Promise<{ readonly providerCallId: string }>;
};

type Ports = {
  readonly voice?: OwnerCallVoicePort | null;
  /** Hermes's own Telnyx number: where the call comes from. */
  readonly from?: string | null;
  /**
   * Numbers an owner line may never be: `from`, plus any Royal business
   * number listed in OWNER_CALLS_BLOCKED_NUMBERS.
   */
  readonly blockedNumbers?: readonly string[];
  /**
   * Mili can take the call when it is answered (GPT-Live and the stream
   * secret are configured). False: nothing rings, rather than the owner
   * picking up to a hang-up.
   */
  readonly voiceAgent?: boolean;
};

/** How long the owner's phone rings before it is given up as unanswered. */
export const OWNER_CALL_RING_SECONDS = 30;

export const OWNER_CALL_PLACE_REFUSALS = {
  noCalls:
    "Calling isn't available: the owner-calls service has no Telnyx number or credentials configured.",
  miliOff:
    "Mili isn't switched on in the owner-calls service, so she can't make the call. Check AI_GATEWAY_API_KEY and OWNER_CALLS_STREAM_SECRET.",
} as const;

/**
 * Ask Mili to ring the owner: now, or at `callAt`. ADMIN or a trusted
 * system channel (Hermes, authenticated by its secret).
 *
 * "Now" is held to the owner line, one call at a time and the hourly cap
 * before anything is written, so a refusal leaves the key free to try again.
 * A scheduled call is checked for the owner line now (so Hermes hears of a
 * missing one at once) and for the rest when it is due.
 */
export async function requestOwnerCall(
  principal: DomainPrincipal,
  input: RequestOwnerCallInput,
  db: TransactionalDomainDb,
  ports: Ports = {},
): Promise<RequestOwnerCallResult> {
  requireAdminPrincipal(principal);
  const now = input.now ?? new Date();
  const idempotencyKey = requireCallKey(input.idempotencyKey);
  const briefing = cleanBriefing(input);
  const callAt = cleanCallAt(input.callAt, now);

  const handoffId = input.handoffId?.trim() || null;
  /**
   * The call this key already made, as a replay. For a callback the key must
   * have been used for this same handoff: a key from another call (or from a
   * callback that failed and was unlinked) would otherwise answer "already
   * scheduled" and leave this handoff unresolved.
   */
  const replayOf = async (
    found: {
      readonly id: string;
      readonly fromHandoffId: string | null;
      readonly fromHandoffRevision: number | null;
    } | null,
  ): Promise<RequestOwnerCallResult | null> => {
    if (!found) return null;
    if (handoffId && found.fromHandoffId !== handoffId) {
      throw new DomainValidationError(
        OWNER_CALL_REFUSALS.keyForOtherHandoff,
        "idempotencyKey",
      );
    }
    // The same key for a newer revision is a new intent, not a replay: the
    // callback it made answers the older request.
    if (handoffId && !sameRevision(found.fromHandoffRevision)) {
      throw new DomainValidationError(
        OWNER_CALL_REFUSALS.keyForOtherRevision,
        "idempotencyKey",
      );
    }
    return {
      alreadyRequested: true,
      ownerCall: await summaryById(db, found.id),
    };
  };
  /**
   * Whether a callback booked for this revision answers the request: always
   * when no revision was presented or it predates the revision being kept.
   */
  const sameRevision = (scheduledFor: number | null | undefined) =>
    input.handoffRevision === undefined
    || input.handoffRevision === null
    || scheduledFor === undefined
    || scheduledFor === null
    || scheduledFor === input.handoffRevision;
  const byKey = () =>
    db.ownerCall.findUnique({
      select: { fromHandoffId: true, fromHandoffRevision: true, id: true },
      where: { idempotencyKey },
    });
  /**
   * The callback another request already scheduled for this handoff, if it
   * answers this request's revision (a booking for an older one does not).
   */
  const byHandoff = async () => {
    if (!handoffId) return null;
    const found = await db.ownerCall.findUnique({
      select: { fromHandoffRevision: true, id: true },
      where: { fromHandoffId: handoffId },
    });
    return found && sameRevision(found.fromHandoffRevision) ? found : null;
  };

  const replay = await replayOf(await byKey());
  if (replay) return replay;

  if (handoffId) {
    const { existingCallbackId } = await handoffForCallback(
      db,
      handoffId,
      input.handoffRevision,
    );
    if (existingCallbackId) {
      return {
        alreadyRequested: true,
        ownerCall: await summaryById(db, existingCallbackId),
      };
    }
  }

  if (!(await readOwnerLine(db))) {
    throw new DomainTransitionError(OWNER_CALL_REFUSALS.noLine);
  }
  if (!callAt) {
    const blocker = await ownerCallBlocker(db, now);
    if (blocker) {
      // A copy of this request may have landed (and be ringing) since the
      // key was read — or, for a callback, another request for the same
      // handoff: that copy is the busy call, so answer with it. A call for
      // anything else keeps the refusal.
      const landed = await replayOf(await byKey());
      if (landed) return landed;
      const sibling = await byHandoff();
      if (sibling) {
        return {
          alreadyRequested: true,
          ownerCall: await summaryById(db, sibling.id),
        };
      }
      throw new DomainTransitionError(blocker);
    }
  }

  const source = principal.kind === "system" ? principal.reason : "app";
  let ownerCallId: string;
  try {
    const made = await db.$transaction(async (tx) => {
      if (handoffId) {
        // The check that holds, under the handoff's lock: resolved without a
        // callback, or given one, since the first look.
        const claim = await claimHandoffForCallback(
          tx,
          handoffId,
          input.handoffRevision,
        );
        if (claim.existingCallbackId) {
          return { id: claim.existingCallbackId, replay: true };
        }
      }
      const created = await tx.ownerCall.create({
        data: {
          ...briefing,
          callAt: callAt ?? now,
          fromHandoffId: handoffId,
          fromHandoffRevision: handoffId
            ? (input.handoffRevision ?? null)
            : null,
          idempotencyKey,
          source,
          status: OwnerCallStatus.SCHEDULED,
        },
        select: { id: true },
      });
      if (handoffId) {
        // Scheduling the callback is what resolves the handoff; a failed
        // ring reopens it (reopenHandoffForFailedCallback).
        await resolveHandoffByCallback(tx, {
          callAt: callAt ?? now,
          callbackOwnerCallId: created.id,
          handoffId,
          now,
        });
      }
      await recordAgentCallEvent(
        tx,
        { ownerCallId: created.id },
        {
          at: now,
          detail: {
            by: describePrincipal(principal),
            callAt: (callAt ?? now).toISOString(),
            category: briefing.category,
            ...(handoffId ? { handoffId } : {}),
            scheduled: callAt !== null,
            subject: briefing.subject,
          },
          kind: callAt
            ? AGENT_CALL_EVENT.ownerCallScheduled
            : AGENT_CALL_EVENT.ownerCallRequested,
        },
      );
      return { id: created.id, replay: false };
    });
    if (made.replay) {
      return {
        alreadyRequested: true,
        ownerCall: await summaryById(db, made.id),
      };
    }
    ownerCallId = made.id;
  } catch (error) {
    // Two copies of one request (or two callbacks for one handoff) at once:
    // the first one won — if it was for this handoff.
    if (!isUniqueViolation(error)) throw error;
    const replayed = await replayOf(await byKey());
    if (replayed) return replayed;
    const sibling = await byHandoff();
    if (!sibling) throw error;
    return {
      alreadyRequested: true,
      ownerCall: await summaryById(db, sibling.id),
    };
  }

  if (!callAt) {
    await placeOwnerCall(principal, { now, ownerCallId }, db, ports, {
      throwOnFailure: true,
    });
  }
  return {
    alreadyRequested: false,
    ownerCall: await summaryById(db, ownerCallId),
  };
}

// ── Ringing ─────────────────────────────────────────────────────────────

async function settle(
  db: TransactionalDomainDb,
  ownerCallId: string,
  status: "FAILED" | "SCHEDULED",
  event: {
    readonly kind: (typeof AGENT_CALL_EVENT)[keyof typeof AGENT_CALL_EVENT];
    readonly at: Date;
    readonly reason: string;
    /**
     * A failure that definitely didn't ring: a callback's handoff goes back
     * to Hermes. False when the carrier may have rung the owner.
     */
    readonly didNotRing?: boolean;
  },
): Promise<void> {
  await db.$transaction(async (tx) => {
    await tx.ownerCall.update({
      data:
        status === "FAILED"
          ? { failureReason: event.reason, status: OwnerCallStatus.FAILED }
          : { status: OwnerCallStatus.SCHEDULED },
      where: { id: ownerCallId },
    });
    await recordAgentCallEvent(
      tx,
      { ownerCallId },
      { at: event.at, detail: { reason: event.reason }, kind: event.kind },
    );
    if (status === "FAILED" && event.didNotRing !== false) {
      await reopenHandoffForFailedCallback(tx, {
        now: event.at,
        ownerCallId,
        reason: event.reason,
      });
    }
  });
}

/**
 * Ring one SCHEDULED owner call now. The timer's and an immediate request's
 * shared path. The SCHEDULED → PLACING claim is the lock: whoever loses it
 * does nothing.
 *
 * Held up by Mili being busy or the hourly cap, a call goes back to
 * SCHEDULED for the next run — until it is OWNER_CALL_LIMITS.missedAfterMinutes
 * late, when it is dropped as missed. Any other refusal fails it, and so does
 * a carrier error; an ambiguous carrier answer is never retried.
 */
export async function placeOwnerCall(
  principal: DomainPrincipal,
  input: { readonly ownerCallId: string; readonly now?: Date },
  db: TransactionalDomainDb,
  ports: Ports = {},
  options: { readonly throwOnFailure?: boolean } = {},
): Promise<PlaceOwnerCallOutcome> {
  requireAdminPrincipal(principal);
  const now = input.now ?? new Date();
  const { ownerCallId } = input;
  const claimed = await db.ownerCall.updateMany({
    data: { status: OwnerCallStatus.PLACING },
    where: { id: ownerCallId, status: OwnerCallStatus.SCHEDULED },
  });
  if (claimed.count === 0) return "skipped";
  const request = await db.ownerCall.findUnique({
    select: { callAt: true, category: true },
    where: { id: ownerCallId },
  });
  if (!request) return "skipped";

  const fail = async (reason: string, error?: unknown, didNotRing = true) => {
    await settle(db, ownerCallId, "FAILED", {
      at: new Date(),
      didNotRing,
      kind: AGENT_CALL_EVENT.ownerCallFailed,
      reason,
    });
    if (options.throwOnFailure) {
      throw error instanceof Error ? error : new DomainTransitionError(reason);
    }
    return "failed" as const;
  };

  const line = await readOwnerLine(db);
  if (!line) return fail(OWNER_CALL_REFUSALS.noLine);
  // The numbers calls come from may have changed since the line was saved.
  const blocked = [
    ...(ports.blockedNumbers ?? []),
    ...(ports.from ? [ports.from] : []),
  ];
  if (
    isBusinessNumber(
      line.e164,
      blocked.map((e164) => ({ e164 })),
    )
  ) {
    return fail(OWNER_CALL_REFUSALS.businessNumber);
  }

  // Too late to be worth ringing, whatever held it up (Mili busy, a timer
  // that was lost and re-armed by the hourly backstop).
  const lateMs = now.getTime() - request.callAt.getTime();
  if (lateMs > OWNER_CALL_LIMITS.missedAfterMinutes * 60 * 1000) {
    return fail(OWNER_CALL_REFUSALS.missed);
  }

  const holdUp = async (blocker: string) => {
    if (options.throwOnFailure) return fail(blocker);
    await settle(db, ownerCallId, "SCHEDULED", {
      at: now,
      kind: AGENT_CALL_EVENT.ownerCallDeferred,
      reason: blocker,
    });
    return "deferred" as const;
  };

  // A first look that writes nothing; the check that holds is in `prepare`.
  const blocker = await ownerCallBlocker(db, now);
  if (blocker) return holdUp(blocker);

  try {
    const placed = await ringOwnerLine({ line, now, ownerCallId }, db, ports);
    await db.$transaction(async (tx) => {
      await tx.ownerCall.update({
        data: { placedAt: now, status: OwnerCallStatus.PLACED },
        where: { id: ownerCallId },
      });
      await recordAgentCallEvent(
        tx,
        { callId: placed.callId, ownerCallId },
        {
          at: new Date(),
          detail: { callId: placed.callId, to: maskNumber(line.e164) },
          kind: AGENT_CALL_EVENT.ownerCallPlaced,
        },
      );
    });
    return "placed";
  } catch (error) {
    if (error instanceof OwnerCallHeldError) return holdUp(error.message);
    if (!isDomainError(error)) {
      // Unexpected: the claim stays PLACING, so nothing re-rings it blindly.
      // The hourly backstop settles it (recoverStalePlacingOwnerCalls).
      throw error;
    }
    return fail(error.message, error, !(await mayHaveRung(db, ownerCallId)));
  }
}

/**
 * Reserve the Call row and ring the owner line: the app's placeStaffCall, for
 * the one case this service has (Mili takes the call herself, nobody on the
 * team is rung).
 *
 * The row is created, and the OwnerCall linked to it, in one transaction that
 * holds the placement lock and checks the limits again, so two calls due in
 * the same minute cannot both find Mili free. That commits before the carrier
 * is asked. Then:
 *
 *   the carrier gave an id     the row is INITIATED (unless a webhook already
 *                              moved it on)
 *   it refused, definitely     the row is FAILED with its reason: nothing rang
 *   no clear answer            the row is flagged needsReconciliation: it may
 *                              have rung, and is never rung again
 *
 * Either failure throws a DomainSideEffectError, retryable only when nothing
 * rang.
 */
async function ringOwnerLine(
  input: {
    readonly ownerCallId: string;
    readonly line: { readonly e164: string; readonly nickname: string };
    readonly now: Date;
  },
  db: TransactionalDomainDb,
  ports: Ports,
): Promise<{ readonly callId: string }> {
  const { line, now, ownerCallId } = input;
  const key = ownerCallOutboxKey(ownerCallId);
  const prior = await db.call.findUnique({
    select: { id: true, needsReconciliation: true, status: true },
    where: { idempotencyKey: key },
  });
  if (prior?.needsReconciliation) {
    throw new DomainSideEffectError(
      OWNER_CALL_REFUSALS.uncertain,
      "voice",
      false,
    );
  }
  if (prior && prior.status !== CallStatus.FAILED) return { callId: prior.id };

  const voice = ports.voice ?? null;
  const from = ports.from ?? null;
  if (!voice || !from) {
    throw new DomainSideEffectError(
      OWNER_CALL_PLACE_REFUSALS.noCalls,
      "voice",
      false,
    );
  }
  if (ports.voiceAgent === false) {
    throw new DomainSideEffectError(
      OWNER_CALL_PLACE_REFUSALS.miliOff,
      "voice",
      false,
    );
  }

  const callId = await db.$transaction(async (tx) => {
    const fields = {
      businessNumber: from,
      contactName: line.nickname,
      customerNumber: line.e164,
      endedAt: null,
      flowStep: CallFlowStep.DIALING_CUSTOMER,
      providerErrorCode: null,
      providerErrorTitle: null,
      staffTarget: CallStaffTarget.AGENT,
      startedAt: now,
      status: CallStatus.QUEUED,
    };
    const call = await tx.call.upsert({
      create: {
        ...fields,
        direction: CommsDirection.OUTBOUND,
        idempotencyKey: key,
        provider: "TELNYX",
        staffUserId: null,
      },
      select: { id: true },
      // Only reachable after a definite refusal: nothing rang.
      update: fields,
      where: { idempotencyKey: key },
    });
    // The limits again, behind one lock and in the transaction that reserves
    // this call row. Committed (lock released) before the carrier is asked.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${PLACE_LOCK_KEY}, 0))`;
    const held = await ownerCallBlocker(tx, now, call.id);
    if (held) throw new OwnerCallHeldError(held);
    // Before the phone rings: Mili's session finds the briefing by it.
    await tx.ownerCall.update({
      data: { callId: call.id },
      where: { id: ownerCallId },
    });
    return call.id;
  });

  let providerCallId: string;
  try {
    ({ providerCallId } = await voice.placeCall({
      callId,
      from,
      timeLimitSeconds: CALL_TIME_LIMIT_SECONDS,
      timeoutSeconds: OWNER_CALL_RING_SECONDS,
      to: line.e164,
    }));
  } catch (error) {
    const definite = commsDefinitelyNotSent(error);
    await db.call.update({
      data: definite
        ? {
            endedAt: new Date(),
            flowStep: CallFlowStep.ENDED,
            providerErrorCode: isCommsError(error) ? error.providerCode : null,
            providerErrorTitle: isCommsError(error)
              ? error.message
              : "The carrier refused the call.",
            status: CallStatus.FAILED,
          }
        : {
            needsReconciliation: true,
            providerErrorTitle:
              "The carrier did not confirm this call. Check its call log before calling again.",
          },
      where: { id: callId },
    });
    throw new DomainSideEffectError(
      definite
        ? `The call wasn't placed: ${isCommsError(error) ? error.message : "the carrier refused it."}`
        : OWNER_CALL_REFUSALS.uncertain,
      "voice",
      definite,
      { cause: error },
    );
  }

  // Webhooks can beat this write: only set INITIATED if nothing has moved it.
  await db.$transaction(async (tx) => {
    await tx.call.update({ data: { providerCallId }, where: { id: callId } });
    await tx.call.updateMany({
      data: { status: CallStatus.INITIATED },
      where: { id: callId, status: CallStatus.QUEUED },
    });
  });
  return { callId };
}

/**
 * Whether the carrier may have rung the owner for this call: it gave a call
 * id and did not refuse, or it never confirmed either way. A callback that
 * may have rung keeps its handoff until a person checks the carrier's log.
 */
async function mayHaveRung(
  db: DomainDb,
  ownerCallId: string,
): Promise<boolean> {
  const row = await db.ownerCall.findUnique({
    select: {
      call: {
        select: {
          needsReconciliation: true,
          providerCallId: true,
          status: true,
        },
      },
    },
    where: { id: ownerCallId },
  });
  const call = row?.call;
  if (!call) return false;
  return (
    call.needsReconciliation
    || (call.providerCallId !== null && call.status !== CallStatus.FAILED)
  );
}

/**
 * Settle claims left PLACING by a placement that stopped part way (a
 * database failure, a function cut off). The call row is linked in the
 * transaction that reserves it, before the carrier is asked, so:
 *
 *   no call linked           nothing was committed and nothing rang: back to
 *                            SCHEDULED, for its timer to ring it or drop it
 *                            as missed
 *   the carrier gave an id   it rang: PLACED
 *   the call row failed      FAILED, with the carrier's reason
 *   anything else            it may have rung: FAILED as uncertain, and
 *                            never rung again
 *
 * Returns the ids sent back to SCHEDULED, for their timers to be armed.
 */
export async function recoverStalePlacingOwnerCalls(
  principal: DomainPrincipal,
  input: { readonly now?: Date },
  db: TransactionalDomainDb,
): Promise<readonly string[]> {
  requireAdminPrincipal(principal);
  const now = input.now ?? new Date();
  const stale = await db.ownerCall.findMany({
    orderBy: { updatedAt: "asc" },
    select: {
      call: {
        select: {
          id: true,
          providerCallId: true,
          providerErrorTitle: true,
          startedAt: true,
          status: true,
        },
      },
      id: true,
      updatedAt: true,
    },
    take: 50,
    where: {
      status: OwnerCallStatus.PLACING,
      updatedAt: { lt: new Date(now.getTime() - STALE_PLACING_MS) },
    },
  });
  const rearm: string[] = [];
  for (const row of stale) {
    const call = row.call;
    // Only the same stale claim: a placement that moved on since is left be.
    const where = {
      id: row.id,
      status: OwnerCallStatus.PLACING,
      updatedAt: row.updatedAt,
    };
    let outcome: {
      readonly data: Prisma.OwnerCallUpdateManyMutationInput;
      readonly kind: (typeof AGENT_CALL_EVENT)[keyof typeof AGENT_CALL_EVENT];
      readonly detail: Record<string, unknown>;
    };
    if (!call) {
      outcome = {
        data: { status: OwnerCallStatus.SCHEDULED },
        detail: { reason: "Placing was interrupted before it rang." },
        kind: AGENT_CALL_EVENT.ownerCallDeferred,
      };
    } else if (call.providerCallId && call.status !== CallStatus.FAILED) {
      outcome = {
        data: { placedAt: call.startedAt, status: OwnerCallStatus.PLACED },
        detail: { callId: call.id, recovered: true },
        kind: AGENT_CALL_EVENT.ownerCallPlaced,
      };
    } else {
      const reason =
        call.status === CallStatus.FAILED
          ? (call.providerErrorTitle ?? "The carrier refused the call.")
          : OWNER_CALL_REFUSALS.uncertain;
      outcome = {
        data: { failureReason: reason, status: OwnerCallStatus.FAILED },
        detail: { reason },
        kind: AGENT_CALL_EVENT.ownerCallFailed,
      };
    }
    const settled = await db.$transaction(async (tx) => {
      const moved = await tx.ownerCall.updateMany({
        data: outcome.data,
        where,
      });
      if (moved.count === 0) return false;
      await recordAgentCallEvent(
        tx,
        { callId: call?.id, ownerCallId: row.id },
        { at: now, detail: outcome.detail, kind: outcome.kind },
      );
      // Only when the carrier confirmed it refused: an uncertain placement
      // (no carrier id saved, or none confirmed) may have rung, and keeps its
      // handoff linked until someone checks.
      if (
        outcome.kind === AGENT_CALL_EVENT.ownerCallFailed
        && call?.status === CallStatus.FAILED
      ) {
        await reopenHandoffForFailedCallback(tx, {
          now,
          ownerCallId: row.id,
          reason:
            typeof outcome.detail.reason === "string"
              ? outcome.detail.reason
              : "it didn't ring",
        });
      }
      return true;
    });
    if (settled && !call) rearm.push(row.id);
  }
  return rearm;
}

/**
 * Scheduled owner calls that need a timer (lib/workflow/owner-call.ts): the
 * ones named, or every one due before `dueBefore` (overdue included, which
 * the timer then rings or drops as missed). Arming one twice is harmless.
 */
export async function ownerCallsToArm(
  principal: DomainPrincipal,
  input: {
    readonly ownerCallIds?: readonly string[];
    readonly dueBefore?: Date;
  },
  db: DomainDb,
): Promise<readonly { readonly id: string; readonly callAt: Date }[]> {
  requireAdminPrincipal(principal);
  if (!input.ownerCallIds && !input.dueBefore) return [];
  if (input.ownerCallIds && input.ownerCallIds.length === 0) return [];
  return db.ownerCall.findMany({
    orderBy: { callAt: "asc" },
    select: { callAt: true, id: true },
    take: 200,
    where: {
      status: OwnerCallStatus.SCHEDULED,
      ...(input.ownerCallIds ? { id: { in: [...input.ownerCallIds] } } : {}),
      ...(input.dueBefore ? { callAt: { lte: input.dueBefore } } : {}),
    },
  });
}

/** Cancel a call that has not rung yet. ADMIN or Hermes. */
export async function cancelOwnerCall(
  principal: DomainPrincipal,
  input: { readonly ownerCallId: string; readonly now?: Date },
  db: TransactionalDomainDb,
): Promise<OwnerCallSummary> {
  requireAdminPrincipal(principal);
  const now = input.now ?? new Date();
  const by =
    principal.kind === "system"
      ? principal.reason
      : describePrincipal(principal);
  const canceled = await db.$transaction(async (tx) => {
    const updated = await tx.ownerCall.updateMany({
      data: {
        canceledAt: now,
        canceledBy: by,
        status: OwnerCallStatus.CANCELED,
      },
      where: { id: input.ownerCallId, status: OwnerCallStatus.SCHEDULED },
    });
    if (updated.count === 0) return false;
    await recordAgentCallEvent(
      tx,
      { ownerCallId: input.ownerCallId },
      { at: now, detail: { by }, kind: AGENT_CALL_EVENT.ownerCallCanceled },
    );
    return true;
  });
  const summary = await summaryById(db, input.ownerCallId);
  if (!canceled && summary.status !== OwnerCallStatus.CANCELED) {
    throw new DomainTransitionError(OWNER_CALL_REFUSALS.notScheduled);
  }
  return summary;
}

// ── On the call ─────────────────────────────────────────────────────────

/**
 * The briefing for the call a stream token names, or null when it is not an
 * owner call. The token's carrier call id must match the row, as for any
 * caller (callers/resolve.ts), so one call's token never opens another's.
 */
export async function readOwnerCallForVoice(
  authority: VoiceCallAuthority,
  db: DomainDb,
): Promise<OwnerCallVoiceBriefing | null> {
  const call = await db.call.findUnique({
    select: {
      contactName: true,
      direction: true,
      ownerCall: {
        select: {
          agenda: true,
          category: true,
          context: true,
          eventAt: true,
          reference: true,
          subject: true,
        },
      },
      providerCallId: true,
      staffTarget: true,
    },
    where: { id: authority.callId },
  });
  if (
    !call?.ownerCall
    || call.direction !== CommsDirection.OUTBOUND
    || call.staffTarget !== CallStaffTarget.AGENT
    || call.providerCallId !== authority.providerCallId
  ) {
    return null;
  }
  const b = call.ownerCall;
  return {
    agenda: b.agenda,
    callId: authority.callId,
    category: isOwnerCallCategory(b.category) ? b.category : "other",
    context: b.context,
    eventAt: b.eventAt,
    ownerName: call.contactName ?? "there",
    reference: b.reference,
    subject: b.subject,
  };
}

/** What Hermes is told the call is about, with every question. */
function assistantContext(briefing: OwnerCallVoiceBriefing): string {
  return [
    `Mili (Royal Constructions' voice assistant) is on a phone call with ${briefing.ownerName}, briefing them on: ${briefing.subject}.`,
    `Category: ${briefing.category}.`,
    ...(briefing.reference ? [`Your reference: ${briefing.reference}.`] : []),
    ...(briefing.agenda.length
      ? ["Agenda:", ...briefing.agenda.map((item) => `- ${item}`)]
      : []),
    "Answer in two or three short sentences of plain text that can be read aloud. No markdown, links or lists.",
  ].join("\n");
}

/**
 * Pass the owner's question to Hermes and return what Mili may read out.
 *
 * Throws when this is not a live owner call, Hermes is not connected, the
 * call has used its questions, or Hermes fails or answers nothing. Mili is
 * then told she could not check — never that there is no answer.
 */
export async function askOwnerAssistant(
  authority: VoiceCallAuthority,
  input: { readonly question: string },
  db: DomainDb,
  ports: { readonly assistant?: OwnerAssistantPort | null },
): Promise<string> {
  const question = oneLine(input.question).slice(
    0,
    ASK_HERMES_QUESTION_MAX_CHARS,
  );
  if (!question) {
    throw new DomainValidationError("There is no question to ask.", "question");
  }
  const assistant = ports.assistant ?? null;
  if (!assistant) {
    throw new DomainSideEffectError(
      "Agent Factory isn't connected in this runtime.",
      "owner-assistant",
      false,
    );
  }
  const briefing = await readOwnerCallForVoice(authority, db);
  if (!briefing) {
    throw new DomainNotFoundError("This is not an owner call.");
  }
  // Counted before asking, so a failed question still uses one: a desk that
  // keeps asking a question Hermes cannot answer is stopped all the same.
  const counted = await db.ownerCall.updateMany({
    data: { questionsAsked: { increment: 1 } },
    where: {
      callId: authority.callId,
      questionsAsked: { lt: ASK_HERMES_MAX_PER_CALL },
    },
  });
  if (counted.count === 0) {
    throw new DomainTransitionError(
      "This call has already passed Agent Factory as many questions as it may.",
    );
  }
  let answer: string;
  try {
    answer = await assistant.ask({
      callId: authority.callId,
      context: assistantContext(briefing),
      question,
      reference: briefing.reference,
    });
  } catch (error) {
    throw new DomainSideEffectError(
      "Agent Factory didn't answer.",
      "owner-assistant",
      true,
      { cause: error },
    );
  }
  const spoken = answer.replace(/\s+/g, " ").trim();
  if (!spoken) {
    throw new DomainSideEffectError(
      "Agent Factory answered with nothing.",
      "owner-assistant",
      true,
    );
  }
  return spoken.length <= ASK_HERMES_ANSWER_MAX_CHARS
    ? spoken
    : `${spoken.slice(0, ASK_HERMES_ANSWER_MAX_CHARS - 2).trimEnd()} …`;
}
