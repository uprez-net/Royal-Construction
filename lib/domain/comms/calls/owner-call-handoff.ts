import {
  OwnerCallHandoffStatus,
  type CallStatus,
  type Prisma,
} from "@prisma/client";

import type { DomainDb } from "../../db";
import { requireAdminPrincipal, type DomainPrincipal } from "../../principal";

// What an owner call left for Hermes once it ended, as Admin → Agent calls
// shows it. Read-only: the owner-calls service on Hermes's server
// (services/owner-calls) notes the owner's requests, delivers the handoff to
// Hermes, checks it was acted on and retries it. This file only reads the
// rows it writes.

export type OwnerCallHandoffRequestRecord = {
  readonly request: string;
  readonly callBack: boolean;
  readonly timing: string | null;
  readonly source: string;
  readonly at: Date;
};

export type OwnerCallHandoffSummary = {
  readonly id: string;
  readonly ownerCallId: string;
  readonly status: OwnerCallHandoffStatus;
  readonly subject: string;
  readonly reference: string | null;
  readonly readyAt: Date | null;
  readonly attempts: number;
  /** 0 when first sent; bumped each time it is reopened. */
  readonly revision: number;
  readonly lastError: string | null;
  readonly deliveredAt: Date | null;
  /** What Hermes replied when it took it. */
  readonly hermesReply: string | null;
  readonly resolvedAt: Date | null;
  readonly resolution: string | null;
  readonly callbackOwnerCallId: string | null;
  readonly requests: readonly OwnerCallHandoffRequestRecord[];
  /** Did the owner pick up, and for how long. Null until it rang. */
  readonly call: {
    readonly callId: string;
    readonly answered: boolean;
    readonly status: CallStatus;
    readonly durationSeconds: number | null;
  } | null;
};

/** Still Hermes's to deal with. OPEN (the call is on) is not yet. */
const OUTSTANDING: OwnerCallHandoffStatus[] = [
  OwnerCallHandoffStatus.PENDING,
  OwnerCallHandoffStatus.DELIVERING,
  OwnerCallHandoffStatus.DELIVERED,
  OwnerCallHandoffStatus.FAILED,
];

// ── Reading ─────────────────────────────────────────────────────────────

const HANDOFF_SELECT = {
  attempts: true,
  callback: { select: { id: true } },
  deliveredAt: true,
  hermesReply: true,
  id: true,
  lastError: true,
  ownerCall: {
    select: {
      call: {
        select: {
          agentTranscript: true,
          answeredAt: true,
          answeredBy: true,
          durationSeconds: true,
          endedAt: true,
          id: true,
          recordings: {
            orderBy: { createdAt: "asc" },
            select: { transcript: true, transcriptStatus: true },
          },
          startedAt: true,
          status: true,
        },
      },
      category: true,
      fromHandoffId: true,
      id: true,
      reference: true,
      subject: true,
    },
  },
  readyAt: true,
  requests: {
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: {
      callBack: true,
      createdAt: true,
      request: true,
      source: true,
      timing: true,
    },
  },
  resolution: true,
  resolvedAt: true,
  revision: true,
  status: true,
} satisfies Prisma.OwnerCallHandoffSelect;

type HandoffRow = Prisma.OwnerCallHandoffGetPayload<{
  select: typeof HANDOFF_SELECT;
}>;

function answered(call: {
  readonly answeredAt: Date | null;
  readonly answeredBy: unknown;
}): boolean {
  return call.answeredBy !== null || call.answeredAt !== null;
}

function toSummary(row: HandoffRow): OwnerCallHandoffSummary {
  const call = row.ownerCall.call;
  return {
    attempts: row.attempts,
    call: call
      ? {
          answered: answered(call),
          callId: call.id,
          durationSeconds: call.durationSeconds,
          status: call.status,
        }
      : null,
    callbackOwnerCallId: row.callback?.id ?? null,
    deliveredAt: row.deliveredAt,
    hermesReply: row.hermesReply,
    id: row.id,
    lastError: row.lastError,
    ownerCallId: row.ownerCall.id,
    readyAt: row.readyAt,
    reference: row.ownerCall.reference,
    requests: row.requests.map((r) => ({
      at: r.createdAt,
      callBack: r.callBack,
      request: r.request,
      source: r.source,
      timing: r.timing,
    })),
    resolution: row.resolution,
    resolvedAt: row.resolvedAt,
    revision: row.revision ?? 0,
    status: row.status,
    subject: row.ownerCall.subject,
  };
}

/** The handoff an owner call left, if any. Admin page. */
export async function readHandoffForOwnerCall(
  principal: DomainPrincipal,
  input: { readonly ownerCallId: string },
  db: DomainDb,
): Promise<OwnerCallHandoffSummary | null> {
  requireAdminPrincipal(principal);
  const row = await db.ownerCallHandoff.findUnique({
    select: HANDOFF_SELECT,
    where: { ownerCallId: input.ownerCallId },
  });
  return row ? toSummary(row) : null;
}

/** Outstanding handoffs, and how many of them failed to reach Hermes. */
export async function countOwnerCallHandoffs(
  principal: DomainPrincipal,
  db: DomainDb,
): Promise<{ readonly outstanding: number; readonly failed: number }> {
  requireAdminPrincipal(principal);
  const [outstanding, failed] = await Promise.all([
    db.ownerCallHandoff.count({ where: { status: { in: OUTSTANDING } } }),
    db.ownerCallHandoff.count({
      where: { status: OwnerCallHandoffStatus.FAILED },
    }),
  ]);
  return { failed, outstanding };
}
