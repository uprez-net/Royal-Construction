import { FinancialPeriod, type ProjectStage } from "@prisma/client";

import type { DomainDb } from "../db";
import { authorizeProjectFinancials } from "../access/projects";
import {
  DomainNotFoundError,
  DomainStaleVersionError,
  DomainValidationError,
} from "../errors";
import { attributionUserId, type DomainPrincipal } from "../principal";
import { recordFinancialAudit } from "./audit";
import { dayDate, decimal, requireCents, requireText } from "./shared";

// Client money received, and the project's financial settings.
//
// A receipt is typed in by hand while Xero does not hold it. Once a stage's
// Xero claim records a payment, the forecast reads Xero and shows the typed
// receipts beside it as superseded -- so recording one here and Xero
// importing it later cannot count the money twice (CF-09).
//
// Its day may be in the past or still to come. One still to come is a credit
// the office has been told to expect on that day: the forecast places it
// there, and it is not counted as money in the bank until the day arrives
// (cash-model.ts). The amount and the day are corrected in place, apart from
// the stage's expected date on the credit schedule, which never moves with
// them.

export async function recordClientReceipt(
  principal: DomainPrincipal,
  input: {
    readonly projectId: string;
    readonly stage: ProjectStage | null;
    /** Inc GST, as received. */
    readonly amountCents: number;
    readonly receivedDay: string;
    readonly reference: string | null;
  },
  db: DomainDb,
): Promise<{ readonly projectId: string; readonly receiptId: string }> {
  await authorizeProjectFinancials(principal, input.projectId, db);
  const amountCents = requireCents(input.amountCents, "amount");
  const receivedDate = dayDate(input.receivedDay, "receivedDate");
  if (!input.stage) {
    throw new DomainValidationError(
      "Choose the claim stage the money was paid against.",
      "stage",
    );
  }
  const reference = input.reference?.trim() || null;
  const alreadyRecorded = duplicateReceiptError(reference);
  // The same money typed twice -- a double click, or two tabs -- is one
  // receipt. Two transfers of the same amount on the same day are told apart
  // by their reference. The partial unique index on the same fields
  // (ClientReceipt_one_live_receipt) holds when two saves race this check.
  const twin = await db.clientReceipt.findFirst({
    select: { id: true },
    where: {
      amount: decimal(amountCents),
      projectId: input.projectId,
      projectStage: input.stage,
      receivedDate,
      reference,
      voidedAt: null,
    },
  });
  if (twin) throw alreadyRecorded;
  let receipt;
  try {
    receipt = await db.clientReceipt.create({
      data: {
        amount: decimal(amountCents),
        projectId: input.projectId,
        projectStage: input.stage,
        receivedDate,
        recordedById: attributionUserId(principal),
        reference,
      },
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw alreadyRecorded;
    throw error;
  }
  await recordFinancialAudit(
    principal,
    {
      action: "receipt.recorded",
      after: {
        amount: receipt.amount,
        receivedDate: input.receivedDay,
        reference,
        stage: input.stage,
      },
      projectId: input.projectId,
      recordId: receipt.id,
      recordType: "CLIENT_RECEIPT",
    },
    db,
  );
  return { projectId: input.projectId, receiptId: receipt.id };
}

function duplicateReceiptError(reference: string | null) {
  return new DomainValidationError(
    reference
      ? "That receipt is already recorded for this stage on that day, with that reference."
      : "That receipt is already recorded for this stage on that day. If it is a second transfer, give its reference.",
    "amount",
  );
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "P2002";
}

/**
 * Correct the amount, the day or the reference of a receipt typed in by
 * hand. Saving the same values again changes nothing and writes no history,
 * so a retried save is harmless.
 *
 * `expected` is the receipt as the caller read it. A correction saved since
 * -- from another tab -- refuses this one as stale rather than write over a
 * figure nobody re-read. The receipt has no version column; its own values
 * are the version.
 */
export async function updateClientReceipt(
  principal: DomainPrincipal,
  input: {
    readonly projectId: string;
    readonly receiptId: string;
    /** Inc GST, as credited. */
    readonly amountCents: number;
    readonly receivedDay: string;
    readonly reference: string | null;
    readonly expected: {
      readonly amountCents: number;
      readonly receivedDay: string;
      readonly reference: string | null;
    };
  },
  db: DomainDb,
): Promise<{ readonly projectId: string; readonly changed: boolean }> {
  await authorizeProjectFinancials(principal, input.projectId, db);
  const amountCents = requireCents(input.amountCents, "amount");
  const receivedDate = dayDate(input.receivedDay, "receivedDate");
  const reference = input.reference?.trim() || null;
  const expectedAmount = decimal(
    requireCents(input.expected.amountCents, "amount"),
  );
  const expectedDate = dayDate(input.expected.receivedDay, "receivedDate");
  const expectedReference = input.expected.reference?.trim() || null;
  const receipt = await db.clientReceipt.findUnique({
    where: { id: input.receiptId },
  });
  if (!receipt || receipt.projectId !== input.projectId) {
    throw new DomainNotFoundError("That receipt is not on this project.");
  }
  if (receipt.voidedAt) {
    throw new DomainValidationError(
      "That receipt was removed. Record the credit again instead.",
      "receiptId",
    );
  }
  const amount = decimal(amountCents);
  if (
    receipt.amount.equals(amount)
    && receipt.receivedDate.getTime() === receivedDate.getTime()
    && (receipt.reference ?? null) === reference
  ) {
    return { changed: false, projectId: input.projectId };
  }
  const stale = new DomainStaleVersionError(
    "This credit was changed since you opened it. Close the dialog to see it as it is now, then correct it again.",
  );
  if (
    !receipt.amount.equals(expectedAmount)
    || receipt.receivedDate.getTime() !== expectedDate.getTime()
    || (receipt.reference ?? null) !== expectedReference
  ) {
    throw stale;
  }
  const alreadyRecorded = duplicateReceiptError(reference);
  const twin = await db.clientReceipt.findFirst({
    select: { id: true },
    where: {
      amount,
      id: { not: receipt.id },
      projectId: input.projectId,
      projectStage: receipt.projectStage,
      receivedDate,
      reference,
      voidedAt: null,
    },
  });
  if (twin) throw alreadyRecorded;
  let updated;
  try {
    updated = await db.clientReceipt.updateMany({
      data: { amount, receivedDate, reference },
      where: {
        amount: expectedAmount,
        id: receipt.id,
        receivedDate: expectedDate,
        reference: expectedReference,
        voidedAt: null,
      },
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw alreadyRecorded;
    throw error;
  }
  // Removed or corrected between the read and the write.
  if (updated.count !== 1) throw stale;
  await recordFinancialAudit(
    principal,
    {
      action: "receipt.corrected",
      after: {
        amount,
        receivedDate: input.receivedDay,
        reference,
        stage: receipt.projectStage,
      },
      before: {
        amount: receipt.amount,
        receivedDate: receipt.receivedDate,
        reference: receipt.reference,
        stage: receipt.projectStage,
      },
      projectId: input.projectId,
      recordId: receipt.id,
      recordType: "CLIENT_RECEIPT",
    },
    db,
  );
  return { changed: true, projectId: input.projectId };
}

export async function voidClientReceipt(
  principal: DomainPrincipal,
  input: {
    readonly projectId: string;
    readonly receiptId: string;
    readonly reason: string;
  },
  db: DomainDb,
): Promise<{ readonly projectId: string }> {
  await authorizeProjectFinancials(principal, input.projectId, db);
  const reason = requireText(
    input.reason,
    "Say why the receipt is being removed.",
    "reason",
  );
  const receipt = await db.clientReceipt.findUnique({
    where: { id: input.receiptId },
  });
  if (!receipt || receipt.projectId !== input.projectId) {
    throw new DomainNotFoundError("That receipt is not on this project.");
  }
  const updated = await db.clientReceipt.updateMany({
    data: { voidReason: reason, voidedAt: new Date() },
    where: { id: receipt.id, voidedAt: null },
  });
  if (updated.count === 1) {
    await recordFinancialAudit(
      principal,
      {
        action: "receipt.voided",
        before: { amount: receipt.amount, receivedDate: receipt.receivedDate },
        projectId: input.projectId,
        reason,
        recordId: receipt.id,
        recordType: "CLIENT_RECEIPT",
      },
      db,
    );
  }
  return { projectId: input.projectId };
}

export const HORIZON_WEEKS = { max: 104, min: 4 } as const;

export async function updateFinancialSettings(
  principal: DomainPrincipal,
  input: {
    readonly projectId: string;
    readonly version: number;
    readonly opening: {
      readonly cents: number;
      readonly day: string;
      readonly source: string;
    } | null;
    readonly horizonWeeks: number;
    readonly period: FinancialPeriod;
  },
  db: DomainDb,
): Promise<{ readonly projectId: string }> {
  await authorizeProjectFinancials(principal, input.projectId, db);
  if (
    !Number.isInteger(input.horizonWeeks)
    || input.horizonWeeks < HORIZON_WEEKS.min
    || input.horizonWeeks > HORIZON_WEEKS.max
  ) {
    throw new DomainValidationError(
      `The forecast looks ${HORIZON_WEEKS.min} to ${HORIZON_WEEKS.max} weeks ahead.`,
      "horizonWeeks",
    );
  }
  const opening = input.opening
    ? {
        openingBalance: decimal(
          requireCents(input.opening.cents, "openingBalance", {
            allowNegative: true,
            allowZero: true,
          }),
        ),
        openingBalanceDate: dayDate(input.opening.day, "openingBalanceDate"),
        openingBalanceSource: requireText(
          input.opening.source,
          "Say where the opening balance comes from (a bank statement, say).",
          "openingBalanceSource",
        ),
      }
    : {
        openingBalance: null,
        openingBalanceDate: null,
        openingBalanceSource: null,
      };
  const before = await db.projectFinancialSettings.findUnique({
    where: { projectId: input.projectId },
  });
  const data = {
    ...opening,
    horizonWeeks: input.horizonWeeks,
    period: input.period,
    updatedById: attributionUserId(principal),
  };
  if (!before) {
    if (input.version !== 0) throw new DomainStaleVersionError();
    await db.projectFinancialSettings.create({
      data: { ...data, projectId: input.projectId, version: 1 },
    });
  } else {
    const updated = await db.projectFinancialSettings.updateMany({
      data: { ...data, version: { increment: 1 } },
      where: { projectId: input.projectId, version: input.version },
    });
    if (updated.count !== 1) throw new DomainStaleVersionError();
  }
  await recordFinancialAudit(
    principal,
    {
      action: "settings.updated",
      after: data,
      before: before
        ? {
            horizonWeeks: before.horizonWeeks,
            openingBalance: before.openingBalance,
            openingBalanceDate: before.openingBalanceDate,
            openingBalanceSource: before.openingBalanceSource,
            period: before.period,
          }
        : null,
      projectId: input.projectId,
      recordId: input.projectId,
      recordType: "SETTINGS",
    },
    db,
  );
  return { projectId: input.projectId };
}
