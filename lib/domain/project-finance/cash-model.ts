import { FinancialPeriod, type ProjectStage } from "@prisma/client";

import type { Cents } from "../tradies/billing-rules";
import {
  addDays,
  nextPeriodStart,
  periodEnd,
  periodStart,
  type DayKey,
} from "./calendar";
import {
  paidExGst,
  proportion,
  type CommitmentBillInput,
  type CommitmentFigures,
  type CommitmentInput,
} from "./commitment-rules";
import type { ExpectedCredit } from "./cash-in-schedule";
import type { StageForecast } from "./forecast-dates";

// The dated money view. Pure. Every amount that will move -- or has moved --
// through the project is one event, with a status that says how sure it is,
// a day, and the record it came from. The period table, the chart, the
// summary figures and the integrity checks are all sums of this one event
// list, which is what makes them reconcile (CALC-02): a value appears exactly
// once, and a bill that replaces a planned payment consumes the plan rather
// than adding to it (commitment-rules.ts).
//
// Something expected in the past that has not happened -- a claim past its
// due date, a bill nobody paid -- has not moved any money. It is carried to
// the as-of day as OVERDUE, with the day it was meant for kept beside it, so
// the history columns show only what actually happened.

export type CashGroup =
  | "CLIENT"
  | "TRADE"
  | "MATERIALS"
  | "PROJECT"
  /** Company overheads shared onto the project: only with the switch on. */
  | "OVERHEAD"
  /** GST to or from the ATO, once Finance has set the BAS rule. */
  | "TAX";
export type CashDirection = "IN" | "OUT";
export type CashStatus =
  /** Money actually received from the client. */
  | "RECEIVED"
  /** Money actually paid out. */
  | "PAID"
  /** A client claim raised, waiting for payment. */
  | "CLAIMED"
  /** An approved bill, waiting for payment. */
  | "DUE"
  /** A claim or bill past its due date. */
  | "OVERDUE"
  /** Client money expected when a stage completes. */
  | "FORECAST"
  /** A commitment's unbilled amount on its planned date. */
  | "PLANNED"
  /**
   * A company-level figure shared onto the project -- overheads, BAS -- on
   * its own date. Never actual, never carried to today.
   */
  | "ALLOCATED";

export type CashSourceType =
  | "CLAIM"
  | "RECEIPT"
  | "STAGE"
  | "VARIATION"
  | "TRADIE_INVOICE"
  | "COMMITMENT_BILL"
  | "PLAN"
  | "OVERHEAD"
  | "BAS";

export type CashEvent = {
  readonly id: string;
  readonly rowKey: string;
  readonly group: CashGroup;
  readonly direction: CashDirection;
  /** Where it sits in the forecast. */
  readonly day: DayKey;
  /** Its own date, when that is in the past and it has been carried to today. */
  readonly originalDay: DayKey | null;
  /**
   * The day its claim or bill was issued, where it has one: when its GST
   * falls on an accruals basis BAS.
   */
  readonly accrualDay?: DayKey | null;
  readonly exCents: Cents;
  /** Null when its source does not state the tax. */
  readonly taxCents: Cents | null;
  readonly status: CashStatus;
  readonly actual: boolean;
  readonly label: string;
  readonly source: {
    readonly type: CashSourceType;
    readonly id: string;
    readonly commitmentKey: string | null;
    readonly stage: ProjectStage | null;
  };
  /** Said when a date or amount is assumed rather than recorded. */
  readonly assumption: string | null;
};

export type CashRow = {
  readonly key: string;
  readonly group: CashGroup;
  readonly label: string;
  readonly commitmentKey: string | null;
  readonly stage: ProjectStage | null;
};

export type StageClaimInput = {
  readonly stage: ProjectStage;
  readonly label: string;
  /** The contract's amount for the stage, ex GST, or null when unknown. */
  readonly contractExCents: Cents | null;
  readonly contractTaxCents: Cents | null;
  readonly percentage: number | null;
  /** The amount is the contract's own; false is the default NSW schedule. */
  readonly fromContract: boolean;
  /** The build sequence's progress on the stage: shown, never a cash date. */
  readonly forecast: StageForecast;
  /** When the office expects the stage's money (cash-in-schedule.ts). */
  readonly expected: ExpectedCredit;
  readonly claim: {
    readonly id: string;
    readonly invoiceNumber: string | null;
    readonly issuedDay: DayKey;
    readonly dueDay: DayKey;
    readonly subTotalCents: Cents;
    readonly taxCents: Cents;
    readonly totalCents: Cents;
    readonly paidCents: Cents;
    readonly paidDay: DayKey | null;
    readonly status: string;
  } | null;
  readonly receipts: readonly {
    readonly id: string;
    readonly amountCents: Cents;
    readonly day: DayKey;
    readonly reference: string | null;
  }[];
};

export type VariationReceiptInput = {
  readonly id: string;
  readonly label: string;
  readonly exCents: Cents;
  readonly taxCents: Cents | null;
  readonly approvedDay: DayKey;
  readonly invoiced: boolean;
  readonly dueDay: DayKey | null;
  readonly paidCents: Cents;
  readonly paidDay: DayKey | null;
};

const dateLabel = (day: DayKey) => {
  const [, month, date] = day.split("-").map(Number);
  const months = [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
  ];
  return `${date} ${months[month - 1]}`;
};

/**
 * The day money that has moved is shown on when its source records no
 * payment date: the day it was due, but never after today -- money that has
 * already moved cannot sit in the future.
 */
function undatedPaymentDay(due: DayKey, asOf: DayKey): DayKey {
  return due > asOf ? asOf : due;
}

const STAGE_NAMES: Record<ProjectStage, string> = {
  Deposit: "Deposit",
  Final: "Final claim",
  Frame: "Frame",
  Interior_Fit_Out: "Interior fit-out",
  Lockup: "Lock-up",
  Slab: "Slab",
};

/** "2 months after Slab", "on onboarding": how an expected date is counted. */
export function expectedRule(expected: ExpectedCredit): string {
  if (expected.after === null) {
    return expected.months === 0
      ? "on onboarding"
      : `${expected.months} month${expected.months === 1 ? "" : "s"} after onboarding`;
  }
  return `${expected.months} month${expected.months === 1 ? "" : "s"} after ${STAGE_NAMES[expected.after]}`;
}

/** Carry an unsettled event dated before today to today. */
function settleDay(
  day: DayKey,
  asOf: DayKey,
): { day: DayKey; originalDay: DayKey | null } {
  return day < asOf
    ? { day: asOf, originalDay: day }
    : { day, originalDay: null };
}

/** Client money: the six stage claims, and chargeable variations. */
export function clientEvents(
  stages: readonly StageClaimInput[],
  variations: readonly VariationReceiptInput[],
  asOf: DayKey,
): { rows: CashRow[]; events: CashEvent[] } {
  const rows: CashRow[] = [];
  const events: CashEvent[] = [];

  for (const stage of stages) {
    const rowKey = `stage:${stage.stage}`;
    const exCents = stage.claim?.subTotalCents ?? stage.contractExCents;
    if (exCents === null || exCents <= 0) continue;
    const taxCents = stage.claim
      ? stage.claim.taxCents
      : stage.contractTaxCents;
    const incCents = exCents + (taxCents ?? 0);
    rows.push({
      commitmentKey: null,
      group: "CLIENT",
      key: rowKey,
      label: stage.label,
      stage: stage.stage,
    });
    const source = (type: CashSourceType, id: string) => ({
      commitmentKey: null,
      id,
      stage: stage.stage,
      type,
    });
    const exOf = (inc: Cents) => proportion(exCents, inc, incCents);
    const taxOf = (inc: Cents) =>
      taxCents === null ? null : inc - proportion(exCents, inc, incCents);

    // Received: Xero's payment once its claim records one; until then the
    // credits typed in by hand. Never both, so nothing is counted twice.
    // A credit typed with a day still to come is money the office has been
    // told is on its way: it takes its share off the stage's forecast and
    // sits on its own day, but it is not money in the bank until that day.
    let receivedInc = 0;
    if (stage.claim && stage.claim.paidCents > 0) {
      receivedInc = stage.claim.paidCents;
      // Xero gives a date only once the claim is fully paid.
      const day =
        stage.claim.paidDay ?? undatedPaymentDay(stage.claim.dueDay, asOf);
      events.push({
        actual: true,
        assumption: stage.claim.paidDay
          ? null
          : "Xero records the payment but not its date: shown on the due date, or today if that is later.",
        day,
        direction: "IN",
        exCents: exOf(receivedInc),
        group: "CLIENT",
        accrualDay: stage.claim.issuedDay,
        id: `claim-paid:${stage.claim.id}`,
        label: `${stage.claim.invoiceNumber ?? "Claim"} · received`,
        originalDay: null,
        rowKey,
        source: source("CLAIM", stage.claim.id),
        status: "RECEIVED",
        taxCents: taxOf(receivedInc),
      });
    } else {
      for (const receipt of stage.receipts) {
        receivedInc += receipt.amountCents;
        const upcoming = receipt.day > asOf;
        events.push({
          actual: !upcoming,
          assumption: upcoming
            ? `Credit date entered by hand (${dateLabel(receipt.day)}): not received yet.`
            : null,
          day: receipt.day,
          direction: "IN",
          exCents: exOf(receipt.amountCents),
          group: "CLIENT",
          id: `receipt:${receipt.id}`,
          label: upcoming
            ? `Credit due ${dateLabel(receipt.day)}${receipt.reference ? ` · ${receipt.reference}` : ""} · entered by hand`
            : `Credited${receipt.reference ? ` ${receipt.reference}` : ""} · recorded by hand`,
          originalDay: null,
          rowKey,
          source: source("RECEIPT", receipt.id),
          status: upcoming ? "FORECAST" : "RECEIVED",
          taxCents: taxOf(receipt.amountCents),
        });
      }
    }

    const remainingInc = incCents - receivedInc;
    if (remainingInc <= 0) continue;
    if (stage.claim) {
      const placed = settleDay(stage.claim.dueDay, asOf);
      events.push({
        actual: false,
        assumption: null,
        ...placed,
        direction: "IN",
        exCents: exOf(remainingInc),
        group: "CLIENT",
        accrualDay: stage.claim.issuedDay,
        id: `claim-due:${stage.claim.id}`,
        label: `${stage.claim.invoiceNumber ?? "Claim"} · due ${dateLabel(stage.claim.dueDay)}`,
        rowKey,
        source: source("CLAIM", stage.claim.id),
        status: placed.originalDay ? "OVERDUE" : "CLAIMED",
        taxCents: taxOf(remainingInc),
      });
    } else {
      // Before its claim is raised, the stage's money is expected on the
      // office's credit schedule; one already past is carried to today.
      const target = stage.expected.day;
      const placed = settleDay(target, asOf);
      events.push({
        actual: false,
        assumption: `Expected ${dateLabel(target)} on the credit schedule (${expectedRule(stage.expected)}).`,
        ...placed,
        direction: "IN",
        exCents: exOf(remainingInc),
        group: "CLIENT",
        id: `stage:${stage.stage}`,
        label: `${stage.label} · expected ${dateLabel(target)}`,
        rowKey,
        source: source("STAGE", stage.stage),
        status: "FORECAST",
        taxCents: taxOf(remainingInc),
      });
    }
  }

  for (const variation of variations) {
    const rowKey = `variation:${variation.id}`;
    const incCents = variation.exCents + (variation.taxCents ?? 0);
    if (incCents <= 0) continue;
    rows.push({
      commitmentKey: null,
      group: "CLIENT",
      key: rowKey,
      label: variation.label,
      stage: null,
    });
    const source = {
      commitmentKey: null,
      id: variation.id,
      stage: null,
      type: "VARIATION" as const,
    };
    const exOf = (inc: Cents) => proportion(variation.exCents, inc, incCents);
    const taxOf = (inc: Cents) =>
      variation.taxCents === null ? null : inc - exOf(inc);
    if (variation.paidCents > 0) {
      events.push({
        actual: true,
        assumption: variation.paidDay
          ? null
          : "Paid in Xero; the payment date is not recorded. Shown on the due date, or today if that is later.",
        day:
          variation.paidDay
          ?? undatedPaymentDay(variation.dueDay ?? variation.approvedDay, asOf),
        direction: "IN",
        exCents: exOf(variation.paidCents),
        group: "CLIENT",
        id: `variation-paid:${variation.id}`,
        label: `${variation.label} · received`,
        originalDay: null,
        rowKey,
        source,
        status: "RECEIVED",
        taxCents: taxOf(variation.paidCents),
      });
    }
    const remaining = incCents - variation.paidCents;
    if (remaining > 0) {
      const target = variation.dueDay ?? variation.approvedDay;
      const placed = settleDay(target, asOf);
      events.push({
        actual: false,
        assumption: variation.dueDay
          ? null
          : "Not invoiced yet: dated on its approval.",
        ...placed,
        direction: "IN",
        exCents: exOf(remaining),
        group: "CLIENT",
        id: `variation:${variation.id}`,
        label: `${variation.label} · ${variation.invoiced ? "invoiced" : "approved"}`,
        rowKey,
        source,
        status: placed.originalDay
          ? "OVERDUE"
          : variation.invoiced
            ? "CLAIMED"
            : "FORECAST",
        taxCents: taxOf(remaining),
      });
    }
  }
  return { events, rows };
}

export function commitmentGroup(input: CommitmentInput): CashGroup {
  if (input.kind === "TRADE") return "TRADE";
  if (input.kind === "SUPPLIER") return "MATERIALS";
  return "PROJECT";
}

/**
 * Money out through recorded bills: what was paid, on its day, and what is
 * still owed, on its due date.
 */
export function billEvents(
  bills: readonly CommitmentBillInput[],
  where: {
    readonly group: CashGroup;
    readonly rowKey: string;
    readonly commitmentKey: string | null;
    readonly asOf: DayKey;
  },
): CashEvent[] {
  const { group, rowKey, asOf } = where;
  const events: CashEvent[] = [];
  for (const bill of bills) {
    const billType =
      bill.type === "TRADIE_INVOICE" ? "TRADIE_INVOICE" : "COMMITMENT_BILL";
    const source = {
      commitmentKey: where.commitmentKey,
      id: bill.id,
      stage: null,
      type: billType,
    } as const;
    const number = bill.invoiceNumber ?? "Bill";
    const paidEx = paidExGst(bill);
    if (bill.paidCents > 0) {
      const day =
        bill.paidDay ?? undatedPaymentDay(bill.dueDay ?? bill.issuedDay, asOf);
      events.push({
        actual: true,
        assumption: bill.paidDay
          ? null
          : "Payment recorded without its date: shown on the due date, or today if that is later.",
        day,
        direction: "OUT",
        exCents: paidEx,
        group,
        accrualDay: bill.issuedDay,
        id: `paid:${bill.id}`,
        label: `${number} · paid`,
        originalDay: null,
        rowKey,
        source,
        status: "PAID",
        taxCents: bill.paidCents - paidEx,
      });
    }
    const unpaidInc = bill.totalCents - bill.paidCents;
    if (unpaidInc > 0) {
      const due = bill.dueDay ?? bill.issuedDay;
      const placed = settleDay(due, asOf);
      const unpaidEx = bill.subTotalCents - paidEx;
      events.push({
        actual: false,
        assumption: bill.dueDay
          ? null
          : "No due date on the bill: shown on its issue date.",
        ...placed,
        direction: "OUT",
        exCents: unpaidEx,
        group,
        accrualDay: bill.issuedDay,
        id: `due:${bill.id}`,
        label: `${number} · due ${dateLabel(due)}`,
        rowKey,
        source,
        status: placed.originalDay ? "OVERDUE" : "DUE",
        taxCents: unpaidInc - unpaidEx,
      });
    }
  }
  return events;
}

/** Money out through one commitment: its bills, then its remaining plan. */
export function commitmentEvents(
  input: CommitmentInput,
  figures: CommitmentFigures,
  label: string,
  asOf: DayKey,
): CashEvent[] {
  const group = commitmentGroup(input);
  const rowKey = `commitment:${input.key}`;
  const events: CashEvent[] = billEvents(input.bills, {
    asOf,
    commitmentKey: input.key,
    group,
    rowKey,
  });
  for (const line of figures.plan) {
    if (line.remainingCents <= 0) continue;
    const placed = settleDay(line.day, asOf);
    events.push({
      actual: false,
      assumption: placed.originalDay
        ? `Planned for ${dateLabel(line.day)}, not billed yet: shown as expected now.`
        : line.source === "PLANNED"
          ? null
          : "No payment plan: the booking's unbilled price on the day it ends.",
      ...placed,
      direction: "OUT",
      exCents: line.remainingCents,
      group,
      id: `plan:${input.key}:${line.id}`,
      label: `${line.description} · ${label}`,
      rowKey,
      source: {
        commitmentKey: input.key,
        id: line.planId ?? line.id,
        stage: null,
        type: "PLAN",
      },
      status: "PLANNED",
      taxCents: line.remainingTaxCents,
    });
  }
  return events;
}

// ---------------------------------------------------------------------------
// The grid
// ---------------------------------------------------------------------------

export type CashColumn = {
  readonly key: string;
  readonly kind: "EARLIER" | "PERIOD" | "LATER";
  /** First and last day it covers; open-ended for EARLIER and LATER. */
  readonly start: DayKey | null;
  readonly end: DayKey | null;
  readonly containsAsOf: boolean;
};

export type CashCell = {
  readonly exCents: Cents;
  readonly incCents: Cents;
  /** Some amount in it has no stated tax; its inc figure counts that as 0. */
  readonly taxUnknown: boolean;
  /** The least settled status among its events. */
  readonly status: CashStatus;
  readonly eventIds: readonly string[];
};

export type CashTotals = {
  readonly inEx: Cents;
  readonly inInc: Cents;
  readonly outEx: Cents;
  readonly outInc: Cents;
  readonly netEx: Cents;
  readonly netInc: Cents;
  /** Null before the opening balance's date. */
  readonly balanceEx: Cents | null;
  readonly balanceInc: Cents | null;
};

export type CashOpening = {
  readonly cents: Cents;
  readonly day: DayKey;
  readonly source: string | null;
};

export type CashGrid = {
  readonly period: FinancialPeriod;
  readonly columns: readonly CashColumn[];
  readonly asOfColumn: number;
  readonly rows: readonly (CashRow & {
    readonly cells: readonly (CashCell | null)[];
    readonly totalEx: Cents;
    readonly totalInc: Cents;
  })[];
  readonly totals: readonly CashTotals[];
};

const STATUS_RANK: Record<CashStatus, number> = {
  OVERDUE: 6,
  DUE: 5,
  CLAIMED: 4,
  PLANNED: 3,
  FORECAST: 2,
  PAID: 1,
  RECEIVED: 1,
  ALLOCATED: 0,
};

const MAX_PERIODS: Record<FinancialPeriod, number> = {
  MONTHLY: 48,
  WEEKLY: 104,
};

/** Whether an event counts in a balance that starts from `opening`. */
function inBalance(event: CashEvent, opening: CashOpening | null): boolean {
  return !opening || !event.actual || event.day > opening.day;
}

export function buildCashGrid(input: {
  readonly events: readonly CashEvent[];
  readonly rows: readonly CashRow[];
  readonly period: FinancialPeriod;
  readonly asOf: DayKey;
  readonly horizonWeeks: number;
  readonly firstDay: DayKey;
  readonly opening: CashOpening | null;
}): CashGrid {
  const { period, asOf } = input;
  const horizonEnd = addDays(asOf, input.horizonWeeks * 7);
  // Never later than today: a job that has not started still shows today's
  // period, and the horizon always has a period to end on.
  const earliest = [input.firstDay, asOf, ...input.events.map((e) => e.day)]
    .concat(input.opening ? [input.opening.day] : [])
    .sort()[0];

  const starts: DayKey[] = [];
  for (
    let start = periodStart(earliest, period);
    start <= horizonEnd;
    start = nextPeriodStart(start, period)
  ) {
    starts.push(start);
  }
  // A long job keeps its most recent periods; what is older folds into one
  // "Earlier" column, which still adds into the running balance.
  const kept = starts.slice(-MAX_PERIODS[period]);
  const hasEarlier = kept.length < starts.length;
  const lastDay = periodEnd(kept.at(-1)!, period);
  const hasLater = input.events.some((event) => event.day > lastDay);

  const columns: CashColumn[] = [
    ...(hasEarlier
      ? [
          {
            containsAsOf: asOf < kept[0],
            end: addDays(kept[0], -1),
            key: "earlier",
            kind: "EARLIER" as const,
            start: null,
          },
        ]
      : []),
    ...kept.map((start) => {
      const end = periodEnd(start, period);
      return {
        containsAsOf: asOf >= start && asOf <= end,
        end,
        key: start,
        kind: "PERIOD" as const,
        start,
      };
    }),
    ...(hasLater
      ? [
          {
            containsAsOf: false,
            end: null,
            key: "later",
            kind: "LATER" as const,
            start: addDays(lastDay, 1),
          },
        ]
      : []),
  ];

  const columnOf = (day: DayKey): number => {
    if (hasEarlier && day < kept[0]) return 0;
    if (day > lastDay) return columns.length - 1;
    const start = periodStart(day, period);
    return columns.findIndex((column) => column.key === start);
  };

  type Mutable = {
    exCents: number;
    incCents: number;
    taxUnknown: boolean;
    status: CashStatus;
    eventIds: string[];
  };
  const cellsByRow = new Map<string, (Mutable | null)[]>(
    input.rows.map((row) => [row.key, columns.map(() => null)]),
  );
  const sums = columns.map(() => ({
    balanceInEx: 0,
    balanceInInc: 0,
    balanceOutEx: 0,
    balanceOutInc: 0,
    inEx: 0,
    inInc: 0,
    outEx: 0,
    outInc: 0,
  }));

  for (const event of input.events) {
    const index = columnOf(event.day);
    const cells = cellsByRow.get(event.rowKey);
    if (index < 0 || !cells) continue;
    const inc = event.exCents + (event.taxCents ?? 0);
    const cell = (cells[index] ??= {
      eventIds: [],
      exCents: 0,
      incCents: 0,
      status: event.status,
      taxUnknown: false,
    });
    cell.exCents += event.exCents;
    cell.incCents += inc;
    cell.taxUnknown ||= event.taxCents === null;
    cell.eventIds.push(event.id);
    if (STATUS_RANK[event.status] > STATUS_RANK[cell.status]) {
      cell.status = event.status;
    }
    const sum = sums[index];
    const counted = inBalance(event, input.opening);
    if (event.direction === "IN") {
      sum.inEx += event.exCents;
      sum.inInc += inc;
      if (counted) {
        sum.balanceInEx += event.exCents;
        sum.balanceInInc += inc;
      }
    } else {
      sum.outEx += event.exCents;
      sum.outInc += inc;
      if (counted) {
        sum.balanceOutEx += event.exCents;
        sum.balanceOutInc += inc;
      }
    }
  }

  const base = input.opening?.cents ?? 0;
  let runEx = base;
  let runInc = base;
  const totals: CashTotals[] = columns.map((column, index) => {
    const sum = sums[index];
    runEx += sum.balanceInEx - sum.balanceOutEx;
    runInc += sum.balanceInInc - sum.balanceOutInc;
    const beforeOpening =
      input.opening !== null
      && column.end !== null
      && column.end < input.opening.day;
    return {
      balanceEx: beforeOpening ? null : runEx,
      balanceInc: beforeOpening ? null : runInc,
      inEx: sum.inEx,
      inInc: sum.inInc,
      netEx: sum.inEx - sum.outEx,
      netInc: sum.inInc - sum.outInc,
      outEx: sum.outEx,
      outInc: sum.outInc,
    };
  });

  const rows = input.rows.map((row) => {
    const cells = (cellsByRow.get(row.key) ?? []) as (CashCell | null)[];
    return {
      ...row,
      cells,
      totalEx: cells.reduce((total, cell) => total + (cell?.exCents ?? 0), 0),
      totalInc: cells.reduce((total, cell) => total + (cell?.incCents ?? 0), 0),
    };
  });

  return {
    asOfColumn: Math.max(
      0,
      columns.findIndex((column) => column.containsAsOf),
    ),
    columns,
    period,
    rows,
    totals,
  };
}

export type LowestPoint = {
  readonly basis: "EX_GST" | "INC_GST";
  readonly cents: Cents;
  readonly column: number;
  readonly fundingGapCents: Cents;
  /** Periods from today to the low point whose net movement is negative. */
  readonly contributingColumns: readonly number[];
  /** The largest payments in those periods. */
  readonly contributingEventIds: readonly string[];
};

/** The lowest running balance from the as-of period to the horizon. */
export function lowestPoint(
  grid: CashGrid,
  events: readonly CashEvent[],
  basis: "EX_GST" | "INC_GST",
): LowestPoint | null {
  let low: { cents: number; column: number } | null = null;
  grid.columns.forEach((column, index) => {
    if (index < grid.asOfColumn || column.kind === "LATER") return;
    const balance =
      basis === "EX_GST"
        ? grid.totals[index].balanceEx
        : grid.totals[index].balanceInc;
    if (balance === null) return;
    if (!low || balance < low.cents) low = { cents: balance, column: index };
  });
  if (!low) return null;
  const { cents, column } = low as { cents: number; column: number };
  // What drove the balance down: the periods with a negative net movement
  // since it last stood at or above zero -- which can be before today, when
  // the job is already short.
  const balanceAt = (index: number) =>
    basis === "EX_GST"
      ? grid.totals[index].balanceEx
      : grid.totals[index].balanceInc;
  let from = Math.min(grid.asOfColumn, column);
  while (from > 0 && (balanceAt(from - 1) ?? 0) < 0) from -= 1;
  const contributingColumns: number[] = [];
  for (let index = from; index <= column; index++) {
    const net =
      basis === "EX_GST" ? grid.totals[index].netEx : grid.totals[index].netInc;
    if (net < 0) contributingColumns.push(index);
  }
  const inColumns = new Set(
    contributingColumns.flatMap((index) =>
      grid.rows.flatMap((row) => row.cells[index]?.eventIds ?? []),
    ),
  );
  const contributingEventIds = events
    .filter((event) => event.direction === "OUT" && inColumns.has(event.id))
    .sort((a, b) => b.exCents - a.exCents)
    .slice(0, 6)
    .map((event) => event.id);
  return {
    basis,
    cents,
    column,
    contributingColumns,
    contributingEventIds,
    fundingGapCents: cents < 0 ? -cents : 0,
  };
}

export type CashPosition = {
  /** BANK: from a recorded opening balance. NET: actual money in less out. */
  readonly kind: "BANK" | "NET";
  readonly cents: Cents;
  readonly exCents: Cents;
  readonly opening: CashOpening | null;
  /**
   * Some money counted has no stated tax: `cents` counts it ex GST, so it is
   * not wholly an inc GST figure.
   */
  readonly taxUnknown: boolean;
};

/** Actual money only, to the end of the as-of day. Inc GST: it is cash. */
export function cashToday(
  events: readonly CashEvent[],
  asOf: DayKey,
  opening: CashOpening | null,
): CashPosition {
  let inc = opening?.cents ?? 0;
  let ex = opening?.cents ?? 0;
  let taxUnknown = false;
  for (const event of events) {
    if (!event.actual || event.day > asOf || !inBalance(event, opening)) {
      continue;
    }
    const sign = event.direction === "IN" ? 1 : -1;
    inc += sign * (event.exCents + (event.taxCents ?? 0));
    ex += sign * event.exCents;
    taxUnknown ||= event.taxCents === null;
  }
  return {
    cents: inc,
    exCents: ex,
    kind: opening ? "BANK" : "NET",
    opening,
    taxUnknown,
  };
}
