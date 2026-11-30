import {
  CommitmentBillStatus,
  CommitmentChangeCategory,
  CommitmentChangeStatus,
  CommitmentKind,
  InvoiceStatus,
  Prisma,
} from "@prisma/client";

import type { DomainDb, TransactionalDomainDb } from "../db";
import { authorizeProjectFinancials } from "../access/projects";
import {
  DomainNotFoundError,
  DomainStaleVersionError,
  DomainTransitionError,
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
import { approvedExCents } from "./commitment-rules";
import {
  addCommitmentChange,
  assertWithinAgreed,
  commitmentHeadroom,
  recordCommitmentBill,
} from "./commitments";
import { parseTradeCommitmentKey, tradeKeyOf } from "./keys";
import { inboxConfidence, type InboxFields } from "./overview";
import {
  commitmentRow,
  dayDate,
  decimal,
  requireCents,
  requireText,
  requireTax,
} from "./shared";

// The bills inbox: a tradie's or a supplier's bill, read off an email (or, for
// a tradie, mirrored from Xero) and waiting for someone to look at it before
// it counts anywhere.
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

/** The part of a bill not approved, and why (BILL-06). */
export type WithheldPortion = {
  /** Ex GST. */
  readonly amountCents: number;
  /** The GST the bill charges on that part. */
  readonly taxCents: number;
  readonly reason: string;
};

export type ApproveInboxBillInput = {
  readonly projectId: string;
  readonly inboxId: string;
  readonly version: number;
  /**
   * What it is attached to: a tradie's trade package, or a supplier order or
   * project cost for a supplier's bill.
   */
  readonly commitmentKey: string;
  /** The booking within the package. A tradie's bill only. */
  readonly scheduleId: string | null;
  readonly fields: ReviewedBillFields;
  readonly lines: readonly ReviewedLine[];
  /** Raise the extra lines as an approved change on the commitment. */
  readonly raiseExtraAsChange: boolean;
  /** Approve only part of it: the rest is withheld, with a reason. */
  readonly withheld?: WithheldPortion | null;
  /** What the reviewer saw and chose to approve anyway. */
  readonly acknowledged: {
    readonly lowConfidence?: boolean;
    readonly possibleDuplicate?: boolean;
    readonly overCommitment?: boolean;
  };
};

export type ApprovedInboxBill = {
  readonly projectId: string;
  /** The TradieInvoice or CommitmentBill it became. */
  readonly billId: string;
  readonly billType: "TRADIE_INVOICE" | "COMMITMENT_BILL";
  readonly commitmentKey: string;
  readonly extraChangeId: string | null;
  readonly extraCents: number;
  readonly withheldCents: number;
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
        invoices: {
          select: { status: true, subTotal: true, withheldAmount: true },
        },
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
      .reduce(
        (total, invoice) =>
          total
          + approvedExCents({
            subTotalCents: toCents(invoice.subTotal),
            withheldCents: toCents(invoice.withheldAmount),
          }),
        0,
      );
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
 * A withheld part, checked against the bill it is part of: positive, within
 * the bill's own amount and GST, and with a reason.
 */
function checkWithheld(
  withheld: WithheldPortion,
  bill: { readonly subTotalCents: number; readonly taxCents: number },
): WithheldPortion {
  const amountCents = requireCents(withheld.amountCents, "withheldAmount");
  const taxCents = requireCents(withheld.taxCents, "withheldTax", {
    allowZero: true,
  });
  if (amountCents > bill.subTotalCents) {
    throw new DomainValidationError(
      "The withheld part is more than the bill.",
      "withheldAmount",
    );
  }
  if (amountCents === bill.subTotalCents) {
    throw new DomainValidationError(
      "That withholds the whole bill. Hold or reject it instead.",
      "withheldAmount",
    );
  }
  if (taxCents > bill.taxCents) {
    throw new DomainValidationError(
      "The GST withheld is more than the bill's GST.",
      "withheldTax",
    );
  }
  const reason = requireText(
    withheld.reason,
    "Say why part of the bill is not approved.",
    "withheldReason",
  ).slice(0, 500);
  return { amountCents, reason, taxCents };
}

/**
 * Approve an emailed bill: attach it to one commitment, put its approved
 * unpaid amount on its due date, and settle the inbox entry, as one durable
 * operation (BILL-07).
 *
 * A tradie's bill is recorded on its booking through `recordTradieInvoice`
 * (the same duplicate and GST rules as typing one in, and the row the Xero
 * sync later adopts); a supplier's through `recordCommitmentBill` on the
 * supplier order or cost it bills. Either way, refused unless the reviewer has
 * seen what could make it wrong: a low confidence read they have not
 * corrected, a bill that looks like one already recorded, or one that takes
 * the commitment past its agreed amount without the extra being marked or
 * withheld (acceptance: "cannot pass unnoticed through approval").
 *
 * Approving only part (BILL-06): the rest is withheld with a reason. It is
 * not billed, not due and not paid; the bill keeps its own figures, and the
 * withheld part stays visible until it is released.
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
  // The GST the change carries is the extra lines' own, where every one
  // states it; otherwise none is assumed. It is part of the bill's GST, so it
  // can never be more than that.
  const extraTax = extraLines.every((line) => line.taxCents !== null)
    ? extraLines.reduce((t, line) => t + (line.taxCents ?? 0), 0)
    : 0;
  if (input.raiseExtraAsChange && extraCents > 0 && extraTax > taxCents) {
    throw new DomainValidationError(
      "The GST on the extra lines is more than the bill's GST. Check the lines' GST against the bill.",
      "lines",
    );
  }
  const withheld = input.withheld
    ? checkWithheld(input.withheld, { subTotalCents, taxCents })
    : null;
  const withheldCents = withheld?.amountCents ?? 0;
  const raisedCents = input.raiseExtraAsChange ? extraCents : 0;
  if (raisedCents + withheldCents > subTotalCents) {
    throw new DomainValidationError(
      "The extra raised as a change and the part withheld add up to more than the bill. An extra is either approved as a change or withheld, not both.",
      "withheldAmount",
    );
  }

  // Serializable: the look-alike and headroom checks read what other
  // approvals write. Two approvals on one package at once -- two tabs --
  // cannot both pass on the same headroom; the second is refused and retried.
  try {
    return await db.$transaction((tx) => approveInTransaction(tx), {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
    });
  } catch (error) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError
      && error.code === "P2034"
    ) {
      throw new DomainStaleVersionError(
        "Another bill on this commitment was saved at the same moment. Reload the inbox and approve again.",
      );
    }
    throw error;
  }

  async function approveInTransaction(
    tx: Prisma.TransactionClient,
  ): Promise<ApprovedInboxBill> {
    const entry = await undecidedInboxEntry(principal, input, tx);
    if (entry.version !== input.version) {
      throw new DomainStaleVersionError(
        undefined,
        input.version,
        entry.version,
      );
    }

    // Whatever the fields are now -- first read or corrected -- if they
    // still read as low confidence, the reviewer confirms them.
    const read = storedFields(entry);
    if (
      inboxConfidence(read).level === "LOW"
      && !input.acknowledged.lowConfidence
    ) {
      throw new DomainValidationError(
        "The read of this bill is low confidence. Check its fields against the document and confirm.",
        "acknowledged",
      );
    }

    // ---- attach it: a tradie's booking, or a supplier's commitment --------
    let recorded: {
      readonly billId: string;
      readonly type: "TRADIE_INVOICE" | "COMMITMENT_BILL";
      readonly scheduleId: string | null;
    };
    let headroom: { agreedCents: number; billedCents: number };
    let lookalike: { invoiceNumber: string | null } | null;
    const document = { name: entry.documentName, url: entry.documentUrl };

    if (entry.tradieId) {
      if (!input.scheduleId) {
        throw new DomainValidationError(
          "Choose the booking the bill is for.",
          "scheduleId",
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
      lookalike = await tx.tradieInvoice.findFirst({
        select: { invoiceNumber: true },
        where: {
          issuedDate,
          status: { notIn: [InvoiceStatus.VOIDED, InvoiceStatus.DELETED] },
          subTotal: decimal(subTotalCents),
          tradieId: entry.tradieId,
        },
      });
      headroom = await packageHeadroom(
        input.projectId,
        input.commitmentKey,
        parsed,
        tx,
      );
      checkLookalikeAndOverrun();
      const invoice = await recordTradieInvoice(
        principal,
        {
          document: document satisfies TradieInvoiceDocument,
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
      recorded = {
        billId: invoice.invoiceId,
        scheduleId: schedule.id,
        type: "TRADIE_INVOICE",
      };
    } else {
      const row = await commitmentRow(
        principal,
        { key: input.commitmentKey, projectId: input.projectId },
        tx,
        { create: true },
      );
      if (row.kind === CommitmentKind.TRADE) {
        throw new DomainValidationError(
          "A supplier's bill goes on a supplier order or a project cost, not a tradie's package.",
          "commitment",
        );
      }
      if (row.supplierId && row.supplierId !== entry.supplierId) {
        throw new DomainValidationError(
          "That order is with another supplier. A bill goes on the billing supplier's own order.",
          "commitment",
        );
      }
      lookalike = await tx.commitmentBill.findFirst({
        select: { invoiceNumber: true },
        where: {
          commitment: { supplierId: entry.supplierId },
          issuedDate,
          projectId: input.projectId,
          status: CommitmentBillStatus.APPROVED,
          subTotal: decimal(subTotalCents),
        },
      });
      headroom = await commitmentHeadroom(row.id, tx);
      checkLookalikeAndOverrun();
      const bill = await recordCommitmentBill(
        principal,
        {
          document,
          documentStoreId: ports.documentStoreId ?? null,
          dueDay: input.fields.dueDay,
          invoiceNumber,
          issuedDay: input.fields.issuedDay,
          key: input.commitmentKey,
          notes: input.fields.notes ?? null,
          projectId: input.projectId,
          subTotalCents,
          taxCents,
          // Checked above, against the part counted, not withheld or raised.
          confirmOverrun: true,
        },
        tx,
      );
      recorded = {
        billId: bill.billId,
        scheduleId: null,
        type: "COMMITMENT_BILL",
      };
    }

    function checkLookalikeAndOverrun() {
      if (lookalike && !input.acknowledged.possibleDuplicate) {
        throw new DomainValidationError(
          `This bill has the same amount and date as ${lookalike.invoiceNumber ?? "a recorded bill"} from this sender. Confirm it is a different bill.`,
          "acknowledged",
        );
      }
      const counted = subTotalCents - raisedCents - withheldCents;
      const left = headroom.agreedCents - headroom.billedCents;
      if (counted > left && !input.acknowledged.overCommitment) {
        throw new DomainValidationError(
          `This bill takes the commitment ${dollars(counted - Math.max(0, left))} over its agreed amount. Mark the extra lines and raise them as a change, withhold the part not agreed, hold the bill, or confirm the overrun.`,
          "acknowledged",
        );
      }
    }

    if (withheld) {
      await setBillWithheld(
        principal,
        {
          bill: { id: recorded.billId, type: recorded.type },
          projectId: input.projectId,
          withheld,
        },
        tx,
      );
    }

    await confirmEmailedTradieInvoice(
      principal,
      {
        inboxId: entry.id,
        projectId: input.projectId,
        recorded:
          recorded.type === "TRADIE_INVOICE"
            ? { invoiceId: recorded.billId }
            : { commitmentBillId: recorded.billId },
        version: input.version,
      },
      tx,
    );

    let extraChangeId: string | null = null;
    if (input.raiseExtraAsChange && extraCents > 0) {
      const row = await commitmentRow(
        principal,
        { key: input.commitmentKey, projectId: input.projectId },
        tx,
        { create: true },
      );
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
          version: row.version,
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
          billId: recorded.billId,
          billType: recorded.type,
          commitmentKey: input.commitmentKey,
          dueDate: input.fields.dueDay,
          extraCents,
          invoiceNumber,
          issuedDate: input.fields.issuedDay,
          lines: input.lines,
          scheduleId: recorded.scheduleId,
          subTotalCents,
          taxCents,
          withheld: withheld ?? undefined,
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
            withheld ? `Part withheld: ${withheld.reason}` : null,
          ]
            .filter(Boolean)
            .join("; ") || null,
        recordId: entry.id,
        recordType: "BILL_INBOX",
      },
      tx,
    );

    return {
      billId: recorded.billId,
      billType: recorded.type,
      commitmentKey: input.commitmentKey,
      extraCents,
      extraChangeId,
      projectId: input.projectId,
      withheldCents,
    };
  }
}

/**
 * Withhold part of a recorded bill, change how much, or release it (an
 * amount of 0). The withheld part is not billed, not due and not paid
 * (BILL-06); the bill's own figures stay as the sender invoiced them.
 * Always with a reason, always audited. Refused below what has already been
 * paid: money that went cannot be withheld.
 */
export async function setBillWithheld(
  principal: DomainPrincipal,
  input: {
    readonly projectId: string;
    readonly bill: {
      readonly type: "TRADIE_INVOICE" | "COMMITMENT_BILL";
      readonly id: string;
    };
    /** Amount 0 releases it; the reason says why. */
    readonly withheld: WithheldPortion;
  },
  db: DomainDb,
): Promise<{ readonly projectId: string }> {
  await authorizeProjectFinancials(principal, input.projectId, db);
  const select = {
    amountPaid: true,
    id: true,
    projectId: true,
    status: true,
    subTotal: true,
    total: true,
    totalTax: true,
    withheldAmount: true,
    withheldReason: true,
    withheldTax: true,
  } as const;
  const bill =
    input.bill.type === "TRADIE_INVOICE"
      ? await db.tradieInvoice.findUnique({
          select,
          where: { id: input.bill.id },
        })
      : await db.commitmentBill.findUnique({
          select,
          where: { id: input.bill.id },
        });
  if (!bill || bill.projectId !== input.projectId) {
    throw new DomainNotFoundError("That bill is not on this project.");
  }
  const status: string = bill.status;
  if (status === "VOIDED" || status === InvoiceStatus.DELETED) {
    throw new DomainTransitionError("This bill was voided.");
  }
  const release = input.withheld.amountCents === 0;
  const reason = requireText(
    input.withheld.reason,
    release
      ? "Say why the withheld part is released."
      : "Say why part of the bill is not approved.",
    "withheldReason",
  ).slice(0, 500);
  const checked = release
    ? { amountCents: 0, reason, taxCents: 0 }
    : checkWithheld(
        { ...input.withheld, reason },
        {
          subTotalCents: toCents(bill.subTotal),
          taxCents: toCents(bill.totalTax),
        },
      );
  const approvedInc =
    toCents(bill.total) - checked.amountCents - checked.taxCents;
  if (toCents(bill.amountPaid) > approvedInc) {
    throw new DomainValidationError(
      `More than the approved part has already been paid (${dollars(toCents(bill.amountPaid))} inc GST). Withhold less, or record the payment correctly first.`,
      "withheldAmount",
    );
  }
  const data = {
    withheldAmount: decimal(checked.amountCents),
    withheldAt: release ? null : new Date(),
    withheldById: release ? null : attributionUserId(principal),
    withheldReason: release ? null : reason,
    withheldTax: decimal(checked.taxCents),
  };
  if (input.bill.type === "TRADIE_INVOICE") {
    await db.tradieInvoice.update({ data, where: { id: bill.id } });
  } else {
    await db.commitmentBill.update({ data, where: { id: bill.id } });
  }
  await recordFinancialAudit(
    principal,
    {
      action: release ? "bill.withheld-released" : "bill.withheld",
      after: { amountCents: checked.amountCents, taxCents: checked.taxCents },
      before: {
        amountCents: toCents(bill.withheldAmount),
        reason: bill.withheldReason,
        taxCents: toCents(bill.withheldTax),
      },
      projectId: input.projectId,
      reason,
      recordId: bill.id,
      recordType: input.bill.type,
    },
    db,
  );
  return { projectId: input.projectId };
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
    /** The office saw the bill go past the agreed amount and records it. */
    readonly confirmOverrun?: boolean;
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
  if (!input.confirmOverrun) {
    const { agreedCents, billedCents } = await packageHeadroom(
      input.projectId,
      input.commitmentKey,
      parsed,
      db,
    );
    assertWithinAgreed(input.fields.subTotalCents, agreedCents - billedCents);
  }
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
