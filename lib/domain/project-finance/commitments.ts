import {
  CommitmentBillStatus,
  CommitmentChangeCategory,
  CommitmentChangeStatus,
  CommitmentKind,
  CommitmentSource,
  InvoiceStatus,
  PlannedPaymentStatus,
  SupplyMode,
  TradieInvoiceSource,
} from "@prisma/client";

import type { DomainDb } from "../db";
import { authorizeProjectFinancials } from "../access/projects";
import {
  DomainNotFoundError,
  DomainStaleVersionError,
  DomainTransitionError,
  DomainValidationError,
} from "../errors";
import { attributionUserId, type DomainPrincipal } from "../principal";
import { isCommittedBooking, toCents } from "../tradies/billing-rules";
import {
  activityAcceptsTrade,
  bookingTrade,
  sameTrade,
  tradeList,
  tradieTradeLabel,
} from "../tradies/request-rules";
import {
  assertTradieInvoiceDocument,
  type TradieInvoiceDocument,
} from "../tradies/invoice-document";
import { recordFinancialAudit } from "./audit";
import { DEFAULT_TIME_ZONE, dayKey } from "./calendar";
import { approvedExCents, proportion } from "./commitment-rules";
import {
  assertCommitmentVersion,
  commitmentRow,
  commitmentSnapshot,
  dayDate,
  decimal,
  requireCents,
  requireTax,
  requireText,
} from "./shared";

// Commitments: the trade packages, supplier orders and project costs a job's
// money goes out through (COM-01..COM-09). Every command resolves its record
// through the project named in the route and refuses one from another project
// (SEC-02), checks the version the caller read (DATA-04), and writes its audit
// row in the same transaction (SEC-03).
//
// A booked trade package's base is its bookings' quotes and is never typed
// here: changing what a tradie is paid is a change with a reason and an
// approval, not an edit to a number. A tradie the office engaged without a
// booking in the app is entered by hand (`createTradieCommitment`) and priced
// by the quote typed with it, like a supplier order.
//
// Every commitment can carry an estimate: what the offer's cost schedule
// expected it to cost. Typed, it is stored; untyped, the overview reads it
// from the budgets the cost schedule gave the activities it is on. It is a
// reference figure only and never moves the agreed amount, a bill or a date.

export type CommitmentRef = {
  readonly projectId: string;
  /** A stored row's id, or a derived commitment's key. */
  readonly key: string;
  /** The version read, or null for a derived commitment with no row yet. */
  readonly version: number | null;
};

export type CommitmentOutcome = {
  readonly projectId: string;
  readonly commitmentKey: string;
};

const keyOf = (row: { id: string; sourceKey: string | null }) =>
  row.sourceKey ?? row.id;

// ---------------------------------------------------------------------------
// A manual commitment
// ---------------------------------------------------------------------------

export type CreateCommitmentInput = {
  readonly projectId: string;
  readonly kind: "SUPPLIER" | "PROJECT_COST";
  readonly description: string;
  readonly supplierName: string;
  readonly supplierEmail?: string | null;
  readonly supplyMode: SupplyMode;
  readonly baseCents: number;
  /** The tax the order or quote states; null when it states none. */
  readonly baseTaxCents: number | null;
  readonly terms?: string | null;
  /** When the whole amount is expected to be paid, if known. */
  readonly expectedPaymentDay?: string | null;
  /** Ex GST: the cost schedule's estimate, if one is typed. */
  readonly estimatedCents?: number | null;
};

function estimateAmount(cents: number | null | undefined) {
  if (cents === null || cents === undefined) return null;
  return decimal(requireCents(cents, "estimatedAmount", { allowZero: true }));
}

/**
 * Enter a supplier order or a project cost by hand, until the in-app supplier
 * order exists. A planned payment for the whole amount is added with it when
 * a date is given, so it is on the calendar from the start.
 */
export async function createCommitment(
  principal: DomainPrincipal,
  input: CreateCommitmentInput,
  db: DomainDb,
): Promise<CommitmentOutcome> {
  await authorizeProjectFinancials(principal, input.projectId, db);
  if (input.kind !== "SUPPLIER" && input.kind !== "PROJECT_COST") {
    throw new DomainValidationError(
      "Only supplier orders and project costs are entered by hand. A tradie's package comes from their quote.",
      "kind",
    );
  }
  const description = requireText(
    input.description,
    "Say what the commitment is for.",
    "description",
  );
  const supplierName = requireText(
    input.supplierName,
    "Name who is paid.",
    "supplierName",
  );
  const baseCents = requireCents(input.baseCents, "baseAmount");
  const baseTaxCents =
    input.baseTaxCents === null
      ? null
      : requireTax(input.baseTaxCents, baseCents, "baseTax");
  const expected = input.expectedPaymentDay
    ? dayDate(input.expectedPaymentDay, "expectedPaymentDay")
    : null;
  const estimatedAmount = estimateAmount(input.estimatedCents);

  const created = await db.projectCommitment.create({
    data: {
      baseAmount: decimal(baseCents),
      baseTax: baseTaxCents === null ? null : decimal(baseTaxCents),
      createdById: attributionUserId(principal),
      description,
      estimatedAmount,
      kind: input.kind,
      projectId: input.projectId,
      source: CommitmentSource.MANUAL,
      supplierEmail: input.supplierEmail?.trim() || null,
      supplierName,
      supplyMode: input.supplyMode,
      terms: input.terms?.trim() || null,
    },
  });
  if (expected) {
    await db.plannedPayment.create({
      data: {
        amount: decimal(baseCents),
        commitmentId: created.id,
        createdById: attributionUserId(principal),
        description: "Full amount",
        expectedDate: expected,
        projectId: input.projectId,
      },
    });
  }
  await recordFinancialAudit(
    principal,
    {
      action: "commitment.created",
      after: {
        ...commitmentSnapshot(created),
        expectedPaymentDay: input.expectedPaymentDay ?? null,
      },
      projectId: input.projectId,
      recordId: created.id,
      recordType: "COMMITMENT",
    },
    db,
  );
  return { commitmentKey: created.id, projectId: input.projectId };
}

export type UpdateCommitmentInput = CommitmentRef & {
  readonly description?: string;
  readonly supplierName?: string | null;
  readonly supplierEmail?: string | null;
  readonly supplyMode?: SupplyMode | null;
  readonly terms?: string | null;
  /**
   * Ex GST: the cost schedule's estimate typed in. Null goes back to reading
   * it from the activities' budgets; undefined leaves it as it is.
   */
  readonly estimatedCents?: number | null;
  /** A new base: a manual amount, the HBCF premium, or a hand-entered tradie's quote. Never a booked trade's. */
  readonly base?: {
    readonly cents: number;
    readonly taxCents: number | null;
    readonly reason: string | null;
  };
};

export async function updateCommitment(
  principal: DomainPrincipal,
  input: UpdateCommitmentInput,
  db: DomainDb,
): Promise<CommitmentOutcome> {
  await authorizeProjectFinancials(principal, input.projectId, db);
  const row = await commitmentRow(principal, input, db, { create: true });
  assertCommitmentVersion(row, input.version);

  const data: Record<string, unknown> = {};
  if (input.description !== undefined) {
    data.description = requireText(
      input.description,
      "Say what the commitment is for.",
      "description",
    );
  }
  if (input.supplierName !== undefined) {
    data.supplierName = input.supplierName?.trim() || null;
  }
  if (input.supplierEmail !== undefined) {
    data.supplierEmail = input.supplierEmail?.trim() || null;
  }
  if (input.supplyMode !== undefined) {
    if (
      row.kind === CommitmentKind.TRADE
      && input.supplyMode === SupplyMode.PROJECT_COST
    ) {
      throw new DomainValidationError(
        "A trade package is labour only, supply and install, or supply only.",
        "supplyMode",
      );
    }
    data.supplyMode = input.supplyMode;
  }
  if (input.terms !== undefined) data.terms = input.terms?.trim() || null;
  if (input.estimatedCents !== undefined) {
    data.estimatedAmount = estimateAmount(input.estimatedCents);
  }
  if (input.base) {
    if (row.source === CommitmentSource.BOOKINGS) {
      throw new DomainValidationError(
        "A tradie's package is priced by their quote. Record the difference as a change instead.",
        "baseAmount",
      );
    }
    const cents = requireCents(input.base.cents, "baseAmount");
    const taxCents =
      input.base.taxCents === null
        ? null
        : requireTax(input.base.taxCents, cents, "baseTax");
    const replacing = row.baseAmount !== null;
    const reason = input.base.reason?.trim() || null;
    // Correcting a figure that is already in the numbers needs a why, so the
    // prior value and the reason stay together in the audit history.
    if (replacing && toCents(row.baseAmount!) !== cents && !reason) {
      throw new DomainValidationError(
        "Say why the amount is being corrected.",
        "baseReason",
      );
    }
    data.baseAmount = decimal(cents);
    data.baseTax = taxCents === null ? null : decimal(taxCents);
    data.baseReason = reason;
  }

  const updated = await db.projectCommitment.updateMany({
    data: { ...data, version: { increment: 1 } },
    where: { id: row.id, version: row.version },
  });
  if (updated.count !== 1) throw new DomainStaleVersionError();
  const after = await db.projectCommitment.findUniqueOrThrow({
    where: { id: row.id },
  });
  await recordFinancialAudit(
    principal,
    {
      action: input.base ? "commitment.amount-corrected" : "commitment.updated",
      after: commitmentSnapshot(after),
      before: commitmentSnapshot(row),
      projectId: input.projectId,
      reason: input.base?.reason ?? null,
      recordId: row.id,
      recordType: "COMMITMENT",
    },
    db,
  );
  return { commitmentKey: keyOf(row), projectId: input.projectId };
}

// ---------------------------------------------------------------------------
// A tradie entered by hand
// ---------------------------------------------------------------------------

export type CreateTradieCommitmentInput = {
  readonly projectId: string;
  /** The activity the tradie is engaged for. */
  readonly milestoneId: string;
  readonly trade: string;
  readonly tradieId: string;
  /** Ex GST: the cost schedule's estimate, if one is given. */
  readonly estimatedCents: number | null;
  /** Ex GST: what the tradie quoted. */
  readonly quotedCents: number;
  /** The GST the quote states; null when it states none. */
  readonly quotedTaxCents: number | null;
  /** Inc GST: everything paid to the tradie for this so far. */
  readonly paidCents: number;
  /** The day of the last payment; required once anything is paid. */
  readonly lastPaidDay: string | null;
};

/** What the office calls the bill that carries payments entered with a tradie. */
export const PAID_TO_DATE_BILL = "Paid to date";

/**
 * Add a tradie the office has engaged on an activity, with their quote and
 * what has been paid to them so far, as a trade commitment. For a tradie the
 * office deals with outside the app's bookings: one who is booked here
 * already has their package from the booking, and is refused, so the same
 * work is never counted twice.
 *
 * What was paid so far is recorded as one bill, paid in full on the last
 * payment day, through the same bill and payment rules every other bill
 * follows -- so the paid figure, the cash flow and the payment history all
 * read it from one place, and it is corrected the way any payment is.
 */
export async function createTradieCommitment(
  principal: DomainPrincipal,
  input: CreateTradieCommitmentInput,
  db: DomainDb,
): Promise<CommitmentOutcome> {
  await authorizeProjectFinancials(principal, input.projectId, db);
  const quotedCents = requireCents(input.quotedCents, "quotedAmount");
  const quotedTaxCents =
    input.quotedTaxCents === null
      ? null
      : requireTax(input.quotedTaxCents, quotedCents, "quotedTax");
  const estimatedAmount = estimateAmount(input.estimatedCents);
  const paidCents = requireCents(input.paidCents, "amountPaid", {
    allowZero: true,
  });
  const lastPaidDay = input.lastPaidDay?.trim() || null;
  if (paidCents > 0 && !lastPaidDay) {
    throw new DomainValidationError(
      "Enter the day of the last payment.",
      "lastPaidDate",
    );
  }
  if (paidCents === 0 && lastPaidDay) {
    throw new DomainValidationError(
      "Enter the amount paid, or clear the last payment date.",
      "amountPaid",
    );
  }
  if (lastPaidDay) {
    dayDate(lastPaidDay, "lastPaidDate");
    // Paid to date is money that has left the bank: its last payment is
    // today at the latest, on the project's calendar.
    const settings = await db.projectFinancialSettings.findUnique({
      select: { timeZone: true },
      where: { projectId: input.projectId },
    });
    const today = dayKey(new Date(), settings?.timeZone ?? DEFAULT_TIME_ZONE)!;
    if (lastPaidDay > today) {
      throw new DomainValidationError(
        "The last payment date cannot be after today.",
        "lastPaidDate",
      );
    }
  }

  // One add at a time on a project: a double-clicked Add waits here for the
  // first to commit, then finds it as a duplicate below.
  await db.$executeRaw`SELECT 1 FROM "Project" WHERE "id" = ${input.projectId} FOR UPDATE`;

  const activity = await db.milestone.findFirst({
    select: {
      id: true,
      name: true,
      requiredTradeTypes: { select: { label: true } },
    },
    where: { id: input.milestoneId, projectId: input.projectId },
  });
  if (!activity) {
    throw new DomainNotFoundError("That activity is not on this project.");
  }
  const tradie = await db.tradie.findUnique({
    select: {
      archivedAt: true,
      id: true,
      name: true,
      trade: true,
      trades: true,
    },
    where: { id: input.tradieId },
  });
  if (!tradie) throw new DomainNotFoundError("That tradie is not listed.");
  if (tradie.archivedAt) {
    throw new DomainValidationError(
      `${tradie.name} was removed from the tradie list.`,
      "tradieId",
    );
  }
  const trade = tradieTradeLabel(tradie, input.trade);
  if (!trade) {
    throw new DomainValidationError(
      `${tradie.name} is not listed under ${input.trade.trim()}.`,
      "tradieId",
    );
  }
  if (!activityAcceptsTrade(activity.requiredTradeTypes, trade)) {
    throw new DomainValidationError(
      `${activity.name} needs ${tradeList(activity.requiredTradeTypes)}, not ${trade}.`,
      "trade",
    );
  }

  const bookings = await db.tradieSchedule.findMany({
    select: { status: true, trade: true, tradie: { select: { trade: true } } },
    where: { projectId: input.projectId, tradieId: tradie.id },
  });
  if (
    bookings.some(
      (b) => isCommittedBooking(b.status) && sameTrade(bookingTrade(b), trade),
    )
  ) {
    throw new DomainValidationError(
      `${tradie.name} is already booked for ${trade} on this project, so their package is in the commitments from the booking. Add a change to it instead.`,
      "tradieId",
    );
  }
  const twin = await db.projectCommitment.findFirst({
    select: { id: true },
    where: {
      cancelledAt: null,
      kind: CommitmentKind.TRADE,
      milestoneId: activity.id,
      projectId: input.projectId,
      source: CommitmentSource.MANUAL,
      trade: { equals: trade, mode: "insensitive" },
      tradieId: tradie.id,
    },
  });
  if (twin) {
    throw new DomainValidationError(
      `${tradie.name} is already a commitment for ${trade} on ${activity.name}.`,
      "tradieId",
    );
  }

  const created = await db.projectCommitment.create({
    data: {
      baseAmount: decimal(quotedCents),
      baseTax: quotedTaxCents === null ? null : decimal(quotedTaxCents),
      createdById: attributionUserId(principal),
      description: `${trade} · ${activity.name}`,
      estimatedAmount,
      kind: CommitmentKind.TRADE,
      milestoneId: activity.id,
      projectId: input.projectId,
      source: CommitmentSource.MANUAL,
      trade,
      tradieId: tradie.id,
    },
  });
  await recordFinancialAudit(
    principal,
    {
      action: "commitment.created",
      after: {
        ...commitmentSnapshot(created),
        amountPaid: decimal(paidCents),
        lastPaidDay,
        tradieId: tradie.id,
        trade,
      },
      projectId: input.projectId,
      recordId: created.id,
      recordType: "COMMITMENT",
    },
    db,
  );

  if (paidCents > 0 && lastPaidDay) {
    // Split as the quote does: a quote stating GST was paid with GST in the
    // same proportion; one stating none was paid as it stands. A payment of
    // a few cents keeps at least one cent ex GST, so the bill has a subtotal.
    const paidTaxCents =
      quotedTaxCents !== null && quotedCents + quotedTaxCents > 0
        ? Math.min(
            paidCents - 1,
            proportion(quotedTaxCents, paidCents, quotedCents + quotedTaxCents),
          )
        : 0;
    const { billId } = await recordCommitmentBill(
      principal,
      {
        confirmOverrun: true,
        dueDay: null,
        invoiceNumber: PAID_TO_DATE_BILL,
        issuedDay: lastPaidDay,
        key: created.id,
        notes: `Payments to ${tradie.name} up to ${lastPaidDay}, entered with the commitment.`,
        projectId: input.projectId,
        subTotalCents: paidCents - paidTaxCents,
        taxCents: paidTaxCents,
      },
      db,
    );
    await recordBillPayment(
      principal,
      {
        amountPaidCents: paidCents,
        bill: { id: billId, type: "COMMITMENT_BILL" },
        expectedPaidCents: 0,
        paidDay: lastPaidDay,
        projectId: input.projectId,
      },
      db,
    );
  }
  return { commitmentKey: created.id, projectId: input.projectId };
}

/** Withdraw a commitment typed in by mistake. Not one with a bill on it. */
export async function cancelCommitment(
  principal: DomainPrincipal,
  input: CommitmentRef & { readonly reason: string },
  db: DomainDb,
): Promise<CommitmentOutcome> {
  await authorizeProjectFinancials(principal, input.projectId, db);
  const reason = requireText(
    input.reason,
    "Say why it is being withdrawn.",
    "reason",
  );
  const row = await commitmentRow(principal, input, db, { create: false });
  if (row.source !== CommitmentSource.MANUAL) {
    throw new DomainTransitionError(
      "Only a commitment entered by hand can be withdrawn. A tradie's package follows their bookings.",
    );
  }
  assertCommitmentVersion(row, input.version);
  const bills = await db.commitmentBill.count({
    where: { commitmentId: row.id, status: CommitmentBillStatus.APPROVED },
  });
  if (bills > 0) {
    throw new DomainTransitionError(
      "This commitment has bills against it. Void them first.",
    );
  }
  const updated = await db.projectCommitment.updateMany({
    data: { cancelledAt: new Date(), version: { increment: 1 } },
    where: { cancelledAt: null, id: row.id, version: row.version },
  });
  if (updated.count !== 1) throw new DomainStaleVersionError();
  await recordFinancialAudit(
    principal,
    {
      action: "commitment.withdrawn",
      before: commitmentSnapshot(row),
      projectId: input.projectId,
      reason,
      recordId: row.id,
      recordType: "COMMITMENT",
    },
    db,
  );
  return { commitmentKey: keyOf(row), projectId: input.projectId };
}

// ---------------------------------------------------------------------------
// Changes
// ---------------------------------------------------------------------------

export type AddCommitmentChangeInput = CommitmentRef & {
  readonly category: CommitmentChangeCategory;
  /** Ex GST; negative for a reduction. */
  readonly amountCents: number;
  readonly taxCents: number;
  readonly reason: string;
  readonly evidence?: { readonly url: string; readonly name: string } | null;
  /** Approve it as it is recorded: the approver is the one recording it. */
  readonly approve: boolean;
  /** The emailed bill an extra came from. */
  readonly inboxId?: string | null;
};

export async function addCommitmentChange(
  principal: DomainPrincipal,
  input: AddCommitmentChangeInput,
  db: DomainDb,
): Promise<CommitmentOutcome & { readonly changeId: string }> {
  await authorizeProjectFinancials(principal, input.projectId, db);
  const amountCents = requireCents(input.amountCents, "amount", {
    allowNegative: true,
  });
  const taxCents = requireTax(input.taxCents, amountCents, "tax");
  const reason = requireText(
    input.reason,
    "Say what the change is for.",
    "reason",
  );
  const row = await commitmentRow(principal, input, db, { create: true });
  assertCommitmentVersion(row, input.version);
  const actor = attributionUserId(principal);

  const change = await db.commitmentChange.create({
    data: {
      amount: decimal(amountCents),
      category: input.category,
      commitmentId: row.id,
      decidedAt: input.approve ? new Date() : null,
      decidedById: input.approve ? actor : null,
      evidenceName: input.evidence?.name ?? null,
      evidenceUrl: input.evidence?.url ?? null,
      inboxId: input.inboxId ?? null,
      projectId: input.projectId,
      reason,
      requestedById: actor,
      status: input.approve
        ? CommitmentChangeStatus.APPROVED
        : CommitmentChangeStatus.PENDING,
      tax: decimal(taxCents),
    },
  });
  // The commitment moves too, so a tab holding the old version cannot save
  // over a value it never saw.
  const bumped = await db.projectCommitment.updateMany({
    data: { version: { increment: 1 } },
    where: { id: row.id, version: row.version },
  });
  if (bumped.count !== 1) throw new DomainStaleVersionError();
  await recordFinancialAudit(
    principal,
    {
      action: input.approve ? "change.approved" : "change.requested",
      after: {
        amount: change.amount,
        category: change.category,
        evidenceUrl: change.evidenceUrl,
        status: change.status,
        tax: change.tax,
      },
      projectId: input.projectId,
      reason,
      recordId: change.id,
      recordType: "COMMITMENT_CHANGE",
    },
    db,
  );
  return {
    changeId: change.id,
    commitmentKey: keyOf(row),
    projectId: input.projectId,
  };
}

export async function decideCommitmentChange(
  principal: DomainPrincipal,
  input: {
    readonly projectId: string;
    readonly changeId: string;
    readonly version: number;
    readonly decision: "APPROVE" | "REJECT";
    readonly reason?: string | null;
  },
  db: DomainDb,
): Promise<CommitmentOutcome> {
  await authorizeProjectFinancials(principal, input.projectId, db);
  const change = await db.commitmentChange.findUnique({
    include: { commitment: { select: { id: true, sourceKey: true } } },
    where: { id: input.changeId },
  });
  if (!change || change.projectId !== input.projectId) {
    throw new DomainNotFoundError("That change is not on this project.");
  }
  if (change.status !== CommitmentChangeStatus.PENDING) {
    throw new DomainTransitionError(
      `This change was already ${change.status.toLowerCase()}.`,
      change.status,
    );
  }
  const status =
    input.decision === "APPROVE"
      ? CommitmentChangeStatus.APPROVED
      : CommitmentChangeStatus.REJECTED;
  if (status === CommitmentChangeStatus.REJECTED && !input.reason?.trim()) {
    throw new DomainValidationError("Say why it is rejected.", "reason");
  }
  const updated = await db.commitmentChange.updateMany({
    data: {
      decidedAt: new Date(),
      decidedById: attributionUserId(principal),
      status,
      version: { increment: 1 },
    },
    where: {
      id: change.id,
      status: CommitmentChangeStatus.PENDING,
      version: input.version,
    },
  });
  if (updated.count !== 1) throw new DomainStaleVersionError();
  await db.projectCommitment.update({
    data: { version: { increment: 1 } },
    where: { id: change.commitment.id },
  });
  await recordFinancialAudit(
    principal,
    {
      action: status === "APPROVED" ? "change.approved" : "change.rejected",
      after: { status },
      before: { amount: change.amount, status: change.status },
      projectId: input.projectId,
      reason: input.reason ?? null,
      recordId: change.id,
      recordType: "COMMITMENT_CHANGE",
    },
    db,
  );
  return {
    commitmentKey: keyOf(change.commitment),
    projectId: input.projectId,
  };
}

// ---------------------------------------------------------------------------
// Planned payments
// ---------------------------------------------------------------------------

export async function addPlannedPayment(
  principal: DomainPrincipal,
  input: CommitmentRef & {
    readonly amountCents: number;
    readonly expectedDay: string;
    readonly description: string;
  },
  db: DomainDb,
): Promise<CommitmentOutcome> {
  await authorizeProjectFinancials(principal, input.projectId, db);
  const amountCents = requireCents(input.amountCents, "amount");
  const expectedDate = dayDate(input.expectedDay, "expectedDate");
  const description = requireText(
    input.description,
    "Say what the payment is for.",
    "description",
  );
  const row = await commitmentRow(principal, input, db, { create: true });
  assertCommitmentVersion(row, input.version);
  const plan = await db.plannedPayment.create({
    data: {
      amount: decimal(amountCents),
      commitmentId: row.id,
      createdById: attributionUserId(principal),
      description,
      expectedDate,
      projectId: input.projectId,
    },
  });
  const bumped = await db.projectCommitment.updateMany({
    data: { version: { increment: 1 } },
    where: { id: row.id, version: row.version },
  });
  if (bumped.count !== 1) throw new DomainStaleVersionError();
  await recordFinancialAudit(
    principal,
    {
      action: "plan.added",
      after: {
        amount: plan.amount,
        description,
        expectedDate: input.expectedDay,
      },
      projectId: input.projectId,
      recordId: plan.id,
      recordType: "PLANNED_PAYMENT",
    },
    db,
  );
  return { commitmentKey: keyOf(row), projectId: input.projectId };
}

async function planOnProject(
  input: { readonly projectId: string; readonly planId: string },
  db: DomainDb,
) {
  const plan = await db.plannedPayment.findUnique({
    include: { commitment: { select: { id: true, sourceKey: true } } },
    where: { id: input.planId },
  });
  if (!plan || plan.projectId !== input.projectId) {
    throw new DomainNotFoundError(
      "That planned payment is not on this project.",
    );
  }
  if (plan.status !== PlannedPaymentStatus.PLANNED) {
    throw new DomainTransitionError("This planned payment was removed.");
  }
  return plan;
}

export async function updatePlannedPayment(
  principal: DomainPrincipal,
  input: {
    readonly projectId: string;
    readonly planId: string;
    readonly version: number;
    readonly amountCents: number;
    readonly expectedDay: string;
    readonly description: string;
  },
  db: DomainDb,
): Promise<CommitmentOutcome> {
  await authorizeProjectFinancials(principal, input.projectId, db);
  const amountCents = requireCents(input.amountCents, "amount");
  const expectedDate = dayDate(input.expectedDay, "expectedDate");
  const description = requireText(
    input.description,
    "Say what the payment is for.",
    "description",
  );
  const plan = await planOnProject(input, db);
  const updated = await db.plannedPayment.updateMany({
    data: {
      amount: decimal(amountCents),
      description,
      expectedDate,
      version: { increment: 1 },
    },
    where: {
      id: plan.id,
      status: PlannedPaymentStatus.PLANNED,
      version: input.version,
    },
  });
  if (updated.count !== 1) throw new DomainStaleVersionError();
  await recordFinancialAudit(
    principal,
    {
      action: "plan.changed",
      after: { amount: decimal(amountCents), description, expectedDate },
      before: {
        amount: plan.amount,
        description: plan.description,
        expectedDate: plan.expectedDate,
      },
      projectId: input.projectId,
      recordId: plan.id,
      recordType: "PLANNED_PAYMENT",
    },
    db,
  );
  return { commitmentKey: keyOf(plan.commitment), projectId: input.projectId };
}

export async function cancelPlannedPayment(
  principal: DomainPrincipal,
  input: {
    readonly projectId: string;
    readonly planId: string;
    readonly version: number;
    readonly reason?: string | null;
  },
  db: DomainDb,
): Promise<CommitmentOutcome> {
  await authorizeProjectFinancials(principal, input.projectId, db);
  const plan = await planOnProject(input, db);
  const updated = await db.plannedPayment.updateMany({
    data: { status: PlannedPaymentStatus.CANCELLED, version: { increment: 1 } },
    where: {
      id: plan.id,
      status: PlannedPaymentStatus.PLANNED,
      version: input.version,
    },
  });
  if (updated.count !== 1) throw new DomainStaleVersionError();
  await recordFinancialAudit(
    principal,
    {
      action: "plan.removed",
      before: {
        amount: plan.amount,
        description: plan.description,
        expectedDate: plan.expectedDate,
      },
      projectId: input.projectId,
      reason: input.reason ?? null,
      recordId: plan.id,
      recordType: "PLANNED_PAYMENT",
    },
    db,
  );
  return { commitmentKey: keyOf(plan.commitment), projectId: input.projectId };
}

// ---------------------------------------------------------------------------
// Earned value and activity allocation
// ---------------------------------------------------------------------------

/**
 * Correct what the work done on a commitment is worth, when the invoice to
 * activity split or a recorded completion is wrong (COM-04a). Null clears the
 * correction. A reason is always required, and the prior value is kept in the
 * audit history beside it.
 */
export async function correctEarnedValue(
  principal: DomainPrincipal,
  input: CommitmentRef & {
    readonly earnedCents: number | null;
    readonly reason: string;
  },
  db: DomainDb,
): Promise<CommitmentOutcome> {
  await authorizeProjectFinancials(principal, input.projectId, db);
  const reason = requireText(
    input.reason,
    "Say why the earned value is being corrected.",
    "reason",
  );
  const earned =
    input.earnedCents === null
      ? null
      : requireCents(input.earnedCents, "earned", { allowZero: true });
  const row = await commitmentRow(principal, input, db, { create: true });
  assertCommitmentVersion(row, input.version);
  const updated = await db.projectCommitment.updateMany({
    data: {
      earnedOverride: earned === null ? null : decimal(earned),
      earnedOverrideReason: earned === null ? null : reason,
      version: { increment: 1 },
    },
    where: { id: row.id, version: row.version },
  });
  if (updated.count !== 1) throw new DomainStaleVersionError();
  await recordFinancialAudit(
    principal,
    {
      action:
        earned === null ? "earned.correction-cleared" : "earned.corrected",
      after: { earnedOverride: earned === null ? null : decimal(earned) },
      before: { earnedOverride: row.earnedOverride },
      projectId: input.projectId,
      reason,
      recordId: row.id,
      recordType: "COMMITMENT",
    },
    db,
  );
  return { commitmentKey: keyOf(row), projectId: input.projectId };
}

/**
 * Split a commitment across activities for reporting (COM-06). It changes no
 * value, bill, cash date or state: the split is only stored and shown.
 */
export async function setCommitmentAllocations(
  principal: DomainPrincipal,
  input: CommitmentRef & {
    readonly allocations: readonly { milestoneId: string; cents: number }[];
  },
  db: DomainDb,
): Promise<CommitmentOutcome> {
  await authorizeProjectFinancials(principal, input.projectId, db);
  const seen = new Set<string>();
  for (const allocation of input.allocations) {
    requireCents(allocation.cents, "allocations");
    if (seen.has(allocation.milestoneId)) {
      throw new DomainValidationError(
        "Each activity can appear once in the split.",
        "allocations",
      );
    }
    seen.add(allocation.milestoneId);
  }
  if (seen.size > 0) {
    const found = await db.milestone.count({
      where: { id: { in: [...seen] }, projectId: input.projectId },
    });
    if (found !== seen.size) {
      throw new DomainNotFoundError(
        "An activity in the split is not on this project.",
      );
    }
  }
  const row = await commitmentRow(principal, input, db, { create: true });
  assertCommitmentVersion(row, input.version);
  const allocations = input.allocations.map((a) => ({
    cents: a.cents,
    milestoneId: a.milestoneId,
  }));
  const updated = await db.projectCommitment.updateMany({
    data: { allocations, version: { increment: 1 } },
    where: { id: row.id, version: row.version },
  });
  if (updated.count !== 1) throw new DomainStaleVersionError();
  await recordFinancialAudit(
    principal,
    {
      action: "allocation.set",
      after: { allocations },
      before: { allocations: row.allocations },
      projectId: input.projectId,
      recordId: row.id,
      recordType: "COMMITMENT",
    },
    db,
  );
  return { commitmentKey: keyOf(row), projectId: input.projectId };
}

// ---------------------------------------------------------------------------
// Bills on supplier and project-cost commitments, and payments
// ---------------------------------------------------------------------------

/** Agreed and billed on a supplier or project-cost commitment, ex GST. */
export async function commitmentHeadroom(
  commitmentId: string,
  db: DomainDb,
): Promise<{ agreedCents: number; billedCents: number }> {
  const row = await db.projectCommitment.findUniqueOrThrow({
    select: {
      baseAmount: true,
      bills: {
        select: { subTotal: true, withheldAmount: true },
        where: { status: CommitmentBillStatus.APPROVED },
      },
      changes: {
        select: { amount: true },
        where: { status: CommitmentChangeStatus.APPROVED },
      },
    },
    where: { id: commitmentId },
  });
  return {
    agreedCents:
      (row.baseAmount === null ? 0 : toCents(row.baseAmount))
      + row.changes.reduce((t, change) => t + toCents(change.amount), 0),
    billedCents: row.bills.reduce(
      (t, bill) =>
        t
        + approvedExCents({
          subTotalCents: toCents(bill.subTotal),
          withheldCents: toCents(bill.withheldAmount),
        }),
      0,
    ),
  };
}

/**
 * A bill typed in by hand that takes its commitment past the agreed amount
 * is refused until the office confirms it, as an emailed bill is (BILL-07).
 */
export function assertWithinAgreed(countedCents: number, leftCents: number) {
  if (countedCents <= leftCents) return;
  const over = countedCents - Math.max(0, leftCents);
  throw new DomainValidationError(
    `This bill takes the commitment $${(over / 100).toLocaleString("en-AU", { maximumFractionDigits: 2, minimumFractionDigits: 2 })} over its agreed amount. Record the extra as a change first, or confirm the overrun.`,
    "confirmOverrun",
  );
}

export type RecordCommitmentBillInput = {
  readonly projectId: string;
  readonly key: string;
  readonly invoiceNumber: string;
  readonly issuedDay: string;
  readonly dueDay: string | null;
  readonly subTotalCents: number;
  readonly taxCents: number;
  readonly notes?: string | null;
  readonly document?: TradieInvoiceDocument | null;
  readonly documentStoreId?: string | null;
  /**
   * The office saw that the bill takes the commitment past its agreed amount
   * and records it anyway.
   */
  readonly confirmOverrun?: boolean;
};

/**
 * Record a supplier's or a project cost's bill against its commitment. A
 * tradie's bill goes on their booking (`recordTradieInvoice`) instead, so the
 * bookings, their billing state and the Xero sync all see it.
 */
export async function recordCommitmentBill(
  principal: DomainPrincipal,
  input: RecordCommitmentBillInput,
  db: DomainDb,
): Promise<CommitmentOutcome & { readonly billId: string }> {
  await authorizeProjectFinancials(principal, input.projectId, db);
  const invoiceNumber = requireText(
    input.invoiceNumber,
    "Enter the invoice number printed on the bill.",
    "invoiceNumber",
  );
  const subTotalCents = requireCents(input.subTotalCents, "subTotal");
  const taxCents = requireTax(input.taxCents, subTotalCents, "totalTax");
  const issuedDate = dayDate(input.issuedDay, "issuedDate");
  const dueDate = input.dueDay ? dayDate(input.dueDay, "dueDate") : null;
  if (dueDate && dueDate < issuedDate) {
    throw new DomainValidationError(
      "A bill cannot fall due before it was issued.",
      "dueDate",
    );
  }
  const document = input.document
    ? assertTradieInvoiceDocument(input.document, {
        projectId: input.projectId,
        storeId: input.documentStoreId ?? null,
      })
    : null;
  const row = await commitmentRow(principal, input, db, { create: true });
  // A booked tradie's bill goes on the booking, so the bookings and the Xero
  // sync see it. A tradie entered by hand has no booking: theirs goes here.
  if (
    row.kind === CommitmentKind.TRADE
    && row.source !== CommitmentSource.MANUAL
  ) {
    throw new DomainValidationError(
      "A tradie's bill is recorded against their booking, from the Bills inbox or the package.",
      "commitment",
    );
  }
  if (row.cancelledAt) {
    throw new DomainTransitionError("This commitment was withdrawn.");
  }
  // One bill at a time on a commitment: a double-clicked Record, or two tabs,
  // waits here for the first to commit, then finds it as a duplicate below.
  await db.$executeRaw`SELECT 1 FROM "ProjectCommitment" WHERE "id" = ${row.id} FOR UPDATE`;
  const duplicate = await db.commitmentBill.findFirst({
    select: { id: true },
    where: {
      commitmentId: row.id,
      invoiceNumber: { equals: invoiceNumber, mode: "insensitive" },
      status: CommitmentBillStatus.APPROVED,
    },
  });
  if (duplicate) {
    throw new DomainValidationError(
      `Bill ${invoiceNumber} is already recorded on this commitment.`,
      "invoiceNumber",
    );
  }
  if (!input.confirmOverrun) {
    const { agreedCents, billedCents } = await commitmentHeadroom(row.id, db);
    assertWithinAgreed(subTotalCents, agreedCents - billedCents);
  }
  const bill = await db.commitmentBill.create({
    data: {
      commitmentId: row.id,
      documentName: document?.name ?? null,
      documentUrl: document?.url ?? null,
      dueDate,
      enteredById: attributionUserId(principal),
      invoiceNumber,
      issuedDate,
      notes: input.notes?.trim() || null,
      projectId: input.projectId,
      subTotal: decimal(subTotalCents),
      total: decimal(subTotalCents + taxCents),
      totalTax: decimal(taxCents),
    },
  });
  await recordFinancialAudit(
    principal,
    {
      action: "bill.approved",
      after: {
        dueDate: input.dueDay,
        invoiceNumber,
        issuedDate: input.issuedDay,
        subTotal: bill.subTotal,
        totalTax: bill.totalTax,
      },
      projectId: input.projectId,
      recordId: bill.id,
      recordType: "COMMITMENT_BILL",
    },
    db,
  );
  return {
    billId: bill.id,
    commitmentKey: keyOf(row),
    projectId: input.projectId,
  };
}

export async function voidCommitmentBill(
  principal: DomainPrincipal,
  input: {
    readonly projectId: string;
    readonly billId: string;
    readonly reason: string;
  },
  db: DomainDb,
): Promise<CommitmentOutcome> {
  await authorizeProjectFinancials(principal, input.projectId, db);
  const reason = requireText(
    input.reason,
    "Say why the bill is being voided.",
    "reason",
  );
  const bill = await db.commitmentBill.findUnique({
    include: { commitment: { select: { id: true, sourceKey: true } } },
    where: { id: input.billId },
  });
  if (!bill || bill.projectId !== input.projectId) {
    throw new DomainNotFoundError("That bill is not on this project.");
  }
  const updated = await db.commitmentBill.updateMany({
    data: { status: CommitmentBillStatus.VOIDED, voidReason: reason },
    where: { id: bill.id, status: CommitmentBillStatus.APPROVED },
  });
  if (updated.count === 1) {
    await recordFinancialAudit(
      principal,
      {
        action: "bill.voided",
        before: {
          invoiceNumber: bill.invoiceNumber,
          status: bill.status,
          subTotal: bill.subTotal,
        },
        projectId: input.projectId,
        reason,
        recordId: bill.id,
        recordType: "COMMITMENT_BILL",
      },
      db,
    );
  }
  return { commitmentKey: keyOf(bill.commitment), projectId: input.projectId };
}

export type RecordBillPaymentInput = {
  readonly projectId: string;
  readonly bill: {
    readonly type: "TRADIE_INVOICE" | "COMMITMENT_BILL";
    readonly id: string;
  };
  /** Inc GST: the total paid on the bill to date. */
  readonly amountPaidCents: number;
  /**
   * Inc GST: what the caller saw as paid when it opened the bill. A payment
   * recorded since -- from another tab, or Xero -- refuses the save rather
   * than be overwritten unseen.
   */
  readonly expectedPaidCents: number;
  readonly paidDay: string;
  readonly reference?: string | null;
};

/**
 * Record what was actually paid on a bill, and the day (BILL-09). Approval is
 * not payment: until this is recorded the bill sits on its due date. A bill
 * mirrored from Xero is paid in Xero and its webhook records the payment, so
 * it is refused here rather than overwritten by the next delivery.
 *
 * Setting the same amount and day again changes nothing and writes no history,
 * so a retried save is harmless.
 */
export async function recordBillPayment(
  principal: DomainPrincipal,
  input: RecordBillPaymentInput,
  db: DomainDb,
): Promise<{ readonly projectId: string; readonly changed: boolean }> {
  await authorizeProjectFinancials(principal, input.projectId, db);
  const paidCents = requireCents(input.amountPaidCents, "amountPaid", {
    allowZero: true,
  });
  const paidAt = dayDate(input.paidDay, "paidDate");
  const reference = input.reference?.trim() || null;

  const bill =
    input.bill.type === "TRADIE_INVOICE"
      ? await db.tradieInvoice.findUnique({
          select: {
            amountPaid: true,
            id: true,
            paidAt: true,
            paymentReference: true,
            projectId: true,
            source: true,
            status: true,
            total: true,
            withheldAmount: true,
            withheldTax: true,
          },
          where: { id: input.bill.id },
        })
      : await db.commitmentBill.findUnique({
          select: {
            amountPaid: true,
            id: true,
            paidAt: true,
            paymentReference: true,
            projectId: true,
            status: true,
            total: true,
            withheldAmount: true,
            withheldTax: true,
          },
          where: { id: input.bill.id },
        });
  if (!bill || bill.projectId !== input.projectId) {
    throw new DomainNotFoundError("That bill is not on this project.");
  }
  if ("source" in bill && bill.source === TradieInvoiceSource.XERO) {
    throw new DomainTransitionError(
      "This bill comes from Xero. Record the payment in Xero and it will update here.",
    );
  }
  // VOIDED is spelt the same on a tradie invoice and a commitment bill.
  const status: string = bill.status;
  if (status === "VOIDED" || status === InvoiceStatus.DELETED) {
    throw new DomainTransitionError("This bill was voided.");
  }
  if (toCents(bill.amountPaid) !== input.expectedPaidCents) {
    throw new DomainStaleVersionError(
      `A payment of ${(toCents(bill.amountPaid) / 100).toLocaleString("en-AU", { currency: "AUD", style: "currency" })} inc GST has been recorded on this bill since you opened it. Check it and confirm the amount paid to date again.`,
    );
  }
  // Only the approved part is owed: a withheld part is not paid (BILL-06).
  const payableCents =
    toCents(bill.total)
    - toCents(bill.withheldAmount)
    - toCents(bill.withheldTax);
  if (paidCents > payableCents) {
    throw new DomainValidationError(
      payableCents < toCents(bill.total)
        ? "That is more than the approved part of the bill, including GST. Release the withheld part first if it is being paid."
        : "That is more than the bill's total including GST.",
      "amountPaid",
    );
  }
  if (
    toCents(bill.amountPaid) === paidCents
    && bill.paidAt?.getTime() === paidAt.getTime()
    && (bill.paymentReference ?? null) === reference
  ) {
    return { changed: false, projectId: input.projectId };
  }
  // Paid in full is PAID; a payment corrected below that reopens a bill
  // that was marked PAID.
  const fullyPaid = paidCents === payableCents;
  const data = {
    amountPaid: decimal(paidCents),
    paidAt: paidCents > 0 ? paidAt : null,
    paymentReference: reference,
    ...(input.bill.type === "TRADIE_INVOICE"
      ? fullyPaid
        ? { status: InvoiceStatus.PAID }
        : bill.status === InvoiceStatus.PAID
          ? { status: InvoiceStatus.AUTHORISED }
          : {}
      : {}),
  };
  if (input.bill.type === "TRADIE_INVOICE") {
    await db.tradieInvoice.update({ data, where: { id: bill.id } });
  } else {
    await db.commitmentBill.update({
      data: {
        amountPaid: data.amountPaid,
        paidAt: data.paidAt,
        paymentReference: data.paymentReference,
      },
      where: { id: bill.id },
    });
  }
  await recordFinancialAudit(
    principal,
    {
      action: "payment.recorded",
      after: { amountPaid: data.amountPaid, paidAt: input.paidDay, reference },
      before: {
        amountPaid: bill.amountPaid,
        paidAt: bill.paidAt,
        reference: bill.paymentReference,
      },
      projectId: input.projectId,
      recordId: bill.id,
      recordType:
        input.bill.type === "TRADIE_INVOICE"
          ? "TRADIE_INVOICE"
          : "COMMITMENT_BILL",
    },
    db,
  );
  return { changed: true, projectId: input.projectId };
}
