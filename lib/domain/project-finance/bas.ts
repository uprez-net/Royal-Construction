import type { BasAccountingBasis, BasCycle, BasDueRule } from "@prisma/client";

import { isNswBusinessDay } from "@/lib/dates/business-days";

import type { Cents } from "../tradies/billing-rules";
import { addDays, type DayKey } from "./calendar";
import type { CashEvent } from "./cash-model";
import { monthEnd, monthLabel, type MonthKey } from "./overheads";

// When this project's GST reaches the ATO (CF-10, "tax cash timing"). Pure.
//
// Only switched on once Finance has set the rule under Admin: the BAS cycle,
// cash or accruals, and which lodgement dates apply. Then each BAS period's
// GST on this project -- the GST the client paid on its claims less the GST
// paid on its bills, exactly as each source states it, never a flat rate --
// is one amount on the period's due date: paid to the ATO, or refunded.
//
// It is an allocation, not a transaction: the business lodges one BAS for
// every job, so a period already due is assumed lodged and paid on its due
// date rather than carried to today as overdue. The amounts are pure GST
// (ex GST 0), so the ex GST view is untouched and the inc GST view shows the
// GST leaving again.

export type BasSettings = {
  readonly cycle: BasCycle;
  readonly basis: BasAccountingBasis;
  readonly dueRule: BasDueRule;
};

export const BAS_ROW_KEY = "bas";

export type BasPeriod = {
  readonly firstMonth: MonthKey;
  readonly lastMonth: MonthKey;
  readonly dueDay: DayKey;
};

const pad = (value: number) => String(value).padStart(2, "0");

/** The BAS period a day falls in. Quarters follow the financial year. */
export function basPeriodOf(day: DayKey, cycle: BasCycle): BasPeriod {
  const year = Number(day.slice(0, 4));
  const month = Number(day.slice(5, 7));
  const first = cycle === "MONTHLY" ? month : month - ((month - 1) % 3);
  const last = cycle === "MONTHLY" ? month : first + 2;
  return {
    dueDay: "",
    firstMonth: `${year}-${pad(first)}`,
    lastMonth: `${year}-${pad(last)}`,
  };
}

/**
 * The day a BAS period is due, moved to the next business day when it falls
 * on a weekend or a public holiday, as the ATO allows.
 *
 * Monthly: the 21st of the next month. Quarterly, the ATO's own dates: 28
 * October, 28 February, 28 April, 28 July. Lodged through a tax agent: 25
 * November, 28 February, 26 May, 25 August.
 */
export function basDueDay(
  lastMonth: MonthKey,
  cycle: BasCycle,
  rule: BasDueRule,
): DayKey {
  const year = Number(lastMonth.slice(0, 4));
  const month = Number(lastMonth.slice(5, 7));
  let due: DayKey;
  if (cycle === "MONTHLY") {
    due = addDays(monthEnd(lastMonth), 21);
  } else {
    const agent = rule === "TAX_AGENT";
    switch (month) {
      case 9:
        due = agent ? `${year}-11-25` : `${year}-10-28`;
        break;
      case 12:
        due = `${year + 1}-02-28`;
        break;
      case 3:
        due = agent ? `${year}-05-26` : `${year}-04-28`;
        break;
      default:
        due = agent ? `${year}-08-25` : `${year}-07-28`;
    }
  }
  let guard = 0;
  while (!isNswBusinessDay(due) && guard < 10) {
    due = addDays(due, 1);
    guard += 1;
  }
  return due;
}

function periodName(period: BasPeriod, cycle: BasCycle): string {
  if (cycle === "MONTHLY") return `BAS ${monthLabel(period.firstMonth)}`;
  return `BAS ${monthLabel(period.firstMonth).slice(0, 3)}–${monthLabel(period.lastMonth)}`;
}

const dollars = (cents: Cents) =>
  `$${Math.round(Math.abs(cents) / 100).toLocaleString("en-AU")}`;

/**
 * The BAS amounts for this project's events. Events without a stated tax are
 * left out of the sum and counted in the assumption, so a missing tax is
 * never mistaken for no tax.
 */
export function basEvents(
  events: readonly CashEvent[],
  settings: BasSettings,
): CashEvent[] {
  type Bucket = {
    period: BasPeriod;
    collected: Cents;
    paid: Cents;
    unknown: number;
  };
  const buckets = new Map<string, Bucket>();
  for (const event of events) {
    if (event.group === "OVERHEAD" || event.group === "TAX") continue;
    const taxPoint =
      settings.basis === "ACCRUAL"
        ? (event.accrualDay ?? event.originalDay ?? event.day)
        : event.day;
    const period = basPeriodOf(taxPoint, settings.cycle);
    const bucket = buckets.get(period.firstMonth) ?? {
      collected: 0,
      paid: 0,
      period: {
        ...period,
        dueDay: basDueDay(period.lastMonth, settings.cycle, settings.dueRule),
      },
      unknown: 0,
    };
    if (event.taxCents === null) bucket.unknown += 1;
    else if (event.direction === "IN") bucket.collected += event.taxCents;
    else bucket.paid += event.taxCents;
    buckets.set(period.firstMonth, bucket);
  }

  return [...buckets.values()]
    .sort((a, b) => a.period.firstMonth.localeCompare(b.period.firstMonth))
    .flatMap((bucket) => {
      const net = bucket.collected - bucket.paid;
      if (net === 0) return [];
      const name = periodName(bucket.period, settings.cycle);
      return [
        {
          accrualDay: null,
          actual: false,
          assumption: `${name}: GST collected ${dollars(bucket.collected)} less GST paid ${dollars(bucket.paid)}, ${settings.basis === "CASH" ? "cash" : "accruals"} basis, due ${bucket.period.dueDay}. Assumed lodged and paid on its due date: the business lodges one BAS for every job.${bucket.unknown ? ` ${bucket.unknown} amount${bucket.unknown === 1 ? " states" : "s state"} no tax and ${bucket.unknown === 1 ? "is" : "are"} left out.` : ""}`,
          day: bucket.period.dueDay,
          direction: net > 0 ? ("OUT" as const) : ("IN" as const),
          exCents: 0,
          group: "TAX" as const,
          id: `bas:${bucket.period.firstMonth}`,
          label: `${name} ${net > 0 ? "GST to pay" : "GST refund"}`,
          originalDay: null,
          rowKey: BAS_ROW_KEY,
          source: {
            commitmentKey: null,
            id: bucket.period.firstMonth,
            stage: null,
            type: "BAS" as const,
          },
          status: "ALLOCATED" as const,
          taxCents: Math.abs(net),
        },
      ];
    });
}
