import {
  CommitmentChangeCategory,
  CommitmentChangeStatus,
  InvoiceStatus,
  Prisma,
} from "@prisma/client";

import type { DomainDb, TransactionalDomainDb } from "../db";
import { authorizeProjectFinancials } from "../access/projects";
import {
  DomainNotFoundError,
  DomainStaleVersionError,
  DomainValidationError,
} from "../errors";
import { attributionUserId, type DomainPrincipal } from "../principal";
import {
  bookingPrice,
  isCommittedBooking,
  isCountedInvoice,
  toCents,
} from "../tradies/billing-rules";
import {
  confirmEmailedTradieInvoice,
  dismissEmailedTradieInvoice,
  holdEmailedTradieInvoice,
  undecidedInboxEntry,
} from "../tradies/invoice-inbox";
import type { TradieInvoiceDocument } from "../tradies/invoice-document";
import {
  allocateTradieInvoice,
  recordTradieInvoice,
  voidTradieInvoice,
} from "../tradies/invoices";
import { bookingTrade } from "../tradies/request-rules";
import { recordFinancialAudit } from "./audit";
import { addCommitmentChange } from "./commitments";
import { parseTradeCommitmentKey, tradeKeyOf } from "./keys";
import { inboxConfidence, type InboxFields } from "./overview";
import {
  dayDate,
  decimal,
  requireCents,
  requireText,
  requireTax,
} from "./shared";

// The bills inbox: a tradie's bill, read off an email (or mirrored from Xero)
// and waiting for someone to look at it before it counts anywhere.
//
// Approving is one transaction (BILL-07): the bill is recorded on its booking
// through `recordTradieInvoice` -- the same duplicate, GST and booking rules
// as typing one in, and the same row the Xero sync later adopts instead of
// adding a second (BILL-01a) -- the inbox entry is settled against it, any
// extra the reviewer marked becomes an approved change on the package, and the
// audit row is written. The cash forecast needs nothing more: a recorded bill
// consumes the package's planned payments as it is read (commitment-rules).
//
// Nothing here writes to a tradie. Holding or rejecting a bill is recorded,
// with a reason, and the tradie hears nothing unless someone writes to them.

type Day = string;

export type ReviewedBillFields = {
  readonly invoiceNumber: string;
  readonly issuedDay: Day;
  readonly dueDay: Day | null;
  readonly subTotalCents: number;
  readonly taxCents: number;
  readonly notes?: string | null;
};

export type ReviewedLine = {
  readonly description: string;
  readonly amountCents: number;
  readonly taxCents: number | null;
  /** Within the agreed package, or an extra beyond it. */
  readonly kind: "CONTRACT" | "EXTRA";
};

export type ApproveInboxBillInput = {
  readonly projectId: string;
  readonly inboxId: string;
  readonly version: number;
  /** The trade package it is attached to, and the booking within it. */
  readonly commitmentKey: string;
  readonly scheduleId: string;
  readonly fields: ReviewedBillFields;
  readonly lines: readonly ReviewedLine[];
  /** Raise the extra lines as an approved change on the package. */
  readonly raiseExtraAsChange: boolean;
  /** What the reviewer saw and chose to approve anyway. */
  readonly acknowledged: {
    readonly lowConfidence?: boolean;
    readonly possibleDuplicate?: boolean;
    readonly overCommitment?: boolean;
  };
};

export type ApprovedInboxBill = {
  readonly projectId: string;
  readonly invoiceId: string;
  readonly commitmentKey: string;
  readonly extraChangeId: string | null;
  readonly extraCents: number;
};

const dollars = (cents: number) =>
  `$${(cents / 100).toLocaleString("en-AU", { maximumFractionDigits: 2, minimumFractionDigits: 2 })}`;

/** The booking, checked to belong to the package and the billing tradie. */
async function bookingInPackage(
  input: {
    readonly projectId: string;
    readonly commitmentKey: string;
    readonly scheduleId: string;
    readonly tradieId: string;
  },
  db: DomainDb,
) {
  const parsed = parseTradeCommitmentKey(input.commitmentKey);
  if (!parsed) {
    throw new DomainValidationError(
      "A tradie's bill is attached to one of their trade packages.",
      "commitment",
    );
  }
  if (parsed.tradieId !== input.tradieId) {
    throw new DomainValidationError(
      "That package is another tradie's. A bill goes on the billing tradie's own work.",
      "commitment",
    );
  }
  const schedule = await db.tradieSchedule.findUnique({
    select: {
      id: true,
      projectId: true,
      trade: true,
      tradie: { select: { id: true, trade: true } },
    },
    where: { id: input.scheduleId },
  });
  if (
    !schedule
    || schedule.projectId !== input.projectId
    || schedule.tradie.id !== parsed.tradieId
    || tradeKeyOf(bookingTrade(schedule)) !== parsed.tradeKey
  ) {
    throw new DomainNotFoundError(
      "That booking is not part of this package on this project.",
    );
  }
  return { parsed, schedule };
}

/** Agreed and billed on a trade package, for the over-commitment check. */
async function packageHeadroom(
  projectId: string,
  key: string,
  parsed: { tradieId: string; tradeKey: string },
  db: DomainDb,
): Promise<{ agreedCents: number; billedCents: number }> {
  const [schedules, row] = await Promise.all([
    db.tradieSchedule.findMany({
      select: {
        durationDays: true,
        invoices: { select: { status: true, subTotal: true } },
        quote: { select: { gstTreatment: true } },
        quotedPrice: true,
        requiresQuote: true,
        status: true,
        trade: true,
        tradie: {
          select: {
            lastQuotedPrice: true,
            lastQuotedPriceUnit: true,
            trade: true,
          },
        },
      },
      where: { projectId, tradieId: parsed.tradieId },
    }),
    db.projectCommitment.findUnique({
      select: {
        changes: {
          select: { amount: true },
          where: { status: CommitmentChangeStatus.APPROVED },
        },
      },
      where: { projectId_sourceKey: { projectId, sourceKey: key } },
    }),
  ]);
  let agreedCents = (row?.changes ?? []).reduce(
    (total, change) => total + toCents(change.amount),
    0,
  );
  let billedCents = 0;
  for (const schedule of schedules) {
    if (tradeKeyOf(bookingTrade(schedule)) !== parsed.tradeKey) continue;
    if (isCommittedBooking(schedule.status)) {
      agreedCents += bookingPrice({
        ...schedule,
        quoteGst: schedule.quote?.gstTreatment ?? null,
        tradie: {
          lastQuotedPrice: schedule.tradie.lastQuotedPrice?.toString() ?? null,
          lastQuotedPriceUnit: schedule.tradie.lastQuotedPriceUnit,
        },
      }).exGstCents;
    }
    billedCents += schedule.invoices
      .filter((invoice) => isCountedInvoice(invoice.status))
      .reduce((total, invoice) => total + toCents(invoice.subTotal), 0);
  }
  return { agreedCents, billedCents };
}

function storedFields(entry: {
  invoiceNumber: string | null;
  issuedDate: Date | null;
  dueDate: Date | null;
  subTotal: Prisma.Decimal | null;
  totalTax: Prisma.Decimal | null;
  total: Prisma.Decimal | null;
}): InboxFields {
  const day = (date: Date | null) => date?.toISOString().slice(0, 10) ?? null;
  const cents = (value: Prisma.Decimal | null) =>
    value === null ? null : toCents(value);
  return {
    dueDate: day(entry.dueDate),
    invoiceNumber: entry.invoiceNumber,
    issuedDate: day(entry.issuedDate),
    subTotalCents: cents(entry.subTotal),
    totalCents: cents(entry.total),
    totalTaxCents: cents(entry.totalTax),
  };
}

/**
 * Approve an emailed bill: attach it to one package, put its unpaid amount on
 * its due date, and settle the inbox entry, as one durable operation.
 *
 * Refused unless the reviewer has seen what could make it wrong: a low
 * confidence read they have not corrected, a bill that looks like one already
 * recorded, or one that takes the package past its agreed amount without the
 * extra being marked (acceptance: "cannot pass unnoticed through approval").
 * An exact duplicate -- the same tradie and invoice number -- is refused
 * outright by `recordTradieInvoice`.
 */
export async function approveInboxBill(
  principal: DomainPrincipal,
  input: ApproveInboxBillInput,
  db: TransactionalDomainDb,
  ports: { readonly documentStoreId?: string | null } = {},
): Promise<ApprovedInboxBill> {
  await authorizeProjectFinancials(principal, input.projectId, db);
  const invoiceNumber = requireText(
    input.fields.invoiceNumber,
    "Enter the invoice number printed on the bill.",
    "invoiceNumber",
  );
  const subTotalCents = requireCents(input.fields.subTotalCents, "subTotal");
  const taxCents = requireTax(input.fields.taxCents, subTotalCents, "totalTax");
  const issuedDate = dayDate(input.fields.issuedDay, "issuedDate");
  const dueDate = input.fields.dueDay
    ? dayDate(input.fields.dueDay, "dueDate")
    : null;
  const extraLines = input.lines.filter((line) => line.kind === "EXTRA");
  const extraCents = extraLines.reduce((t, line) => t + line.amountCents, 0);
  if (extraCents < 0 || extraCents > subTotalCents) {
    throw new DomainValidationError(
      "The extra lines add up to more than the bill.",
      "lines",
    );
  }

  return db.$transaction(async (tx) => {
    const entry = await undecidedInboxEntry(principal, input, tx);
    if (entry.version !== input.version) {
      throw new DomainStaleVersionError(
        undefined,
        input.version,
        entry.version,
      );
    }
    const { parsed, schedule } = await bookingInPackage(
      {
        commitmentKey: input.commitmentKey,
        projectId: input.projectId,
        scheduleId: input.scheduleId,
        tradieId: entry.tradieId,
      },
      tx,
    );

    const read = storedFields(entry);
    if (
      !entry.extracted
      && inboxConfidence(read).level === "LOW"
      && !input.acknowledged.lowConfidence
    ) {
      throw new DomainValidationError(
        "The read of this bill is low confidence. Check its fields against the document and confirm.",
        "acknowledged",
      );
    }

    const lookalike = await tx.tradieInvoice.findFirst({
      select: { invoiceNumber: true },
      where: {
        issuedDate,
        status: { notIn: [InvoiceStatus.VOIDED, InvoiceStatus.DELETED] },
        subTotal: decimal(subTotalCents),
        tradieId: entry.tradieId,
      },
    });
    if (lookalike && !input.acknowledged.possibleDuplicate) {
      throw new DomainValidationError(
        `This bill has the same amount and date as ${lookalike.invoiceNumber ?? "a recorded invoice"} from this tradie. Confirm it is a different bill.`,
        "acknowledged",
      );
    }

    const headroom = await packageHeadroom(
      input.projectId,
      input.commitmentKey,
      parsed,
      tx,
    );
    const counted = input.raiseExtraAsChange
      ? subTotalCents - extraCents
      : subTotalCents;
    const left = headroom.agreedCents - headroom.billedCents;
    if (counted > left && !input.acknowledged.overCommitment) {
      throw new DomainValidationError(
        `This bill takes the package ${dollars(counted - Math.max(0, left))} over its agreed amount. Mark the extra lines and raise them as a change, hold the bill, or confirm the overrun.`,
        "acknowledged",
      );
    }

    const recorded = await recordTradieInvoice(
      principal,
      {
        document: {
          name: entry.documentName,
          url: entry.documentUrl,
        } satisfies TradieInvoiceDocument,
        documentStoreId: ports.documentStoreId ?? null,
        dueDate,
        invoiceNumber,
        issuedDate,
        notes: input.fields.notes ?? null,
        projectId: input.projectId,
        scheduleId: schedule.id,
        subTotal: subTotalCents / 100,
        totalTax: taxCents / 100,
      },
      tx,
    );
    await confirmEmailedTradieInvoice(
      principal,
      {
        inboxId: entry.id,
        invoiceId: recorded.invoiceId,
        projectId: input.projectId,
        version: input.version,
      },
      tx,
    );

    let extraChangeId: string | null = null;
    if (input.raiseExtraAsChange && extraCents > 0) {
      const row = await tx.projectCommitment.findUnique({
        select: { version: true },
        where: {
          projectId_sourceKey: {
            projectId: input.projectId,
            sourceKey: input.commitmentKey,
          },
        },
      });
      const extraTax = extraLines.every((line) => line.taxCents !== null)
        ? extraLines.reduce((t, line) => t + (line.taxCents ?? 0), 0)
        : 0;
      const change = await addCommitmentChange(
        principal,
        {
          amountCents: extraCents,
          approve: true,
          category: CommitmentChangeCategory.EXTRA,
          evidence: { name: entry.documentName, url: entry.documentUrl },
          inboxId: entry.id,
          key: input.commitmentKey,
          projectId: input.projectId,
          reason: `Extra on invoice ${invoiceNumber}: ${extraLines
            .map((line) => line.description || "unnamed line")
            .join("; ")}`.slice(0, 500),
          taxCents: extraTax,
          version: row?.version ?? null,
        },
        tx,
      );
      extraChangeId = change.changeId;
    }

    await recordFinancialAudit(
      principal,
      {
        action: "bill.approved",
        after: {
          commitmentKey: input.commitmentKey,
          dueDate: input.fields.dueDay,
          extraCents,
          invoiceId: recorded.invoiceId,
          invoiceNumber,
          issuedDate: input.fields.issuedDay,
          lines: input.lines,
          scheduleId: schedule.id,
          subTotalCents,
          taxCents,
        },
        before: { read, status: entry.status },
        channel: "APP",
        projectId: input.projectId,
        reason:
          [
            input.acknowledged.lowConfidence
              ? "Low-confidence read confirmed"
              : null,
            input.acknowledged.possibleDuplicate
              ? "Possible duplicate confirmed different"
              : null,
            input.acknowledged.overCommitment
              ? "Overrun of the agreed amount confirmed"
              : null,
          ]
            .filter(Boolean)
            .join("; ") || null,
        recordId: entry.id,
        recordType: "BILL_INBOX",
      },
      tx,
    );

    return {
      commitmentKey: input.commitmentKey,
      extraCents,
      extraChangeId,
      invoiceId: recorded.invoiceId,
      projectId: input.projectId,
    };
  });
}

/**
 * Correct what was read off an emailed bill (BILL-02). The first correction
 * keeps the original read beside it, so both stay visible.
 */
export async function correctInboxBill(
  principal: DomainPrincipal,
  input: {
    readonly projectId: string;
    readonly inboxId: string;
    readonly version: number;
    readonly fields: {
      readonly invoiceNumber: string | null;
      readonly issuedDay: Day | null;
      readonly dueDay: Day | null;
      readonly subTotalCents: number | null;
      readonly taxCents: number | null;
    };
    readonly lines?: readonly {
      readonly description: string;
      readonly amountCents: number | null;
      readonly taxCents: number | null;
    }[];
  },
  db: DomainDb,
): Promise<{ readonly projectId: string }> {
  await authorizeProjectFinancials(principal, input.projectId, db);
  const entry = await undecidedInboxEntry(principal, input, db);
  if (entry.version !== input.version) {
    throw new DomainStaleVersionError(undefined, input.version, entry.version);
  }
  const { fields } = input;
  if (fields.subTotalCents !== null) {
    requireCents(fields.subTotalCents, "subTotal");
  }
  if (fields.taxCents !== null && fields.subTotalCents !== null) {
    requireTax(fields.taxCents, fields.subTotalCents, "totalTax");
  }
  const issuedDate = fields.issuedDay
    ? dayDate(fields.issuedDay, "issuedDate")
    : null;
  const dueDate = fields.dueDay ? dayDate(fields.dueDay, "dueDate") : null;
  const read = storedFields(entry);
  const original = entry.extracted ?? {
    ...read,
    lines: entry.lineItems ?? null,
  };
  const total =
    fields.subTotalCents !== null && fields.taxCents !== null
      ? fields.subTotalCents + fields.taxCents
      : null;
  const updated = await db.tradieInvoiceInbox.updateMany({
    data: {
      correctedAt: new Date(),
      correctedById: attributionUserId(principal),
      dueDate,
      extracted: original as Prisma.InputJsonValue,
      invoiceNumber: fields.invoiceNumber?.trim() || null,
      issuedDate,
      ...(input.lines
        ? {
            lineItems: input.lines.map((line) => ({
              amount: line.amountCents === null ? null : line.amountCents / 100,
              description: line.description.slice(0, 300),
              tax: line.taxCents === null ? null : line.taxCents / 100,
            })),
          }
        : {}),
      subTotal:
        fields.subTotalCents === null ? null : decimal(fields.subTotalCents),
      total: total === null ? null : decimal(total),
      totalTax: fields.taxCents === null ? null : decimal(fields.taxCents),
      version: { increment: 1 },
    },
    where: { id: entry.id, version: input.version },
  });
  if (updated.count !== 1) throw new DomainStaleVersionError();
  await recordFinancialAudit(
    principal,
    {
      action: "bill.corrected",
      after: { ...fields, lines: input.lines ?? undefined },
      before: read,
      projectId: input.projectId,
      recordId: entry.id,
      recordType: "BILL_INBOX",
    },
    db,
  );
  return { projectId: input.projectId };
}

export async function holdInboxBill(
  principal: DomainPrincipal,
  input: {
    readonly projectId: string;
    readonly inboxId: string;
    readonly version: number;
    readonly reason: string;
  },
  db: DomainDb,
): Promise<{ readonly projectId: string }> {
  await authorizeProjectFinancials(principal, input.projectId, db);
  const reason = requireText(
    input.reason,
    "Say why the bill is held.",
    "reason",
  );
  await holdEmailedTradieInvoice(principal, { ...input, reason }, db);
  await recordFinancialAudit(
    principal,
    {
      action: "bill.held",
      after: { status: "HELD" },
      projectId: input.projectId,
      reason,
      recordId: input.inboxId,
      recordType: "BILL_INBOX",
    },
    db,
  );
  return { projectId: input.projectId };
}

export async function rejectInboxBill(
  principal: DomainPrincipal,
  input: {
    readonly projectId: string;
    readonly inboxId: string;
    readonly version: number;
    readonly reason: string;
  },
  db: DomainDb,
): Promise<{ readonly projectId: string }> {
  await authorizeProjectFinancials(principal, input.projectId, db);
  const reason = requireText(
    input.reason,
    "Say why the bill is rejected.",
    "reason",
  );
  await dismissEmailedTradieInvoice(principal, { ...input, reason }, db);
  await recordFinancialAudit(
    principal,
    {
      action: "bill.rejected",
      after: { status: "REJECTED" },
      projectId: input.projectId,
      reason,
      recordId: input.inboxId,
      recordType: "BILL_INBOX",
    },
    db,
  );
  return { projectId: input.projectId };
}

/**
 * Put a recorded bill that could not be placed -- a Xero bill with no booking
 * reference, say -- on a package's booking.
 */
export async function matchUnplacedBill(
  principal: DomainPrincipal,
  input: {
    readonly projectId: string;
    readonly invoiceId: string;
    readonly commitmentKey: string;
    readonly scheduleId: string;
  },
  db: DomainDb,
): Promise<{ readonly projectId: string }> {
  await authorizeProjectFinancials(principal, input.projectId, db);
  const invoice = await db.tradieInvoice.findUnique({
    select: { projectId: true, scheduleId: true, tradieId: true },
    where: { id: input.invoiceId },
  });
  if (!invoice || invoice.projectId !== input.projectId) {
    throw new DomainNotFoundError("That bill is not on this project.");
  }
  await bookingInPackage({ ...input, tradieId: invoice.tradieId }, db);
  await allocateTradieInvoice(principal, input, db);
  await recordFinancialAudit(
    principal,
    {
      action: "bill.matched",
      after: {
        commitmentKey: input.commitmentKey,
        scheduleId: input.scheduleId,
      },
      before: { scheduleId: invoice.scheduleId },
      projectId: input.projectId,
      recordId: input.invoiceId,
      recordType: "TRADIE_INVOICE",
    },
    db,
  );
  return { projectId: input.projectId };
}

/** Record a tradie's bill typed in by hand, against a booking in a package. */
export async function recordPackageBill(
  principal: DomainPrincipal,
  input: {
    readonly projectId: string;
    readonly commitmentKey: string;
    readonly scheduleId: string;
    readonly fields: ReviewedBillFields;
    readonly document?: TradieInvoiceDocument | null;
  },
  db: DomainDb,
  ports: { readonly documentStoreId?: string | null } = {},
): Promise<{ readonly projectId: string; readonly invoiceId: string }> {
  await authorizeProjectFinancials(principal, input.projectId, db);
  const parsed = parseTradeCommitmentKey(input.commitmentKey);
  if (!parsed) {
    throw new DomainValidationError(
      "A tradie's bill is attached to one of their trade packages.",
      "commitment",
    );
  }
  await bookingInPackage({ ...input, tradieId: parsed.tradieId }, db);
  const issuedDate = dayDate(input.fields.issuedDay, "issuedDate");
  const recorded = await recordTradieInvoice(
    principal,
    {
      document: input.document ?? null,
      documentStoreId: ports.documentStoreId ?? null,
      dueDate: input.fields.dueDay
        ? dayDate(input.fields.dueDay, "dueDate")
        : null,
      invoiceNumber: input.fields.invoiceNumber,
      issuedDate,
      notes: input.fields.notes ?? null,
      projectId: input.projectId,
      scheduleId: input.scheduleId,
      subTotal: input.fields.subTotalCents / 100,
      totalTax: input.fields.taxCents / 100,
    },
    db,
  );
  await recordFinancialAudit(
    principal,
    {
      action: "bill.approved",
      after: {
        ...input.fields,
        commitmentKey: input.commitmentKey,
        scheduleId: input.scheduleId,
      },
      projectId: input.projectId,
      recordId: recorded.invoiceId,
      recordType: "TRADIE_INVOICE",
    },
    db,
  );
  return { invoiceId: recorded.invoiceId, projectId: input.projectId };
}

/** Void a tradie's bill entered by hand, with the audit beside it. */
export async function voidPackageBill(
  principal: DomainPrincipal,
  input: {
    readonly projectId: string;
    readonly invoiceId: string;
    readonly reason: string;
  },
  db: DomainDb,
): Promise<{ readonly projectId: string }> {
  await authorizeProjectFinancials(principal, input.projectId, db);
  const reason = requireText(
    input.reason,
    "Say why the bill is being voided.",
    "reason",
  );
  const before = await db.tradieInvoice.findUnique({
    select: { invoiceNumber: true, status: true, subTotal: true },
    where: { id: input.invoiceId },
  });
  await voidTradieInvoice(principal, { ...input, reason }, db);
  await recordFinancialAudit(
    principal,
    {
      action: "bill.voided",
      after: { status: InvoiceStatus.VOIDED },
      before,
      projectId: input.projectId,
      reason,
      recordId: input.invoiceId,
      recordType: "TRADIE_INVOICE",
    },
    db,
  );
  return { projectId: input.projectId };
}
