import { FinancialPeriod } from "@prisma/client";

// Calendar days for the cash forecast, in the project's time zone.
//
// A day is a "YYYY-MM-DD" string. Every date the forecast reads -- a due date
// stored at UTC midnight, a milestone completed at 4pm Sydney -- is brought to
// the project's calendar day once, here, and all arithmetic after that is on
// whole days. Two dates that are the same day on site are then the same key,
// whatever instant they were written at.

export type DayKey = string;

/** The business's time zone, for a project whose settings name none. */
export const DEFAULT_TIME_ZONE = "Australia/Sydney";

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    // en-CA formats as YYYY-MM-DD.
    formatter = new Intl.DateTimeFormat("en-CA", {
      day: "2-digit",
      month: "2-digit",
      timeZone,
      year: "numeric",
    });
    formatters.set(timeZone, formatter);
  }
  return formatter;
}

/** The project's calendar day an instant falls on, or null for no date. */
export function dayKey(
  value: Date | string | null | undefined,
  timeZone: string,
): DayKey | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return formatterFor(timeZone).format(date);
}

function utc(day: DayKey): Date {
  return new Date(`${day}T00:00:00.000Z`);
}

function key(date: Date): DayKey {
  return date.toISOString().slice(0, 10);
}

export function addDays(day: DayKey, days: number): DayKey {
  const date = utc(day);
  date.setUTCDate(date.getUTCDate() + days);
  return key(date);
}

export function laterDay(a: DayKey, b: DayKey): DayKey {
  return a >= b ? a : b;
}

/** Whole days from `from` to `to`; negative when `to` is earlier. */
export function daysBetween(from: DayKey, to: DayKey): number {
  return Math.round((utc(to).getTime() - utc(from).getTime()) / 86_400_000);
}

/** The first day of the period a day is in: Monday, or the 1st. */
export function periodStart(day: DayKey, period: FinancialPeriod): DayKey {
  if (period === FinancialPeriod.MONTHLY) return `${day.slice(0, 7)}-01`;
  const date = utc(day);
  const weekday = (date.getUTCDay() + 6) % 7; // Monday 0 … Sunday 6
  return addDays(day, -weekday);
}

/** The first day of the period after the one starting on `start`. */
export function nextPeriodStart(
  start: DayKey,
  period: FinancialPeriod,
): DayKey {
  if (period === FinancialPeriod.WEEKLY) return addDays(start, 7);
  const date = utc(start);
  date.setUTCMonth(date.getUTCMonth() + 1, 1);
  return key(date);
}

/** The last day of the period starting on `start`. */
export function periodEnd(start: DayKey, period: FinancialPeriod): DayKey {
  return addDays(nextPeriodStart(start, period), -1);
}

/**
 * The same day `months` calendar months later, held to the last day of a
 * shorter month: 31 January plus one month is 28 (or 29) February.
 */
export function addMonths(day: DayKey, months: number): DayKey {
  const [year, month, date] = day.split("-").map(Number);
  const first = new Date(Date.UTC(year, month - 1 + months, 1));
  const lastOfMonth = new Date(
    Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0),
  ).getUTCDate();
  first.setUTCDate(Math.min(date, lastOfMonth));
  return key(first);
}
