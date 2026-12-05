import type {
  CommitmentChangeCategory,
  CommitmentChangeStatus,
  CommitmentKind,
  CommitmentSource,
  SupplyMode,
} from "@prisma/client";

import type { Cents, PriceBasis } from "../tradies/billing-rules";
import type { DayKey } from "./calendar";

// What a commitment is worth, and where its money is up to. Pure: the loader
// in `overview.ts` assembles the rows and this decides every figure, so the
// register, the detail panel, the cash forecast and the summary all read one
// answer. Every amount is whole cents, ex GST, unless it says otherwise.
//
//   agreed      = base + approved changes
//   billed      = the approved part of counted bills attached to it: a bill
//                 less what the office withheld from it (BILL-06)
//   paid        = what those bills record as paid
//   left to bill = agreed - billed (negative is over-billed, and stays visible)
//   earned      = work done or goods delivered, never inferred from a bill
//                 for a trade (see `earned` below)
//
// The future plan is either the office's dated planned payments, or -- for a
// trade package with none -- each booking's unbilled price on the day the
// booking ends. A bill consumes the office's plan in date order, but only
// plan entries that existed when the bill was recorded: a plan written after
// a bill already describes what is left, and must not be eaten by it.

export type CommitmentBillInput = {
  readonly id: string;
  readonly type: "TRADIE_INVOICE" | "COMMITMENT_BILL";
  readonly invoiceNumber: string | null;
  readonly source: "MANUAL" | "XERO";
  readonly bookingId: string | null;
  readonly issuedDay: DayKey;
  readonly dueDay: DayKey | null;
  /** ISO: when it was recorded here, for consuming the plan. */
  readonly recordedAt: string;
  /**
   * The approved part: what the bill charges less what is withheld from it.
   * Every figure and cash event counts these, never the invoiced amounts.
   */
  readonly subTotalCents: Cents;
  readonly taxCents: Cents;
  readonly totalCents: Cents;
  /** As the sender invoiced it, ex GST. */
  readonly invoicedSubTotalCents: Cents;
  /** The part not approved, ex GST and its GST, and why. */
  readonly withheldCents: Cents;
  readonly withheldTaxCents: Cents;
  readonly withheldReason: string | null;
  /** Inc GST, as paid. */
  readonly paidCents: Cents;
  readonly paidDay: DayKey | null;
  readonly paymentReference: string | null;
  readonly documentUrl: string | null;
  readonly documentName: string | null;
};

export type CommitmentBookingInput = {
  readonly id: string;
  readonly milestoneId: string | null;
  readonly milestoneName: string | null;
  readonly status: string;
  /** The booking's work is finished: it, or its activity, is complete. */
  readonly completed: boolean;
  readonly agreedCents: Cents;
  readonly gstCents: Cents;
  readonly priceBasis: PriceBasis;
  readonly gstStated: boolean;
  readonly startDay: DayKey;
  readonly endDay: DayKey;
  readonly invoicedCents: Cents;
};

export type CommitmentChangeInput = {
  readonly id: string;
  readonly category: CommitmentChangeCategory;
  readonly amountCents: Cents;
  readonly taxCents: Cents;
  readonly status: CommitmentChangeStatus;
  readonly reason: string;
  readonly evidenceUrl: string | null;
  readonly evidenceName: string | null;
  readonly variationId: string | null;
  readonly createdAt: string;
  readonly decidedAt: string | null;
  readonly version: number;
};

export type PlannedPaymentInput = {
  readonly id: string;
  readonly amountCents: Cents;
  readonly expectedDay: DayKey;
  readonly description: string;
  readonly createdAt: string;
  readonly version: number;
};

export type CommitmentInput = {
  /** Stable across reads: the stored row's source key, or its id. */
  readonly key: string;
  readonly rowId: string | null;
  readonly version: number | null;
  readonly kind: CommitmentKind;
  readonly source: CommitmentSource;
  readonly supplyMode: SupplyMode | null;
  readonly tradieId: string | null;
  readonly tradieName: string | null;
  readonly trade: string | null;
  readonly supplierName: string | null;
  readonly supplierEmail: string | null;
  readonly description: string;
  readonly terms: string | null;
  /** The base amount in force: typed, or from its source. */
  readonly baseCents: Cents;
  /** False when nothing has given the base yet (an HBCF premium not entered). */
  readonly baseKnown: boolean;
  /** Null when the source does not say what tax the base carries. */
  readonly baseTaxCents: Cents | null;
  /** What the source document gives, when a typed figure replaces it. */
  readonly sourceBaseCents: Cents | null;
  readonly baseReason: string | null;
  readonly earnedOverrideCents: Cents | null;
  readonly earnedOverrideReason: string | null;
  readonly allocations: readonly { milestoneId: string; cents: Cents }[];
  readonly bookings: readonly CommitmentBookingInput[];
  readonly bills: readonly CommitmentBillInput[];
  readonly changes: readonly CommitmentChangeInput[];
  readonly plans: readonly PlannedPaymentInput[];
  /** Linked materials delivered or installed, or null when none are linked. */
  readonly deliveredMaterialCents: Cents | null;
  readonly sourceFileId: string | null;
  readonly cancelled: boolean;
};

export type EarnedBasis =
  | "OVERRIDE"
  | "COMPLETED_WORK"
  | "DELIVERED_MATERIALS"
  | "BILLED";

export type PlanLine = {
  readonly id: string;
  /** The office's dated plan, or the booking it was read from. */
  readonly source: "PLANNED" | "BOOKING" | "CHANGES";
  readonly planId: string | null;
  readonly version: number | null;
  readonly description: string;
  readonly day: DayKey;
  readonly amountCents: Cents;
  readonly consumedCents: Cents;
  readonly remainingCents: Cents;
  /** Tax on the remaining amount, where its source states it. */
  readonly remainingTaxCents: Cents | null;
};

export type CommitmentFlagCode =
  | "OVER_BILLED"
  | "UNDATED"
  | "PLAN_EXCEEDS"
  | "EARNED_NOT_BILLED"
  | "BILLED_AHEAD"
  | "PENDING_CHANGE"
  | "PRICE_MISSING"
  | "GST_ASSUMED"
  | "SUPPLY_MODE_NOT_SET"
  | "AMOUNT_MISSING"
  | "WITHHELD";

export type CommitmentFlag = {
  readonly code: CommitmentFlagCode;
  readonly label: string;
  readonly tone: "danger" | "warning" | "info";
  readonly cents: Cents | null;
};

export type CommitmentFigures = {
  readonly baseCents: Cents;
  readonly approvedChangesCents: Cents;
  readonly pendingChangesCents: Cents;
  readonly agreedCents: Cents;
  readonly agreedTaxCents: Cents | null;
  readonly billedCents: Cents;
  readonly billedTaxCents: Cents;
  /** Inc GST. */
  readonly paidCents: Cents;
  readonly paidExCents: Cents;
  readonly leftToBillCents: Cents;
  readonly earnedCents: Cents;
  readonly earnedBasis: EarnedBasis;
  readonly plan: readonly PlanLine[];
  readonly plannedRemainingCents: Cents;
  /** Agreed less billed less the remaining plan: money with no date. */
  readonly undatedCents: Cents;
  /** What the job will cost through it: the larger of agreed and billed. */
  readonly forecastCostCents: Cents;
  readonly nextCashOut: { readonly day: DayKey; readonly cents: Cents } | null;
  readonly flags: readonly CommitmentFlag[];
};

const sum = <T>(items: readonly T[], value: (item: T) => number) =>
  items.reduce((total, item) => total + value(item), 0);

/** `part` of `whole`'s `amount`, in whole cents. */
export function proportion(amount: Cents, part: Cents, whole: Cents): Cents {
  if (whole === 0) return 0;
  return Math.round((amount * part) / whole);
}

/** The approved part of a bill, ex GST: what it charges less what is withheld. */
export function approvedExCents(bill: {
  readonly subTotalCents: Cents;
  readonly withheldCents: Cents;
}): Cents {
  return bill.subTotalCents - bill.withheldCents;
}

/** The ex GST share of an inc GST payment against a bill. */
export function paidExGst(bill: CommitmentBillInput): Cents {
  if (bill.totalCents <= 0) return bill.paidCents;
  return Math.min(
    bill.subTotalCents,
    proportion(bill.subTotalCents, bill.paidCents, bill.totalCents),
  );
}

function earnedOf(input: CommitmentInput, billedCents: Cents) {
  if (input.earnedOverrideCents !== null) {
    return { basis: "OVERRIDE" as const, cents: input.earnedOverrideCents };
  }
  // A tradie entered by hand has no bookings to finish: like a supplier, the
  // work is taken as done as it is billed.
  if (input.kind === "TRADE" && input.source === "BOOKINGS") {
    // The first finished portion of work is worth what was invoiced for it;
    // a finished booking with no invoice yet is worth its agreed price, which
    // is what "work done, bill pending" means. Unfinished work earns nothing
    // here, however much has been billed for it.
    return {
      basis: "COMPLETED_WORK" as const,
      cents: sum(
        input.bookings.filter((booking) => booking.completed),
        (booking) =>
          booking.invoicedCents > 0
            ? booking.invoicedCents
            : booking.agreedCents,
      ),
    };
  }
  // Delivered materials are a supplier order's measure of goods received; a
  // tradie's work is not, so a linked material never stands in for it.
  if (input.deliveredMaterialCents !== null && input.kind !== "TRADE") {
    return {
      basis: "DELIVERED_MATERIALS" as const,
      cents: input.deliveredMaterialCents,
    };
  }
  return { basis: "BILLED" as const, cents: billedCents };
}

function planLines(
  input: CommitmentInput,
  agreedCents: Cents,
  billedCents: Cents,
): PlanLine[] {
  const explicit = [...input.plans].sort(
    (a, b) =>
      a.expectedDay.localeCompare(b.expectedDay)
      || a.createdAt.localeCompare(b.createdAt),
  );
  if (explicit.length > 0) {
    const remaining = new Map(
      explicit.map((plan) => [plan.id, plan.amountCents]),
    );
    const bills = [...input.bills].sort((a, b) =>
      a.recordedAt.localeCompare(b.recordedAt),
    );
    for (const bill of bills) {
      let left = bill.subTotalCents;
      for (const plan of explicit) {
        if (left <= 0) break;
        if (plan.createdAt > bill.recordedAt) continue;
        const open = remaining.get(plan.id) ?? 0;
        const take = Math.min(open, left);
        remaining.set(plan.id, open - take);
        left -= take;
      }
    }
    const taxRate =
      input.baseTaxCents !== null && input.baseCents > 0
        ? input.baseTaxCents / input.baseCents
        : null;
    return explicit.map((plan) => {
      const open = remaining.get(plan.id) ?? 0;
      return {
        amountCents: plan.amountCents,
        consumedCents: plan.amountCents - open,
        day: plan.expectedDay,
        description: plan.description,
        id: plan.id,
        planId: plan.id,
        remainingCents: open,
        remainingTaxCents: taxRate === null ? null : Math.round(open * taxRate),
        source: "PLANNED",
        version: plan.version,
      };
    });
  }

  if (input.kind !== "TRADE") return [];

  // No plan typed: each booking's unbilled price falls on the day it ends.
  // A tradie often bills one claim across several bookings -- claim 1 covers
  // the frames and part of the roof -- so what a bill charged beyond its own
  // booking's price is taken off the bookings that end after it, in date
  // order, exactly as a bill consumes a typed plan. Without it the roof would
  // be forecast at its full price and the money counted twice. An excess is
  // never taken off a booking that ended before its own: that work's claim
  // is still to come.
  let excess = 0;
  const lines: PlanLine[] = [];
  for (const booking of [...input.bookings].sort((a, b) =>
    a.endDay.localeCompare(b.endDay),
  )) {
    const unbilled = Math.max(0, booking.agreedCents - booking.invoicedCents);
    const taken = Math.min(excess, unbilled);
    excess -= taken;
    excess += Math.max(0, booking.invoicedCents - booking.agreedCents);
    const open = unbilled - taken;
    if (open <= 0) continue;
    lines.push({
      amountCents: booking.agreedCents,
      consumedCents: booking.agreedCents - open,
      day: booking.endDay,
      description: booking.milestoneName
        ? `${booking.milestoneName} (from the booking)`
        : "From the booking",
      id: `booking:${booking.id}`,
      planId: null,
      remainingCents: open,
      remainingTaxCents:
        booking.agreedCents > 0
          ? proportion(booking.gstCents, open, booking.agreedCents)
          : null,
      source: "BOOKING" as const,
      version: null,
    });
  }
  const covered = sum(lines, (line) => line.remainingCents);
  const extra = agreedCents - billedCents - covered;
  // What is left of `extra` once any excess no later booking absorbed is put
  // back is the approved changes' net effect.
  if (extra + excess < 0) {
    // Approved reductions take the bookings' unbilled prices down, the last
    // one first: a $1,000 booking less a $200 reduction is $800 to come.
    let reduce = -(extra + excess);
    for (let index = lines.length - 1; index >= 0 && reduce > 0; index--) {
      const line = lines[index];
      const cut = Math.min(reduce, line.remainingCents);
      reduce -= cut;
      const open = line.remainingCents - cut;
      lines[index] = {
        ...line,
        consumedCents: line.amountCents - open,
        remainingCents: open,
        remainingTaxCents:
          line.remainingTaxCents === null || line.remainingCents === 0
            ? line.remainingTaxCents
            : proportion(line.remainingTaxCents, open, line.remainingCents),
      };
    }
  }
  // Approved changes beyond the bookings' own prices land with the last one,
  // carrying the tax the changes state on the part still unbilled.
  const lastDay = [...input.bookings]
    .map((b) => b.endDay)
    .sort()
    .at(-1);
  if (extra > 0 && lastDay) {
    const approved = input.changes.filter((c) => c.status === "APPROVED");
    const changesCents = sum(approved, (c) => c.amountCents);
    const changesTaxCents = sum(approved, (c) => c.taxCents);
    lines.push({
      amountCents: extra,
      consumedCents: 0,
      day: lastDay,
      description: "Approved changes (with the last booking)",
      id: "changes",
      planId: null,
      remainingCents: extra,
      remainingTaxCents:
        changesCents > 0
          ? proportion(changesTaxCents, extra, changesCents)
          : null,
      source: "CHANGES",
      version: null,
    });
  }
  return lines
    .filter((line) => line.remainingCents > 0)
    .sort((a, b) => a.day.localeCompare(b.day));
}

const dollars = (cents: Cents) =>
  `$${Math.round(Math.abs(cents) / 100).toLocaleString("en-AU")}`;

export function commitmentFigures(input: CommitmentInput): CommitmentFigures {
  const approved = input.changes.filter((c) => c.status === "APPROVED");
  const pending = input.changes.filter((c) => c.status === "PENDING");
  const approvedChangesCents = sum(approved, (c) => c.amountCents);
  const agreedCents = input.baseCents + approvedChangesCents;
  const agreedTaxCents =
    input.baseTaxCents === null
      ? null
      : input.baseTaxCents + sum(approved, (c) => c.taxCents);
  const billedCents = sum(input.bills, (b) => b.subTotalCents);
  const billedTaxCents = sum(input.bills, (b) => b.taxCents);
  const paidCents = sum(input.bills, (b) => b.paidCents);
  const paidExCents = sum(input.bills, paidExGst);
  const earned = earnedOf(input, billedCents);
  const plan = planLines(input, agreedCents, billedCents);
  const plannedRemainingCents = sum(plan, (line) => line.remainingCents);
  const leftToBillCents = agreedCents - billedCents;
  const undatedCents = Math.max(0, leftToBillCents) - plannedRemainingCents;

  const flags: CommitmentFlag[] = [];
  if (billedCents > agreedCents) {
    flags.push({
      cents: billedCents - agreedCents,
      code: "OVER_BILLED",
      label: `Billed ${dollars(billedCents - agreedCents)} over agreed`,
      tone: "danger",
    });
  }
  if (undatedCents > 0) {
    flags.push({
      cents: undatedCents,
      code: "UNDATED",
      label: `${dollars(undatedCents)} not dated`,
      tone: "danger",
    });
  } else if (undatedCents < 0 && billedCents <= agreedCents) {
    flags.push({
      cents: -undatedCents,
      code: "PLAN_EXCEEDS",
      label: `Plan ${dollars(-undatedCents)} over what is left to bill`,
      tone: "warning",
    });
  }
  if (earned.cents > billedCents) {
    flags.push({
      cents: earned.cents - billedCents,
      code: "EARNED_NOT_BILLED",
      label: "Work done, bill pending",
      tone: "info",
    });
  } else if (billedCents > earned.cents) {
    flags.push({
      cents: billedCents - earned.cents,
      code: "BILLED_AHEAD",
      label: "Billed ahead of work",
      tone: "warning",
    });
  }
  if (pending.length > 0) {
    flags.push({
      cents: sum(pending, (c) => c.amountCents),
      code: "PENDING_CHANGE",
      label: `${pending.length} change${pending.length === 1 ? "" : "s"} awaiting approval`,
      tone: "warning",
    });
  }
  if (input.bookings.some((b) => b.priceBasis === "NONE")) {
    flags.push({
      cents: null,
      code: "PRICE_MISSING",
      label: "A booking has no price",
      tone: "danger",
    });
  }
  if (input.bookings.some((b) => !b.gstStated)) {
    flags.push({
      cents: null,
      code: "GST_ASSUMED",
      label: "Quote GST not stated",
      tone: "info",
    });
  }
  if (!input.baseKnown) {
    flags.push({
      cents: null,
      code: "AMOUNT_MISSING",
      label: "Amount not entered",
      tone: "danger",
    });
  }
  const withheldCents = sum(input.bills, (b) => b.withheldCents);
  if (withheldCents > 0) {
    flags.push({
      cents: withheldCents,
      code: "WITHHELD",
      label: `${dollars(withheldCents)} of a bill withheld`,
      tone: "warning",
    });
  }
  if (input.kind === "TRADE" && input.supplyMode === null) {
    flags.push({
      cents: null,
      code: "SUPPLY_MODE_NOT_SET",
      label: "Supply mode not set",
      tone: "info",
    });
  }

  const outs: { day: DayKey; cents: Cents }[] = [
    ...input.bills
      .filter((bill) => bill.totalCents > bill.paidCents)
      .map((bill) => ({
        cents: bill.subTotalCents - paidExGst(bill),
        day: bill.dueDay ?? bill.issuedDay,
      })),
    ...plan
      .filter((line) => line.remainingCents > 0)
      .map((line) => ({ cents: line.remainingCents, day: line.day })),
  ].sort((a, b) => a.day.localeCompare(b.day));

  return {
    agreedCents,
    agreedTaxCents,
    approvedChangesCents,
    baseCents: input.baseCents,
    billedCents,
    billedTaxCents,
    earnedBasis: earned.basis,
    earnedCents: earned.cents,
    flags,
    forecastCostCents: Math.max(agreedCents, billedCents),
    leftToBillCents,
    nextCashOut: outs[0] ?? null,
    paidCents,
    paidExCents,
    pendingChangesCents: sum(pending, (c) => c.amountCents),
    plan,
    plannedRemainingCents,
    undatedCents,
  };
}
