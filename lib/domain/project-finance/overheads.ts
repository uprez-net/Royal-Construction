import type { Cents } from "../tradies/billing-rules";
import { addDays, type DayKey } from "./calendar";
import type { CashEvent } from "./cash-model";

// Company overheads, shared onto a project (CF-11). Pure.
//
// The method Finance chose: the company's overheads for a month -- rent,
// vehicles, insurance, office wages, entered under Admin as a monthly figure
// with its source -- are shared across the projects under construction that
// month, in proportion to their contract values. A project is under
// construction from its start date to its estimated end date, as recorded on
// each project; its contract value is the one recorded on it. The same rule
// for every project, so the shares of a month add up to the pool.
//
// An allocation is never a project's own transaction: it is labelled as one,
// it never counts in the cash position today, and the Financials section only
// includes it when the overheads switch is on.

export type MonthKey = string; // "YYYY-MM"

export type OverheadRateInput = {
  /** The month it applies from, until the next rate. */
  readonly fromMonth: MonthKey;
  readonly monthlyCents: Cents;
  readonly source: string;
};

export type OverheadProjectInput = {
  readonly projectId: string;
  readonly startDay: DayKey;
  readonly endDay: DayKey;
  readonly contractCents: Cents;
};

export type OverheadMonth = {
  readonly month: MonthKey;
  /** The company's overheads that month, and where the figure comes from. */
  readonly poolCents: Cents;
  readonly source: string;
  /** This project's contract value, and every live project's that month. */
  readonly projectContractCents: Cents;
  readonly poolContractCents: Cents;
  readonly projectCount: number;
  readonly allocatedCents: Cents;
};

export function monthOf(day: DayKey): MonthKey {
  return day.slice(0, 7);
}

function nextMonth(month: MonthKey): MonthKey {
  const [year, value] = month.split("-").map(Number);
  return value === 12
    ? `${year + 1}-01`
    : `${year}-${String(value + 1).padStart(2, "0")}`;
}

/** The last day of a month. */
export function monthEnd(month: MonthKey): DayKey {
  return addDays(`${nextMonth(month)}-01`, -1);
}

function overlaps(project: OverheadProjectInput, month: MonthKey): boolean {
  return monthOf(project.startDay) <= month && monthOf(project.endDay) >= month;
}

/**
 * One project's share of the pool, month by month, from its start month to
 * its end month. A month before the first rate has no pool and is left out,
 * as is a month with no contract value to share by.
 */
export function overheadMonths(input: {
  readonly projectId: string;
  readonly rates: readonly OverheadRateInput[];
  readonly projects: readonly OverheadProjectInput[];
}): OverheadMonth[] {
  const project = input.projects.find((p) => p.projectId === input.projectId);
  if (!project || project.contractCents <= 0) return [];
  const rates = [...input.rates].sort((a, b) =>
    a.fromMonth.localeCompare(b.fromMonth),
  );
  if (rates.length === 0) return [];
  const months: OverheadMonth[] = [];
  const last = monthOf(project.endDay);
  // Bounded: a mistyped end date a century out must not spin.
  let guard = 0;
  for (
    let month = monthOf(project.startDay);
    month <= last && guard < 240;
    month = nextMonth(month), guard += 1
  ) {
    const rate = rates.filter((r) => r.fromMonth <= month).at(-1);
    if (!rate || rate.monthlyCents <= 0) continue;
    const live = input.projects.filter(
      (p) => p.contractCents > 0 && overlaps(p, month),
    );
    const poolContractCents = live.reduce((t, p) => t + p.contractCents, 0);
    if (poolContractCents <= 0) continue;
    months.push({
      allocatedCents: Math.round(
        (rate.monthlyCents * project.contractCents) / poolContractCents,
      ),
      month,
      poolCents: rate.monthlyCents,
      poolContractCents,
      projectContractCents: project.contractCents,
      projectCount: live.length,
      source: rate.source,
    });
  }
  return months;
}

const MONTH_NAMES = [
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

export function monthLabel(month: MonthKey): string {
  const [year, value] = month.split("-").map(Number);
  return `${MONTH_NAMES[value - 1]} ${year}`;
}

const dollars = (cents: Cents) =>
  `$${Math.round(cents / 100).toLocaleString("en-AU")}`;

export const OVERHEAD_ROW_KEY = "overheads";

/** Each month's share as a cash event on the month's last day. */
export function overheadEvents(months: readonly OverheadMonth[]): CashEvent[] {
  return months.map((m) => ({
    actual: false,
    assumption: `Company overheads for ${monthLabel(m.month)}: ${dollars(m.poolCents)} (${m.source}), shared by contract value. This project's ${dollars(m.projectContractCents)} of ${dollars(m.poolContractCents)} across ${m.projectCount} project${m.projectCount === 1 ? "" : "s"} under construction.`,
    day: monthEnd(m.month),
    direction: "OUT",
    exCents: m.allocatedCents,
    group: "OVERHEAD",
    id: `overhead:${m.month}`,
    label: `Overheads ${monthLabel(m.month)} (allocated)`,
    originalDay: null,
    rowKey: OVERHEAD_ROW_KEY,
    source: {
      commitmentKey: null,
      id: m.month,
      stage: null,
      type: "OVERHEAD",
    },
    status: "ALLOCATED",
    // Overheads are entered ex GST; the GST on them is the company's, claimed
    // on its own BAS, not this project's.
    taxCents: 0,
  }));
}
