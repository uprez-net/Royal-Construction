"use client";

import type { ProjectFinanceOverview } from "@/lib/domain/project-finance/overview";
import { cn } from "@/lib/utils";

import { compactCents, formatDollars } from "./money";

// Cash in, cash out and the running balance across the forecast, as an SVG
// drawn from the same grid the period table shows (CF-01). Every column is a
// focusable button with its exact figures as its name, so the values are
// reachable without a mouse and without reading the bars.

const W = 1000;
const H = 220;
const LEFT = 56;
const RIGHT = 8;
const TOP = 12;
const BOTTOM = 26;

export function CashChart({
  overview,
  incGst,
  columnName,
  selectedColumn,
  onSelectColumn,
}: {
  overview: ProjectFinanceOverview;
  incGst: boolean;
  columnName: (index: number) => string;
  selectedColumn: number | null;
  onSelectColumn: (index: number) => void;
}) {
  const { grid } = overview.cash;
  const n = grid.columns.length;
  const ins = grid.totals.map((t) => (incGst ? t.inInc : t.inEx));
  const outs = grid.totals.map((t) => (incGst ? t.outInc : t.outEx));
  const balances = grid.totals.map((t) =>
    incGst ? t.balanceInc : t.balanceEx,
  );
  const known = balances.filter((b): b is number => b !== null);
  const hi = Math.max(1, ...ins, ...known);
  const lo = Math.min(-1, ...known, ...outs.map((o) => -o));
  const y = (value: number) =>
    TOP + ((hi - value) / (hi - lo)) * (H - TOP - BOTTOM);
  const band = (W - LEFT - RIGHT) / Math.max(1, n);
  const x = (index: number) => LEFT + index * band;
  const barWidth = Math.max(2, band / 2 - 3);
  const labelEvery = Math.max(1, Math.ceil(n / 18));

  const points = balances
    .map((balance, index) =>
      balance === null ? null : `${x(index) + band / 2},${y(balance)}`,
    )
    .filter(Boolean)
    .join(" ");
  const asOfX = x(grid.asOfColumn) + band / 2;
  const lowest = incGst ? overview.kpis.lowest.inc : overview.kpis.lowest.ex;

  return (
    <figure className="space-y-2">
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="block h-auto w-full"
        role="group"
        aria-label={`Cash in, cash out and running balance by ${grid.period === "MONTHLY" ? "month" : "week"}, ${incGst ? "inc" : "ex"} GST. Each period is a button; its figures are in its name and in the table below.`}
      >
        {[hi, 0, lo].map((value) => (
          <g key={value}>
            <line
              x1={LEFT}
              x2={W - RIGHT}
              y1={y(value)}
              y2={y(value)}
              className={
                value === 0 ? "stroke-muted-foreground" : "stroke-border"
              }
              strokeWidth={1}
            />
            <text
              x={LEFT - 6}
              y={y(value) + 4}
              textAnchor="end"
              className="fill-muted-foreground text-[10px]"
            >
              {compactCents(value)}
            </text>
          </g>
        ))}
        {grid.columns.map((column, index) => {
          const balance = balances[index];
          const negative = balance !== null && balance < 0;
          const name = `${columnName(index)}: in ${formatDollars(ins[index])}, out ${formatDollars(outs[index])}${balance === null ? "" : `, balance ${formatDollars(balance)}`}${negative ? " (below zero)" : ""}`;
          return (
            <g
              key={column.key}
              role="button"
              tabIndex={0}
              aria-label={name}
              aria-pressed={selectedColumn === index}
              onClick={() => onSelectColumn(index)}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  onSelectColumn(index);
                }
              }}
              className="cursor-pointer outline-none [&:focus-visible>rect.hit]:stroke-ring"
            >
              <title>{name}</title>
              <rect
                className={cn(
                  "hit fill-transparent",
                  selectedColumn === index && "fill-royal-gold-light",
                )}
                x={x(index)}
                y={TOP}
                width={band}
                height={H - TOP - BOTTOM}
                strokeWidth={2}
              />
              <rect
                x={x(index) + band / 2 - barWidth}
                y={y(ins[index])}
                width={barWidth}
                height={Math.max(0, y(0) - y(ins[index]))}
                className="fill-success"
                opacity={column.kind === "PERIOD" ? 0.85 : 0.45}
              />
              <rect
                x={x(index) + band / 2}
                y={y(0)}
                width={barWidth}
                height={Math.max(0, y(-outs[index]) - y(0))}
                className="fill-muted-foreground"
                opacity={column.kind === "PERIOD" ? 0.6 : 0.3}
              />
              {index % labelEvery === 0 ? (
                <text
                  x={x(index) + band / 2}
                  y={H - 8}
                  textAnchor="middle"
                  className="fill-muted-foreground text-[9.5px]"
                >
                  {columnName(index).replace("w/c ", "")}
                </text>
              ) : null}
            </g>
          );
        })}
        <polyline
          points={points}
          fill="none"
          className="stroke-royal-gold"
          strokeWidth={2.5}
          pointerEvents="none"
        />
        {balances.map((balance, index) =>
          balance === null ? null : (
            <circle
              key={index}
              cx={x(index) + band / 2}
              cy={y(balance)}
              r={balance < 0 ? 4.5 : 2.5}
              className={balance < 0 ? "fill-destructive" : "fill-royal-gold"}
              pointerEvents="none"
            />
          ),
        )}
        <line
          x1={asOfX}
          x2={asOfX}
          y1={TOP}
          y2={H - BOTTOM}
          className="stroke-royal-gold-ink"
          strokeDasharray="4 3"
          pointerEvents="none"
        />
        <text
          x={asOfX + 4}
          y={TOP + 9}
          className="fill-royal-gold-ink-text text-[10px] font-semibold"
          pointerEvents="none"
        >
          today
        </text>
        {lowest && lowest.cents < 0 ? (
          <text
            x={x(lowest.column) + band / 2}
            y={y(lowest.cents) + 16}
            textAnchor="middle"
            className="fill-destructive-ink text-[10px] font-semibold"
            pointerEvents="none"
          >
            low {compactCents(lowest.cents)}
          </text>
        ) : null}
      </svg>
      <figcaption className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <Key className="bg-success">Cash in</Key>
        <Key className="bg-muted-foreground/60">Cash out</Key>
        <Key className="bg-royal-gold">Running balance</Key>
        <Key className="bg-destructive">Below zero</Key>
        <span>Dashed line: today. Select a period to see what is in it.</span>
      </figcaption>
    </figure>
  );
}

function Key({ className, children }: { className: string; children: string }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <i
        aria-hidden="true"
        className={cn("inline-block h-2.5 w-3.5 rounded-sm", className)}
      />
      {children}
    </span>
  );
}
