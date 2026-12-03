import {
  OwnerCallStatus,
  OwnerCallHandoffStatus,
  type CallFlowStep,
  type CallStatus,
  type Prisma,
} from "@prisma/client";

import type { DomainDb, TransactionalDomainDb } from "../../db";
import { DomainNotFoundError } from "../../errors";
import { requireAdminPrincipal, type DomainPrincipal } from "../../principal";
import { maskNumber } from "../shared";
import {
  toAgentCallEventRecord,
  type AgentCallEventRecord,
} from "./agent-events";
import { readCall } from "./outbound";
import {
  readHandoffForOwnerCall,
  type OwnerCallHandoffSummary,
} from "./owner-call-handoff";
import type { CallRecord } from "./records";

// The calls Mili makes to the owner for Hermes, as Admin → Agent calls shows
// them. Read-only. The owner-calls service on Hermes's server
// (services/owner-calls) schedules them, rings them from Hermes's own Telnyx
// number, runs Mili on them and writes these rows into this database. The
// number it rings is still the owner line an admin sets here
// (../owner-line.ts).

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

export type OwnerCallDetail = OwnerCallSummary & {
  readonly agenda: readonly string[];
  readonly context: string;
  /** The full call record (recordings and all), once it has rung. */
  readonly callRecord: CallRecord | null;
  readonly events: readonly AgentCallEventRecord[];
  /** What the call left for Hermes, request by request. */
  readonly handoffDetail: OwnerCallHandoffSummary | null;
};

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

/**
 * The admin's list: everything still to ring (soonest first), then the most
 * recent that have rung, failed or been cancelled — and, however old, every
 * call whose handoff never reached Hermes, so the hub's "not passed to
 * Hermes" count always has rows behind it.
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

/** How many owner calls are still to ring, and how many failed today. Admin. */
export async function countOwnerCalls(
  principal: DomainPrincipal,
  db: DomainDb,
  input: { readonly now?: Date } = {},
): Promise<{ readonly pending: number; readonly failedToday: number }> {
  requireAdminPrincipal(principal);
  const now = input.now ?? new Date();
  const [pending, failedToday] = await Promise.all([
    db.ownerCall.count({
      where: {
        status: { in: [OwnerCallStatus.SCHEDULED, OwnerCallStatus.PLACING] },
      },
    }),
    db.ownerCall.count({
      where: {
        status: OwnerCallStatus.FAILED,
        updatedAt: { gte: new Date(now.getTime() - 24 * 60 * 60 * 1000) },
      },
    }),
  ]);
  return { failedToday, pending };
}

/** One owner call with its briefing, its call record and every event. Admin. */
export async function readOwnerCallDetail(
  principal: DomainPrincipal,
  input: { readonly ownerCallId: string },
  db: TransactionalDomainDb,
): Promise<OwnerCallDetail> {
  requireAdminPrincipal(principal);
  const row = await db.ownerCall.findUnique({
    select: {
      ...SUMMARY_SELECT,
      agenda: true,
      context: true,
      events: {
        orderBy: { occurredAt: "asc" },
        select: { detail: true, id: true, kind: true, occurredAt: true },
      },
    },
    where: { id: input.ownerCallId },
  });
  if (!row) throw new DomainNotFoundError("That owner call was not found.");
  // The desk's events on the call are filed on both; read them once.
  const callEvents = row.call
    ? await db.agentCallEvent.findMany({
        orderBy: { occurredAt: "asc" },
        select: { detail: true, id: true, kind: true, occurredAt: true },
        where: { callId: row.call.id, ownerCallId: null },
      })
    : [];
  const events = [...row.events, ...callEvents]
    .sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime())
    .map(toAgentCallEventRecord);
  return {
    ...toSummary(row),
    agenda: row.agenda,
    callRecord: row.call ? await readCall(db, { id: row.call.id }) : null,
    context: row.context,
    events,
    handoffDetail: row.handoff
      ? await readHandoffForOwnerCall(principal, { ownerCallId: row.id }, db)
      : null,
  };
}
