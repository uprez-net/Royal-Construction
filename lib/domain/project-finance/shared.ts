import {
  CommitmentKind,
  CommitmentSource,
  Prisma,
  SupplyMode,
} from "@prisma/client";

import type { DomainDb } from "../db";
import {
  DomainNotFoundError,
  DomainStaleVersionError,
  DomainValidationError,
} from "../errors";
import { attributionUserId, type DomainPrincipal } from "../principal";
import { bookingTrade } from "../tradies/request-rules";
import {
  HBCF_COMMITMENT_KEY,
  isDerivedCommitmentKey,
  parseTradeCommitmentKey,
  tradeKeyOf,
} from "./keys";

// What the financial commands share: money and day conversion, the stale-write
// guard, and resolving a commitment through the project it must belong to.

/** Whole cents to the Decimal(12,2) a column holds. */
export function decimal(cents: number): Prisma.Decimal {
  return new Prisma.Decimal(Math.round(cents)).div(100);
}

/** "YYYY-MM-DD" as the calendar day it names, stored at UTC midnight. */
export function dayDate(day: string, field: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) {
    throw new DomainValidationError("Enter a date.", field);
  }
  const date = new Date(`${day}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== day) {
    throw new DomainValidationError("That is not a real date.", field);
  }
  return date;
}

export function requireText(
  value: string | null | undefined,
  message: string,
  field: string,
): string {
  const text = value?.trim();
  if (!text) throw new DomainValidationError(message, field);
  return text;
}

export function requireCents(
  value: number,
  field: string,
  options: { allowZero?: boolean; allowNegative?: boolean } = {},
): number {
  if (!Number.isFinite(value) || !Number.isInteger(value)) {
    throw new DomainValidationError("Enter an amount.", field);
  }
  if (!options.allowNegative && value < 0) {
    throw new DomainValidationError("The amount cannot be negative.", field);
  }
  if (!options.allowZero && value === 0) {
    throw new DomainValidationError("The amount cannot be $0.", field);
  }
  if (Math.abs(value) >= 1e12) {
    throw new DomainValidationError("That amount is too large.", field);
  }
  return value;
}

/** Tax on an amount may be zero, never more than a third of it. */
export function requireTax(
  taxCents: number,
  amountCents: number,
  field: string,
) {
  requireCents(taxCents, field, {
    allowNegative: amountCents < 0,
    allowZero: true,
  });
  if (Math.abs(taxCents) > Math.abs(amountCents) / 3 + 100) {
    throw new DomainValidationError(
      "The tax is more than the amount could carry. Check the amount is ex GST.",
      field,
    );
  }
  return taxCents;
}

/**
 * Bump a row's version, refusing when it moved since the caller read it. The
 * update and the check are one statement, so two tabs cannot both pass.
 */
export async function claimVersion(
  update: (args: {
    where: { id: string; version: number };
    data: { version: { increment: number } };
  }) => Promise<{ count: number }>,
  id: string,
  expected: number,
): Promise<void> {
  const result = await update({
    data: { version: { increment: 1 } },
    where: { id, version: expected },
  });
  if (result.count !== 1) throw new DomainStaleVersionError();
}

export type CommitmentRow = Prisma.ProjectCommitmentGetPayload<object>;

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "P2002";
}

/**
 * The stored row behind a commitment key, on this project.
 *
 * A stored row is named by its id. A derived commitment -- a tradie's package,
 * the HBCF cost -- is named by its key and has a row only once something has
 * been stored against it; `create` makes that row, after checking the package
 * really exists on this project. The key is unique per project, so the
 * Milestones and Tradies tabs, and a double click, all reach one row.
 */
export async function commitmentRow(
  principal: DomainPrincipal,
  input: { readonly projectId: string; readonly key: string },
  db: DomainDb,
  options: { readonly create: boolean },
): Promise<CommitmentRow> {
  if (!isDerivedCommitmentKey(input.key)) {
    const row = await db.projectCommitment.findUnique({
      where: { id: input.key },
    });
    if (!row || row.projectId !== input.projectId) {
      throw new DomainNotFoundError("That commitment is not on this project.");
    }
    return row;
  }

  const existing = await db.projectCommitment.findUnique({
    where: {
      projectId_sourceKey: { projectId: input.projectId, sourceKey: input.key },
    },
  });
  if (existing) return existing;
  if (!options.create) {
    throw new DomainNotFoundError("That commitment is not on this project.");
  }

  let data: Prisma.ProjectCommitmentUncheckedCreateInput;
  if (input.key === HBCF_COMMITMENT_KEY) {
    data = {
      createdById: attributionUserId(principal),
      description: "HBCF insurance premium",
      kind: CommitmentKind.PROJECT_COST,
      projectId: input.projectId,
      source: CommitmentSource.HBCF,
      sourceKey: input.key,
      supplierName: "icare HBCF",
      supplyMode: SupplyMode.PROJECT_COST,
    };
  } else {
    const parsed = parseTradeCommitmentKey(input.key);
    if (!parsed) {
      throw new DomainNotFoundError("That commitment is not on this project.");
    }
    const bookings = await db.tradieSchedule.findMany({
      select: { trade: true, tradie: { select: { trade: true } } },
      where: { projectId: input.projectId, tradieId: parsed.tradieId },
    });
    const booking = bookings.find(
      (b) => tradeKeyOf(bookingTrade(b)) === parsed.tradeKey,
    );
    if (!booking) {
      throw new DomainNotFoundError(
        "That tradie has no booking in this trade on this project.",
      );
    }
    const trade = bookingTrade(booking);
    data = {
      createdById: attributionUserId(principal),
      description: `${trade} package`,
      kind: CommitmentKind.TRADE,
      projectId: input.projectId,
      source: CommitmentSource.BOOKINGS,
      sourceKey: input.key,
      trade,
      tradieId: parsed.tradieId,
    };
  }
  try {
    return await db.projectCommitment.create({ data });
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    const raced = await db.projectCommitment.findUnique({
      where: {
        projectId_sourceKey: {
          projectId: input.projectId,
          sourceKey: input.key,
        },
      },
    });
    if (!raced) throw error;
    return raced;
  }
}

/**
 * Check the version a caller read against the row. A derived commitment the
 * caller saw with no row (`null`) is current only if this call just made it.
 */
export function assertCommitmentVersion(
  row: CommitmentRow,
  expected: number | null,
): void {
  const seen = expected ?? 0;
  if (row.version !== seen) {
    throw new DomainStaleVersionError(undefined, seen, row.version);
  }
}

/** The row's fields an audit entry records. */
export function commitmentSnapshot(row: CommitmentRow) {
  return {
    baseAmount: row.baseAmount,
    baseReason: row.baseReason,
    baseTax: row.baseTax,
    description: row.description,
    earnedOverride: row.earnedOverride,
    earnedOverrideReason: row.earnedOverrideReason,
    supplierEmail: row.supplierEmail,
    supplierName: row.supplierName,
    supplyMode: row.supplyMode,
    terms: row.terms,
  };
}
