import type { Prisma } from "@prisma/client";

import type { DomainDb } from "../db";
import { attributionUserId, type DomainPrincipal } from "../principal";

// The financial audit trail (SEC-03): actor, time, channel, action, and the
// values before and after, for every money-related change. Written in the same
// transaction as the change and allowed to throw: a money change with no
// history is the change half-done, so a failed audit row rolls it back.

export type FinancialAuditChannel = "APP" | "EVE" | "XERO" | "EMAIL" | "SYSTEM";

export type FinancialAuditEntry = {
  /** Null for a company-wide change: a supplier, the overhead pool, BAS. */
  readonly projectId: string | null;
  readonly recordType:
    | "COMMITMENT"
    | "COMMITMENT_CHANGE"
    | "PLANNED_PAYMENT"
    | "COMMITMENT_BILL"
    | "TRADIE_INVOICE"
    | "BILL_INBOX"
    | "CLIENT_RECEIPT"
    | "MATERIAL"
    | "SETTINGS"
    | "SUPPLIER"
    | "SUPPLIER_ORDER"
    | "OVERHEAD_RATE"
    | "COMPANY_SETTINGS";
  readonly recordId: string;
  readonly action: string;
  readonly before?: unknown;
  readonly after?: unknown;
  readonly reason?: string | null;
  readonly channel?: FinancialAuditChannel;
};

/** Decimals become strings and dates ISO, as JSON would write them. */
function json(value: unknown): Prisma.InputJsonValue | undefined {
  if (value === undefined || value === null) return undefined;
  return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
}

function channelOf(principal: DomainPrincipal): FinancialAuditChannel {
  return principal.kind === "user" ? "APP" : "SYSTEM";
}

export async function recordFinancialAudit(
  principal: DomainPrincipal,
  entry: FinancialAuditEntry,
  db: DomainDb,
): Promise<void> {
  await db.financialAuditEvent.create({
    data: {
      action: entry.action,
      actorId: attributionUserId(principal),
      after: json(entry.after),
      before: json(entry.before),
      channel: entry.channel ?? channelOf(principal),
      projectId: entry.projectId,
      reason: entry.reason?.trim() || null,
      recordId: entry.recordId,
      recordType: entry.recordType,
    },
  });
}
