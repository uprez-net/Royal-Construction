"use client";

import {
  AlertTriangle,
  CheckCircle2,
  Download,
  Settings2,
  X,
} from "lucide-react";
import { Fragment, useMemo, useState } from "react";

import { SectionCard } from "@/components/common/section-card";
import { StatusPill } from "@/components/common/status-pill";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import {
  TABLE_CELL_CLASS,
  TABLE_HEAD_CELL_CLASS,
  TABLE_HEAD_ROW_CLASS,
  TABLE_ROW_CLASS,
} from "@/components/ui/table-styles";
import {
  recordClientReceiptAction,
  updateClientReceiptAction,
  updateFinancialSettingsAction,
  voidClientReceiptAction,
} from "@/lib/data/project-finance";
import type {
  CashEvent,
  CashGroup,
} from "@/lib/domain/project-finance/cash-model";
import type { FinanceStage } from "@/lib/domain/project-finance/overview";
import { cn } from "@/lib/utils";

import { CashChart } from "./cash-chart";
import {
  CASH_STATUS_LABELS,
  CASH_STATUS_TONES,
  columnName as nameOfColumn,
  useFinance,
  type FinanceView,
} from "./finance-context";
import {
  ActionDialog,
  MoneyField,
  ReasonDialog,
  TextField,
} from "./finance-dialogs";
import {
  centsInput,
  compactCents,
  formatCents,
  formatDay,
  formatDollars,
  parseCents,
} from "./money";

const GROUP_LABELS: Record<CashGroup, string> = {
  CLIENT: "Cash in · client claims and variations",
  MATERIALS: "Cash out · supplier orders (paid direct)",
  PROJECT: "Cash out · project costs",
  TRADE: "Cash out · trades",
  OVERHEAD: "Cash out · company overheads (allocated)",
  TAX: "GST to or from the ATO (BAS, allocated)",
};
const GROUP_ORDER: readonly CashGroup[] = [
  "CLIENT",
  "TRADE",
  "MATERIALS",
  "PROJECT",
  "OVERHEAD",
  "TAX",
];

const CELL_TONE: Record<CashEvent["status"], string> = {
  CLAIMED: "bg-info-light text-info-ink",
  DUE: "bg-warning-light text-warning-ink",
  FORECAST:
    "border border-dashed border-success text-success-ink bg-success-light/50",
  OVERDUE: "bg-destructive-light text-destructive-ink font-semibold",
  PAID: "bg-foreground/75 text-background",
  PLANNED:
    "border border-dashed border-muted-foreground/60 text-muted-foreground",
  RECEIVED: "bg-success text-white",
  ALLOCATED:
    "border border-dotted border-muted-foreground/60 bg-muted text-muted-foreground",
};

type Selection = { readonly column: number; readonly rowKey: string | null };

export function CashFlowView() {
  const {
    overview,
    incGst,
    setIncGst,
    showOverheads,
    setShowOverheads,
    projectId,
  } = useFinance();
  const overheads = overview.company.overheads;
  const bas = overview.company.bas;
  const exportHref = `/api/projects/${encodeURIComponent(projectId)}/financials/export?gst=${incGst ? "inc" : "ex"}${showOverheads ? "&overheads=1" : ""}`;
  const [selection, setSelection] = useState<Selection | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const columnName = (index: number) => nameOfColumn(overview, index);
  const unknownTax = overview.cash.events.filter(
    (e) => e.taxCents === null,
  ).length;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <div
          role="radiogroup"
          aria-label="Amounts"
          className="inline-flex rounded-lg bg-muted p-[3px]"
        >
          {[false, true].map((inc) => (
            <button
              key={String(inc)}
              type="button"
              role="radio"
              aria-checked={incGst === inc}
              onClick={() => setIncGst(inc)}
              className={cn(
                "min-h-9 rounded-md px-3 text-[12.5px] font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-ring",
                incGst === inc
                  ? "bg-royal-gold-light text-royal-gold-ink-text"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              {inc ? "Inc GST" : "Ex GST"}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-2">
          <Switch
            id="finance-overheads"
            checked={showOverheads}
            disabled={!overheads.configured}
            onCheckedChange={setShowOverheads}
            aria-describedby="finance-overheads-hint"
          />
          <Label
            htmlFor="finance-overheads"
            className="text-[12.5px] text-muted-foreground"
          >
            Company overheads
          </Label>
          <span
            id="finance-overheads-hint"
            className="text-xs text-muted-foreground"
          >
            {overheads.configured
              ? `Shared from the company's monthly overheads by contract value: ${formatDollars(overheads.totalCents)} over the build. An allocation, not a project payment.`
              : "Not configured: set the company's monthly overheads under Admin, Company finance."}
          </span>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="ml-auto"
          onClick={() => setSettingsOpen(true)}
        >
          <Settings2 className="size-4" aria-hidden="true" />
          Forecast settings
        </Button>
        <Button type="button" variant="outline" size="sm" asChild>
          <a href={exportHref} download>
            <Download className="size-4" aria-hidden="true" />
            Export monthly (Excel)
          </a>
        </Button>
      </div>
      {incGst ? (
        <p className="text-xs text-muted-foreground">
          Inc GST uses the tax each quote, contract and bill states; nothing is
          worked out at a flat rate.
          {unknownTax
            ? ` ${unknownTax} amount${unknownTax === 1 ? " states" : "s state"} no tax and ${unknownTax === 1 ? "is" : "are"} shown without any. `
            : " "}
          {bas
            ? `GST reaches the ATO on each BAS due date (${bas.cycle === "MONTHLY" ? "monthly" : "quarterly"}, ${bas.basis === "CASH" ? "cash" : "accruals"} basis, ${bas.dueRule === "TAX_AGENT" ? "tax agent" : "ATO"} dates), shown as an allocation in its own row.`
            : "When GST is paid to the ATO is not shown: Finance has not set the BAS rule under Admin, Company finance."}
        </p>
      ) : null}

      <SectionCard
        title={`${overview.cash.grid.period === "MONTHLY" ? "Monthly" : "Weekly"} cash forecast`}
        description={`${overview.settings.horizonWeeks} weeks ahead of today. ${overview.kpis.cashToday.kind === "BANK" ? "Running balance starts from the recorded opening balance." : "No opening balance is recorded, so this is net project cash flow, not a bank balance."}`}
      >
        <CashChart
          overview={overview}
          incGst={incGst}
          columnName={columnName}
          selectedColumn={selection?.column ?? null}
          onSelectColumn={(column) =>
            setSelection((current) =>
              current?.column === column && current.rowKey === null
                ? null
                : { column, rowKey: null },
            )
          }
        />
      </SectionCard>

      {selection ? (
        <DrillPanel selection={selection} onClose={() => setSelection(null)} />
      ) : null}

      <FundingGap />

      <PeriodTable
        selection={selection}
        onSelect={(next) =>
          setSelection((current) =>
            current?.column === next.column && current.rowKey === next.rowKey
              ? null
              : next,
          )
        }
      />

      <ClaimSchedule />
      <div className="grid gap-4 lg:grid-cols-2">
        <IntegrityChecks />
        <Basis />
      </div>

      <SettingsDialog open={settingsOpen} onOpenChange={setSettingsOpen} />
    </div>
  );
}

// ---- drill-through -------------------------------------------------------------

function openTarget(event: CashEvent): {
  view: FinanceView;
  commitment?: string;
} {
  if (event.source.commitmentKey) {
    return { commitment: event.source.commitmentKey, view: "commitments" };
  }
  return { view: "cash" };
}

function DrillPanel({
  selection,
  onClose,
}: {
  selection: Selection;
  onClose: () => void;
}) {
  const { overview, incGst, openView } = useFinance();
  const ids = useMemo(() => {
    const rows = overview.cash.grid.rows.filter(
      (row) => selection.rowKey === null || row.key === selection.rowKey,
    );
    return new Set(
      rows.flatMap((row) => row.cells[selection.column]?.eventIds ?? []),
    );
  }, [overview, selection]);
  const events = overview.cash.events.filter((event) => ids.has(event.id));
  const row = selection.rowKey
    ? overview.cash.grid.rows.find((r) => r.key === selection.rowKey)
    : null;
  const amount = (event: CashEvent) =>
    incGst ? event.exCents + (event.taxCents ?? 0) : event.exCents;

  return (
    <SectionCard
      title={`${nameOfColumn(overview, selection.column)}${row ? ` · ${row.label}` : ""}`}
      description="Every amount in this period, with where it came from."
      action={
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={onClose}
          aria-label="Close the period detail"
        >
          <X className="size-4" aria-hidden="true" />
        </Button>
      }
    >
      {events.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          Nothing moves in this period.
        </p>
      ) : (
        <ul className="divide-y divide-border">
          {events.map((event) => {
            const target = openTarget(event);
            return (
              <li
                key={event.id}
                className="flex flex-wrap items-start gap-3 py-2.5 text-sm"
              >
                <div className="min-w-0 flex-1">
                  <p className="font-medium">{event.label}</p>
                  <p className="text-xs text-muted-foreground">
                    <span className="font-mono">{formatDay(event.day)}</span>
                    {event.originalDay ? (
                      <>
                        {" "}
                        · was due{" "}
                        <span className="font-mono">
                          {formatDay(event.originalDay)}
                        </span>
                      </>
                    ) : null}
                    {event.assumption ? <> · {event.assumption}</> : null}
                  </p>
                </div>
                <StatusPill tone={CASH_STATUS_TONES[event.status]}>
                  {CASH_STATUS_LABELS[event.status]}
                </StatusPill>
                <span
                  className={cn(
                    "w-32 text-right font-mono tabular-nums",
                    event.direction === "OUT" && "text-foreground",
                  )}
                >
                  {event.direction === "OUT" ? "−" : "+"}
                  {formatCents(amount(event))}
                  {incGst && event.taxCents === null ? (
                    <span className="block text-[11px] text-muted-foreground">
                      tax not stated
                    </span>
                  ) : null}
                </span>
                {target.commitment ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() =>
                      openView(target.view, { commitment: target.commitment })
                    }
                  >
                    Open
                  </Button>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </SectionCard>
  );
}

// ---- funding gap ---------------------------------------------------------------

function FundingGap() {
  const { overview, incGst, openView } = useFinance();
  const lowest = incGst ? overview.kpis.lowest.inc : overview.kpis.lowest.ex;
  if (!lowest) return null;
  if (lowest.cents >= 0) {
    return (
      <p className="flex items-center gap-2 rounded-lg bg-success-light px-4 py-3 text-sm text-success-ink">
        <CheckCircle2 className="size-4" aria-hidden="true" />
        The balance stays above zero through the forecast. Lowest is{" "}
        {formatDollars(lowest.cents)} in {nameOfColumn(overview, lowest.column)}
        .
      </p>
    );
  }
  const events = overview.cash.events.filter((event) =>
    lowest.contributingEventIds.includes(event.id),
  );
  return (
    <section
      aria-labelledby="funding-gap-title"
      className="rounded-xl bg-destructive-light px-4 py-3 text-sm ring-1 ring-destructive/20"
    >
      <h3
        id="funding-gap-title"
        className="flex items-center gap-2 font-semibold text-destructive-ink"
      >
        <AlertTriangle className="size-4" aria-hidden="true" />
        Funding gap of {formatDollars(lowest.fundingGapCents)} in{" "}
        {nameOfColumn(overview, lowest.column)}
      </h3>
      <p className="mt-1 text-foreground">
        Money goes out faster than it comes in over{" "}
        {lowest.contributingColumns
          .map((c) => nameOfColumn(overview, c))
          .join(", ")}
        . The largest payments in those periods:
      </p>
      <ul className="mt-2 space-y-1">
        {events.map((event) => (
          <li key={event.id} className="flex flex-wrap items-center gap-2">
            <span className="font-mono">{formatDay(event.day)}</span>
            <span className="min-w-0 flex-1">{event.label}</span>
            <span className="font-mono tabular-nums">
              {formatCents(
                incGst ? event.exCents + (event.taxCents ?? 0) : event.exCents,
              )}
            </span>
            {event.source.commitmentKey ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() =>
                  openView("commitments", {
                    commitment: event.source.commitmentKey,
                  })
                }
              >
                Open
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  );
}

// ---- period table --------------------------------------------------------------

function PeriodTable({
  selection,
  onSelect,
}: {
  selection: Selection | null;
  onSelect: (selection: Selection) => void;
}) {
  const { overview, incGst } = useFinance();
  const { grid } = overview.cash;
  // The BAS row is pure GST: it has nothing to show ex GST.
  const groups = GROUP_ORDER.filter((group) => incGst || group !== "TAX")
    .map((group) => ({
      group,
      rows: grid.rows.filter((row) => row.group === group),
    }))
    .filter((g) => g.rows.length > 0);
  const value = (cell: { exCents: number; incCents: number }) =>
    incGst ? cell.incCents : cell.exCents;
  const span = grid.columns.length + 2;
  const sticky = "sticky left-0 z-[1] bg-card";

  return (
    <SectionCard
      title={`${grid.period === "MONTHLY" ? "Month" : "Week"} by ${grid.period === "MONTHLY" ? "month" : "week"}`}
      description="Each cell opens its amounts. Solid is money that has moved; dashed is expected or committed, not billed."
      flush
    >
      <Legend />
      <div className="overflow-x-auto border-t border-border">
        <table className="w-max min-w-full border-collapse text-[12px]">
          <caption className="sr-only">
            Cash by period, {incGst ? "inc" : "ex"} GST, with net movement and
            running balance.
          </caption>
          <thead className={TABLE_HEAD_ROW_CLASS}>
            <tr>
              <th
                scope="col"
                className={cn(
                  TABLE_HEAD_CELL_CLASS,
                  sticky,
                  "bg-muted min-w-56",
                )}
              >
                Row
              </th>
              {grid.columns.map((column, index) => (
                <th
                  key={column.key}
                  scope="col"
                  className={cn(
                    TABLE_HEAD_CELL_CLASS,
                    "px-2 text-right",
                    column.containsAsOf && "border-x-2 border-royal-gold",
                  )}
                >
                  {nameOfColumn(overview, index)}
                  {column.containsAsOf ? (
                    <span className="block font-normal normal-case">today</span>
                  ) : null}
                </th>
              ))}
              <th
                scope="col"
                className={cn(TABLE_HEAD_CELL_CLASS, "px-3 text-right")}
              >
                Total
              </th>
            </tr>
          </thead>
          <tbody>
            {groups.map(({ group, rows }) => (
              <Fragment key={group}>
                <tr className="bg-muted/60">
                  <th
                    scope="rowgroup"
                    colSpan={span}
                    className="sticky left-0 px-4 py-1.5 text-left text-[10.5px] font-bold tracking-[0.05em] text-muted-foreground uppercase"
                  >
                    {GROUP_LABELS[group]}
                  </th>
                </tr>
                {rows.map((row) => (
                  <tr key={row.key} className={TABLE_ROW_CLASS}>
                    <th
                      scope="row"
                      className={cn(
                        TABLE_CELL_CLASS,
                        sticky,
                        "py-1.5 text-left font-medium",
                      )}
                    >
                      <span
                        className="block max-w-64 truncate"
                        title={row.label}
                      >
                        {row.label}
                      </span>
                    </th>
                    {row.cells.map((cell, index) => (
                      <td
                        key={grid.columns[index].key}
                        className={cn(
                          "px-1.5 py-1 text-right",
                          grid.columns[index].containsAsOf
                            && "border-x-2 border-royal-gold",
                        )}
                      >
                        {cell ? (
                          <button
                            type="button"
                            onClick={() =>
                              onSelect({ column: index, rowKey: row.key })
                            }
                            aria-pressed={
                              selection?.column === index
                              && selection.rowKey === row.key
                            }
                            aria-label={`${row.label}, ${nameOfColumn(overview, index)}: ${formatCents(value(cell))}, ${CASH_STATUS_LABELS[cell.status]}${cell.taxUnknown && incGst ? ", some tax not stated" : ""}`}
                            className={cn(
                              "inline-block min-w-12 rounded px-1.5 py-0.5 font-mono tabular-nums focus-visible:outline-2 focus-visible:outline-ring",
                              CELL_TONE[cell.status],
                              selection?.column === index
                                && selection.rowKey === row.key
                                && "ring-2 ring-royal-gold",
                            )}
                          >
                            {compactCents(value(cell))}
                          </button>
                        ) : null}
                      </td>
                    ))}
                    <td className="px-3 text-right font-mono tabular-nums">
                      {compactCents(incGst ? row.totalInc : row.totalEx)}
                    </td>
                  </tr>
                ))}
              </Fragment>
            ))}
            <TotalRow
              label="Cash in"
              values={grid.totals.map((t) => (incGst ? t.inInc : t.inEx))}
            />
            <TotalRow
              label="Cash out"
              values={grid.totals.map((t) => -(incGst ? t.outInc : t.outEx))}
            />
            <TotalRow
              label="Net this period"
              values={grid.totals.map((t) => (incGst ? t.netInc : t.netEx))}
              signed
            />
            <TotalRow
              label={
                overview.kpis.cashToday.kind === "BANK"
                  ? "Running balance"
                  : "Running net cash"
              }
              values={grid.totals.map((t) =>
                incGst ? t.balanceInc : t.balanceEx,
              )}
              balance
            />
          </tbody>
        </table>
      </div>
    </SectionCard>
  );
}

function TotalRow({
  label,
  values,
  signed = false,
  balance = false,
}: {
  label: string;
  values: readonly (number | null)[];
  signed?: boolean;
  balance?: boolean;
}) {
  const { overview } = useFinance();
  return (
    <tr className="border-t border-border bg-muted/40 font-semibold">
      <th
        scope="row"
        className={cn(
          TABLE_CELL_CLASS,
          "sticky left-0 z-[1] bg-muted py-1.5 text-left",
        )}
      >
        {label}
      </th>
      {values.map((value, index) => (
        <td
          key={index}
          className={cn(
            "px-1.5 py-1.5 text-right font-mono tabular-nums",
            overview.cash.grid.columns[index].containsAsOf
              && "border-x-2 border-royal-gold",
            balance
              && value !== null
              && value < 0
              && "bg-destructive-light text-destructive-ink",
            signed && value !== null && value < 0 && "text-destructive-ink",
          )}
        >
          {value === null
            ? "—"
            : value === 0 && !balance
              ? ""
              : compactCents(value)}
          {balance && value !== null && value < 0 ? (
            <span className="sr-only"> (below zero)</span>
          ) : null}
        </td>
      ))}
      <td />
    </tr>
  );
}

function Legend() {
  const items: { label: string; className: string }[] = [
    { className: CELL_TONE.RECEIVED, label: CASH_STATUS_LABELS.RECEIVED },
    { className: CELL_TONE.FORECAST, label: CASH_STATUS_LABELS.FORECAST },
    { className: CELL_TONE.CLAIMED, label: CASH_STATUS_LABELS.CLAIMED },
    { className: CELL_TONE.PAID, label: CASH_STATUS_LABELS.PAID },
    { className: CELL_TONE.DUE, label: CASH_STATUS_LABELS.DUE },
    { className: CELL_TONE.PLANNED, label: CASH_STATUS_LABELS.PLANNED },
    { className: CELL_TONE.OVERDUE, label: CASH_STATUS_LABELS.OVERDUE },
  ];
  return (
    <ul
      className="flex flex-wrap gap-x-4 gap-y-1.5 px-4 pb-3 text-xs text-muted-foreground sm:px-5"
      aria-label="Cell key"
    >
      {items.map((item) => (
        <li key={item.label} className="inline-flex items-center gap-1.5">
          <span
            aria-hidden="true"
            className={cn("inline-block h-3 w-5 rounded-sm", item.className)}
          />
          {item.label}
        </li>
      ))}
    </ul>
  );
}

// ---- the six claim stages --------------------------------------------------------

function stageStatus(
  stage: FinanceStage,
  asOf: string,
): {
  label: string;
  tone: "success" | "info" | "warning" | "neutral" | "danger";
} {
  const total = (stage.exCents ?? 0) + (stage.taxCents ?? 0);
  if (stage.receivedCents > 0 && stage.receivedCents >= total)
    return { label: "Credited", tone: "success" };
  if (stage.receivedCents > 0) return { label: "Part credited", tone: "info" };
  if (stage.upcomingCents > 0) return { label: "Credit due", tone: "info" };
  if (stage.claim) return { label: "Claimed", tone: "info" };
  if (stage.expected.day < asOf)
    return { label: "Expected, not credited", tone: "danger" };
  return { label: "Expected", tone: "neutral" };
}

type ReceiptTarget = {
  readonly stage: FinanceStage;
  /** The credit being corrected; null to record a new one. */
  readonly receipt: FinanceStage["receipts"][number] | null;
};

function ClaimSchedule() {
  const { overview, run, projectId } = useFinance();
  const [receiptFor, setReceiptFor] = useState<ReceiptTarget | null>(null);
  const [voiding, setVoiding] = useState<string | null>(null);

  return (
    <SectionCard
      title="Client claims · cash in"
      description={`The six stage payments. Amounts come from the uploaded contract. Each is expected on the credit schedule from onboarding (${formatDay(overview.contract.onboardedDay)}): the deposit on onboarding, Slab 2 months later, Frame 2 months after Slab, Lock-up 1 month after Frame, Interior fit-out 2 months after Lock-up, Final 1 month after Interior fit-out. What was actually credited, and when, is entered against each stage.`}
      flush
    >
      {!overview.contract.readable ? (
        <p className="mx-4 mb-3 rounded-lg bg-warning-light px-3 py-2 text-sm text-warning-ink sm:mx-5">
          The contract&apos;s claim schedule could not be read, so the standard
          schedule is shown. Check the project&apos;s contract details.
        </p>
      ) : null}
      <div className="overflow-x-auto">
        <table className="w-full min-w-[880px] border-collapse">
          <thead className={TABLE_HEAD_ROW_CLASS}>
            <tr>
              {[
                "Stage",
                "Amount",
                "Expected credit",
                "Activities",
                "Claim",
                "Credited",
                "Status",
                "",
              ].map((h) => (
                <th
                  key={h}
                  scope="col"
                  className={cn(
                    TABLE_HEAD_CELL_CLASS,
                    h === "Amount" || h === "Credited" ? "text-right" : "",
                  )}
                >
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {overview.contract.stages.map((stage) => {
              const status = stageStatus(stage, overview.asOf);
              const live = stage.receipts.filter((r) => !r.superseded);
              const paidInXero = Boolean(
                stage.claim && stage.claim.paidCents > 0,
              );
              return (
                <tr key={stage.stage} className={TABLE_ROW_CLASS}>
                  <th
                    scope="row"
                    className={cn(TABLE_CELL_CLASS, "text-left font-semibold")}
                  >
                    {stage.label}
                    <span className="block text-xs font-normal text-muted-foreground">
                      {stage.percentage === null
                        ? ""
                        : `${stage.percentage}% · `}
                      {stage.fromContract
                        ? "from the contract"
                        : "standard schedule"}
                    </span>
                  </th>
                  <td
                    className={cn(
                      TABLE_CELL_CLASS,
                      "text-right font-mono tabular-nums",
                    )}
                  >
                    {stage.exCents === null ? "—" : formatCents(stage.exCents)}
                    <span className="block text-[11px] text-muted-foreground">
                      ex GST
                    </span>
                  </td>
                  <td className={cn(TABLE_CELL_CLASS, "font-mono")}>
                    {formatDay(stage.expected.day)}
                    <span className="block font-sans text-[11px] text-muted-foreground">
                      {stage.expected.rule}
                    </span>
                  </td>
                  <td className={TABLE_CELL_CLASS}>
                    {stage.forecast.requiredCount === 0
                      ? "None"
                      : `${stage.forecast.doneCount} of ${stage.forecast.requiredCount} done`}
                    <span className="block font-mono text-[11px] text-muted-foreground">
                      {stage.forecast.completedOn
                        ? `Done ${formatDay(stage.forecast.completedOn)}`
                        : stage.forecast.requiredCount === 0
                          ? ""
                          : `Exp. ${formatDay(stage.forecast.forecastCompletion)}`}
                    </span>
                  </td>
                  <td className={cn(TABLE_CELL_CLASS, "font-mono")}>
                    {stage.claim ? (
                      <>
                        {stage.claim.invoiceNumber ?? "Claim"}
                        <span className="block font-sans text-[11px] text-muted-foreground">
                          issued {formatDay(stage.claim.issuedDay)} · due{" "}
                          {formatDay(stage.claim.dueDay)}
                        </span>
                      </>
                    ) : (
                      <span className="font-sans text-muted-foreground">
                        Not raised
                      </span>
                    )}
                  </td>
                  <td
                    className={cn(
                      TABLE_CELL_CLASS,
                      "text-right font-mono tabular-nums",
                    )}
                  >
                    {stage.receivedCents
                      ? formatCents(stage.receivedCents)
                      : "—"}
                    {stage.claim?.paidDay ? (
                      <span className="block text-[11px] text-muted-foreground">
                        {formatDay(stage.claim.paidDay)} · Xero
                      </span>
                    ) : null}
                    {live.map((receipt) => (
                      <span
                        key={receipt.id}
                        className={cn(
                          "block text-[11px]",
                          receipt.upcoming
                            ? "text-info-ink"
                            : "text-muted-foreground",
                        )}
                      >
                        {formatCents(receipt.amountCents)} on{" "}
                        {formatDay(receipt.day)}
                        {receipt.upcoming ? " (due)" : ""}{" "}
                        <button
                          type="button"
                          className="font-sans text-royal-gold-ink-text underline-offset-2 hover:underline"
                          onClick={() => setReceiptFor({ receipt, stage })}
                        >
                          Edit
                        </button>{" "}
                        <button
                          type="button"
                          className="font-sans text-destructive-ink underline-offset-2 hover:underline"
                          onClick={() => setVoiding(receipt.id)}
                        >
                          Remove
                        </button>
                      </span>
                    ))}
                    {stage.receipts.some((r) => r.superseded) ? (
                      <span className="block font-sans text-[11px] text-muted-foreground">
                        Hand entries superseded by Xero
                      </span>
                    ) : null}
                  </td>
                  <td className={TABLE_CELL_CLASS}>
                    <StatusPill tone={status.tone}>{status.label}</StatusPill>
                  </td>
                  <td className={TABLE_CELL_CLASS}>
                    {paidInXero ? null : (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => setReceiptFor({ receipt: null, stage })}
                      >
                        {live.length ? "Add credit" : "Record credit"}
                      </Button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {overview.contract.variations.length ? (
        <p className="px-4 py-3 text-xs text-muted-foreground sm:px-5">
          Approved chargeable variations are counted too:{" "}
          {overview.contract.variations
            .map((v) => `${v.label} ${formatCents(v.exCents)}`)
            .join(" · ")}
          .
        </p>
      ) : null}
      <ReceiptDialog target={receiptFor} onClose={() => setReceiptFor(null)} />
      <ReasonDialog
        open={voiding !== null}
        onOpenChange={(open) => !open && setVoiding(null)}
        title="Remove a credit entered by hand"
        description="It stops counting as money credited. Its history is kept."
        submitLabel="Remove credit"
        destructive
        onSubmit={(reason) =>
          run(
            () =>
              voidClientReceiptAction({
                projectId,
                reason,
                receiptId: voiding!,
              }),
            "Credit removed.",
          )
        }
      />
    </SectionCard>
  );
}

function ReceiptDialog({
  target,
  onClose,
}: {
  target: ReceiptTarget | null;
  onClose: () => void;
}) {
  const { run, projectId, overview } = useFinance();
  const [amount, setAmount] = useState("");
  const [day, setDay] = useState(overview.asOf);
  const [reference, setReference] = useState("");
  const [shown, setShown] = useState<ReceiptTarget | null>(null);
  if (target !== shown) {
    setShown(target);
    setAmount(target?.receipt ? centsInput(target.receipt.amountCents) : "");
    setDay(target?.receipt?.day ?? overview.asOf);
    setReference(target?.receipt?.reference ?? "");
  }
  const cents = parseCents(amount);
  const editing = Boolean(target?.receipt);
  const upcoming = Boolean(day) && day > overview.asOf;
  return (
    <ActionDialog
      open={target !== null}
      onOpenChange={(open) => !open && onClose()}
      title={`${editing ? "Edit the credit" : "Record a credit"}: ${target?.stage.label ?? ""}`}
      description={`The amount credited for this stage, inc GST, and the day it was credited. A day still to come is a credit you have been told to expect: it is placed on that day and counts as money in the bank once the day arrives. The expected date on the credit schedule (${target ? formatDay(target.stage.expected.day) : ""}) does not change. Once Xero records this claim's payment, Xero's figure is used instead and this one is shown as superseded, so it is never counted twice.`}
      submitLabel={editing ? "Save credit" : "Record credit"}
      disabled={cents === null || !day}
      onSubmit={() =>
        run(
          () =>
            target?.receipt
              ? updateClientReceiptAction({
                  amountCents: cents,
                  expected: {
                    amountCents: target.receipt.amountCents,
                    receivedDay: target.receipt.day,
                    reference: target.receipt.reference,
                  },
                  projectId,
                  receiptId: target.receipt.id,
                  receivedDay: day,
                  reference: reference.trim() || null,
                })
              : recordClientReceiptAction({
                  amountCents: cents,
                  projectId,
                  receivedDay: day,
                  reference: reference.trim() || null,
                  stage: target!.stage.stage,
                }),
          editing ? "Credit saved." : "Credit recorded.",
        )
      }
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <MoneyField
          label="Amount credited (inc GST)"
          value={amount}
          onChange={setAmount}
          required
        />
        <TextField
          label="Credited on"
          type="date"
          value={day}
          onChange={setDay}
          required
          hint={
            upcoming
              ? "A future day: shown as a credit due, not yet received."
              : "Past or future."
          }
        />
        <TextField
          label="Reference"
          value={reference}
          onChange={setReference}
          hint="The bank reference or remittance, if any."
          className="sm:col-span-2"
        />
      </div>
    </ActionDialog>
  );
}

// ---- integrity and basis --------------------------------------------------------

export function IntegrityChecks() {
  const { overview, openView } = useFinance();
  return (
    <SectionCard
      title="Integrity checks"
      description="How missing or doubtful money gets caught. Each links to what it is about."
    >
      <ul className="space-y-3">
        {overview.integrity.map((check) => (
          <li key={check.code} className="space-y-1 text-sm">
            <div className="flex flex-wrap items-center gap-2">
              <StatusPill tone={check.tone}>
                {check.ok ? "OK" : check.label}
              </StatusPill>
              {check.ok ? <span>{check.label}</span> : null}
            </div>
            <p className="text-xs text-muted-foreground">{check.detail}</p>
            {check.targets.length ? (
              <div className="flex flex-wrap gap-1.5">
                {check.targets.slice(0, 6).map((target) => (
                  <Button
                    key={`${target.view}:${target.key ?? target.label}`}
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-7 text-xs"
                    onClick={() =>
                      openView(
                        target.view,
                        target.key ? { commitment: target.key } : undefined,
                      )
                    }
                  >
                    {target.label}
                  </Button>
                ))}
                {check.targets.length > 6 ? (
                  <span className="self-center text-xs text-muted-foreground">
                    and {check.targets.length - 6} more
                  </span>
                ) : null}
              </div>
            ) : null}
          </li>
        ))}
      </ul>
    </SectionCard>
  );
}

function Basis() {
  const { overview } = useFinance();
  const cash = overview.kpis.cashToday;
  const overheads = overview.company.overheads;
  return (
    <SectionCard title="Basis of these figures">
      <ul className="list-disc space-y-1.5 pl-5 text-xs text-muted-foreground">
        <li>
          Client cash in is expected on the credit schedule, counted from the
          day the customer was onboarded: the deposit on onboarding, Slab 2
          months later, Frame 2 months after Slab, Lock-up 1 month after Frame,
          Interior fit-out 2 months after Lock-up and Final 1 month after
          Interior fit-out. Once a claim is raised, on its due date. A credit
          entered by hand counts on its own day, and only from that day.
        </li>
        <li>
          Trade costs come from the quote captured when the tradie was
          scheduled. Without a payment plan, a booking&apos;s unbilled price is
          expected on the day it ends.
        </li>
        <li>
          A bill counts once approved; it then replaces the planned payment it
          covers. Inbox bills count nowhere until then.
        </li>
        <li>
          {cash.kind === "BANK" && cash.opening
            ? `Opening balance ${formatDollars(cash.opening.cents)} on ${formatDay(cash.opening.day)}${cash.opening.source ? `, from ${cash.opening.source}` : ""}.`
            : "No opening bank balance is recorded: the running figure is net project cash flow."}
        </li>
        <li>
          Forecast profit is contract revenue less each commitment&apos;s larger
          of agreed and billed, ex GST, before company overheads. It is not the
          running cash balance.
        </li>
        <li>
          {overheads.configured
            ? `Company overheads, when switched on, are the company's monthly figure shared each month across the projects under construction by contract value (start to estimated end date, as recorded on each project): ${formatDollars(overheads.totalCents)} for this one over its build. They never count in cash today.`
            : "Company overheads are not included: no monthly figure is set under Admin, Company finance."}
        </li>
        <li>
          A withheld part of a bill is not billed, due or paid, and is left out
          of every figure until it is released.
        </li>
        <li>
          Build-sequence durations are calendar days; weekends and holidays are
          not skipped.
        </li>
      </ul>
      <p className="mt-2 text-xs text-muted-foreground">
        Statutory payment-claim deadlines are not shown: they need approved
        legal configuration.
      </p>
    </SectionCard>
  );
}

function SettingsDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { overview, run, projectId } = useFinance();
  const { settings } = overview;
  const [opening, setOpening] = useState("");
  const [openingDay, setOpeningDay] = useState("");
  const [source, setSource] = useState("");
  const [horizon, setHorizon] = useState("26");
  const [period, setPeriod] = useState<"WEEKLY" | "MONTHLY">("WEEKLY");
  // The version the form was filled from: a save from a form opened before
  // someone else's is refused, not written over it.
  const [version, setVersion] = useState(settings.version);
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setVersion(settings.version);
      setOpening(
        settings.openingBalanceCents === null
          ? ""
          : (settings.openingBalanceCents / 100).toFixed(2),
      );
      setOpeningDay(settings.openingDay ?? "");
      setSource(settings.openingSource ?? "");
      setHorizon(String(settings.horizonWeeks));
      setPeriod(settings.period);
    }
  }
  const openingCents = parseCents(opening);
  // Empty clears the balance on purpose; anything else must be an amount.
  const openingInvalid = opening.trim() !== "" && openingCents === null;
  return (
    <ActionDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Forecast settings"
      description="How far ahead the forecast looks, in what periods, and the project cash it starts from."
      submitLabel="Save settings"
      disabled={openingInvalid}
      onSubmit={() =>
        run(
          () =>
            updateFinancialSettingsAction({
              horizonWeeks: Number(horizon),
              opening:
                openingCents === null
                  ? null
                  : { cents: openingCents, day: openingDay, source },
              period,
              projectId,
              version,
            }),
          "Forecast settings saved.",
        )
      }
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <TextField
          label="Weeks ahead"
          type="number"
          inputMode="numeric"
          value={horizon}
          onChange={setHorizon}
          hint="4 to 104."
          required
        />
        <div className="space-y-1.5">
          <Label htmlFor="finance-period" className="text-[13px] font-semibold">
            Periods
          </Label>
          <Select
            value={period}
            onValueChange={(v) => setPeriod(v as "WEEKLY" | "MONTHLY")}
          >
            <SelectTrigger id="finance-period" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="WEEKLY">Weekly</SelectItem>
              <SelectItem value="MONTHLY">Monthly</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <MoneyField
          label="Opening bank balance"
          value={opening}
          onChange={setOpening}
          invalid={openingInvalid}
          hint={
            openingInvalid
              ? "Enter an amount, or leave it empty."
              : "Leave empty for net project cash flow instead of a bank balance."
          }
        />
        <TextField
          label="Balance on"
          type="date"
          value={openingDay}
          onChange={setOpeningDay}
          required={openingCents !== null}
        />
        <TextField
          label="Where it comes from"
          value={source}
          onChange={setSource}
          required={openingCents !== null}
          hint="A bank statement, say. Shown beside the balance."
          className="sm:col-span-2"
        />
      </div>
    </ActionDialog>
  );
}
