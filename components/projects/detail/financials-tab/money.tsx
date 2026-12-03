import { cn } from "@/lib/utils";

// How the Financials section writes money and days. Amounts arrive as whole
// cents from the overview; the screen never computes a figure of its own,
// only formats one (SUM-06).

const MONEY = new Intl.NumberFormat("en-AU", {
  currency: "AUD",
  maximumFractionDigits: 2,
  minimumFractionDigits: 2,
  style: "currency",
});

const WHOLE = new Intl.NumberFormat("en-AU", {
  currency: "AUD",
  maximumFractionDigits: 0,
  style: "currency",
});

/** To the cent: a bill is checked against the supplier's own figure. */
export function formatCents(cents: number): string {
  return MONEY.format(cents / 100);
}

/** To the dollar, for summary figures. A negative is "-$1,200". */
export function formatDollars(cents: number): string {
  return WHOLE.format(Math.round(cents / 100));
}

/** "+$151.00" / "−$100.00", with a real minus sign. */
export function formatSignedCents(cents: number): string {
  const sign = cents > 0 ? "+" : cents < 0 ? "−" : "";
  return `${sign}${formatCents(Math.abs(cents))}`;
}

/** A grid cell: "12.4k", "850", "−3.1k". The exact value is in its label. */
export function compactCents(cents: number): string {
  const dollars = Math.abs(cents) / 100;
  const sign = cents < 0 ? "−" : "";
  if (dollars >= 1_000_000)
    return `${sign}${(dollars / 1_000_000).toFixed(2)}m`;
  if (dollars >= 1000) return `${sign}${(dollars / 1000).toFixed(1)}k`;
  return `${sign}${Math.round(dollars)}`;
}

const MONTHS = [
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

/** "26 Nov" from a "YYYY-MM-DD" project day. */
export function formatDay(day: string | null | undefined): string {
  if (!day) return "—";
  const [, month, date] = day.split("-").map(Number);
  return `${date} ${MONTHS[month - 1]}`;
}

/** "26 Nov 2026" from a "YYYY-MM-DD" project day. */
export function formatLongDay(day: string | null | undefined): string {
  if (!day) return "—";
  const [year, month, date] = day.split("-").map(Number);
  return `${date} ${MONTHS[month - 1]} ${year}`;
}

/** "Nov 2026" from a month's first day. */
export function formatMonth(day: string): string {
  const [year, month] = day.split("-").map(Number);
  return `${MONTHS[month - 1]} ${year}`;
}

/** Dollars typed into a field, as whole cents; null when it is not a number. */
export function parseCents(value: string): number | null {
  if (value.trim() === "") return null;
  const parsed = Number(value.replace(/[$,\s]/g, ""));
  return Number.isFinite(parsed) ? Math.round(parsed * 100) : null;
}

/**
 * Something typed that is not an amount. Empty is not: an empty field is
 * left blank on purpose.
 */
export function isBadAmount(value: string): boolean {
  return value.trim() !== "" && parseCents(value) === null;
}

/** Cents as the text a money field starts with. */
export function centsInput(cents: number | null | undefined): string {
  return cents === null || cents === undefined ? "" : (cents / 100).toFixed(2);
}

/** A money figure: mono, tabular, tinted only when told to. */
export function Money({
  cents,
  className,
  signed = false,
  whole = false,
}: {
  cents: number;
  className?: string;
  signed?: boolean;
  whole?: boolean;
}) {
  return (
    <span className={cn("font-mono tabular-nums", className)}>
      {signed
        ? formatSignedCents(cents)
        : whole
          ? formatDollars(cents)
          : formatCents(cents)}
    </span>
  );
}
