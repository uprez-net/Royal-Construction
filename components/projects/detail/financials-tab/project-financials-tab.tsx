"use client";

import {
  QueryClient,
  QueryClientProvider,
  useQuery,
} from "@tanstack/react-query";
import { AlertTriangle, Lock, RefreshCw } from "lucide-react";
import { useState } from "react";

import {
  KPI_CELL_CLASS,
  KPI_LABEL_CLASS,
  KpiBand,
  kpiValueClass,
} from "@/components/common/kpi-band";
import {
  VIEW_TABS_LIST_CLASS,
  VIEW_TABS_TRIGGER_CLASS,
} from "@/components/common/list-toolbar";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { PageSkeleton, Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { fetchProjectFinanceOverview } from "@/lib/data/project-finance";
import type { ProjectFinanceOverview } from "@/lib/domain/project-finance/overview";
import { cn } from "@/lib/utils";
import type { ProjectDetail } from "@/types/project";

import { BillsView } from "./bills-view";
import { CashFlowView } from "./cash-flow-view";
import { CommitmentsView } from "./commitments-view";
import {
  FINANCE_VIEW_LABELS,
  FINANCE_VIEWS,
  FinanceProvider,
  columnName,
  financeKey,
  useFinance,
  useFinanceUrl,
  type FinanceView,
} from "./finance-context";
import { MaterialsView } from "./materials-view";
import { formatDay, formatDollars, formatLongDay } from "./money";

/** A read that failed, with the status that says whether a retry can help. */
class FinanceReadError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** The section itself, for a caller that provides the QueryClient. */
export function ProjectFinancialsSection({ projectId }: { projectId: string }) {
  const url = useFinanceUrl();
  const query = useQuery({
    queryKey: financeKey(projectId),
    queryFn: async () => {
      const result = await fetchProjectFinanceOverview(projectId);
      if (!result.ok) throw new FinanceReadError(result.error, result.status);
      return result.overview;
    },
    // A refusal will not change on retry; a dropped connection may.
    retry: (count, error) =>
      !(error instanceof FinanceReadError && error.status < 500) && count < 2,
    staleTime: 30_000,
  });

  if (query.isPending) {
    return (
      <PageSkeleton label="Loading financials" className="space-y-3">
        <Skeleton className="h-24 w-full" />
        <Skeleton className="h-10 w-80" />
        <Skeleton className="h-72 w-full" />
      </PageSkeleton>
    );
  }

  if (query.isError && !query.data) {
    const denied =
      query.error instanceof FinanceReadError && query.error.status === 403;
    // A failed read never renders as an empty project or a clear inbox.
    return denied ? (
      <Alert>
        <Lock />
        <AlertTitle>Financials are the office&apos;s</AlertTitle>
        <AlertDescription>
          This account cannot see this project&apos;s cash flow, costs or bills.
        </AlertDescription>
      </Alert>
    ) : (
      <Alert variant="destructive">
        <AlertTriangle />
        <AlertTitle>The financials could not be loaded</AlertTitle>
        <AlertDescription className="space-y-3">
          <p>{query.error.message}</p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void query.refetch()}
          >
            <RefreshCw className="size-4" aria-hidden="true" />
            Try again
          </Button>
        </AlertDescription>
      </Alert>
    );
  }

  const overview = query.data!;
  return (
    <FinanceProvider overview={overview} projectId={projectId} url={url}>
      <div className="space-y-4">
        <FreshnessLine
          overview={overview}
          refreshing={query.isFetching}
          failed={query.isError}
          onRefresh={() => void query.refetch()}
          updatedAt={query.dataUpdatedAt}
        />
        <FinanceSummary />
        <Tabs
          value={url.view}
          onValueChange={(value) => url.openView(value as FinanceView)}
          className="gap-4"
        >
          <TabsList
            variant="line"
            aria-label="Financial views"
            className={VIEW_TABS_LIST_CLASS}
          >
            {FINANCE_VIEWS.map((view) => (
              <TabsTrigger
                key={view}
                value={view}
                className={VIEW_TABS_TRIGGER_CLASS}
              >
                {FINANCE_VIEW_LABELS[view]}
                {view === "bills"
                && overview.bills.pendingCount
                  + overview.bills.unallocated.length
                  > 0 ? (
                  <span className="ml-1 rounded-full bg-warning-light px-1.5 text-[11px] font-semibold tabular-nums text-warning-ink">
                    {overview.bills.pendingCount
                      + overview.bills.unallocated.length}
                    <span className="sr-only"> waiting</span>
                  </span>
                ) : null}
              </TabsTrigger>
            ))}
          </TabsList>
          <TabsContent value="cash">
            <CashFlowView />
          </TabsContent>
          <TabsContent value="commitments">
            <CommitmentsView />
          </TabsContent>
          <TabsContent value="bills">
            <BillsView />
          </TabsContent>
          <TabsContent value="materials">
            <MaterialsView />
          </TabsContent>
        </Tabs>
      </div>
    </FinanceProvider>
  );
}

/**
 * The project's Financials section: Cash flow, Commitments, Bills inbox and
 * Materials, over one summary band.
 *
 * It brings its own QueryClient so it works wherever it is mounted.
 */
export function ProjectFinancialsTab({ project }: { project: ProjectDetail }) {
  const [queryClient] = useState(() => new QueryClient());
  return (
    <QueryClientProvider client={queryClient}>
      <ProjectFinancialsSection projectId={project.id} />
    </QueryClientProvider>
  );
}

function FreshnessLine({
  overview,
  refreshing,
  failed,
  onRefresh,
  updatedAt,
}: {
  overview: ProjectFinanceOverview;
  refreshing: boolean;
  failed: boolean;
  onRefresh: () => void;
  updatedAt: number;
}) {
  const loaded = new Date(updatedAt).toLocaleTimeString("en-AU", {
    hour: "numeric",
    minute: "2-digit",
    timeZone: overview.timeZone,
  });
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
      <p>
        As of <span className="font-mono">{formatLongDay(overview.asOf)}</span>{" "}
        ({overview.timeZone.replace("_", " ")}) · {overview.currencyCode} ·
        project level, all dwellings together
      </p>
      <div className="flex items-center gap-2" role="status">
        {failed ? (
          <span className="font-medium text-warning-ink">
            Could not refresh. Showing figures loaded at {loaded}.
          </span>
        ) : refreshing ? (
          <span>Refreshing…</span>
        ) : (
          <span>Loaded at {loaded}</span>
        )}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={onRefresh}
          disabled={refreshing}
          aria-label="Reload the financials"
        >
          <RefreshCw
            className={cn("size-4", refreshing && "animate-spin")}
            aria-hidden="true"
          />
        </Button>
      </div>
    </div>
  );
}

function SummaryCell({
  label,
  value,
  foot,
  tone = "plain",
  onOpen,
  openLabel,
}: {
  label: string;
  value: string;
  foot: React.ReactNode;
  tone?: "plain" | "bad";
  onOpen: () => void;
  openLabel: string;
}) {
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label={`${label}: ${value}. ${openLabel}`}
      className={cn(
        KPI_CELL_CLASS,
        "text-left transition-colors hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring",
        tone === "bad" && "bg-destructive-light",
      )}
    >
      <div className={KPI_LABEL_CLASS}>{label}</div>
      <div
        className={cn(
          kpiValueClass(true),
          tone === "bad" && "text-destructive-ink",
        )}
      >
        {value}
      </div>
      <div className="mt-1 text-xs text-muted-foreground">{foot}</div>
    </button>
  );
}

function FinanceSummary() {
  const { overview, incGst, openView, showOverheads } = useFinance();
  const { kpis } = overview;
  const afterOverheads =
    showOverheads && kpis.profit.afterOverheadsCents !== null;
  const profitCents = afterOverheads
    ? kpis.profit.afterOverheadsCents!
    : kpis.profit.profitCents;
  const profitPercent = afterOverheads
    ? kpis.profit.afterOverheadsPercent
    : kpis.profit.percent;
  const contract =
    incGst && kpis.contract.incCents !== null
      ? kpis.contract.incCents
      : kpis.contract.exCents;
  const contractBasis =
    incGst && kpis.contract.incCents !== null ? "inc GST" : "ex GST";
  const lowest = incGst ? kpis.lowest.inc : kpis.lowest.ex;
  const cash = kpis.cashToday;

  return (
    <KpiBand className="grid-cols-2 lg:grid-cols-5">
      <SummaryCell
        label={`Contract (${contractBasis})`}
        value={formatDollars(contract)}
        onOpen={() => openView("cash")}
        openLabel="Open the claim schedule in Cash flow."
        foot={
          <>
            {kpis.contract.stagesFromContract} of 6 stages from the contract
            {kpis.contract.variationCount
              ? ` · ${kpis.contract.variationCount} approved variation${kpis.contract.variationCount === 1 ? "" : "s"}`
              : ""}
            {incGst && kpis.contract.incCents === null
              ? " · tax not stated, shown ex GST"
              : ""}
          </>
        }
      />
      <SummaryCell
        label="Committed cost (ex GST)"
        value={formatDollars(kpis.committed.agreedCents)}
        onOpen={() => openView("commitments")}
        openLabel="Open the commitments."
        foot={
          <>
            {kpis.committed.count} commitment
            {kpis.committed.count === 1 ? "" : "s"} · agreed incl. approved
            changes
            {kpis.committed.amountMissingCount
              ? ` · ${kpis.committed.amountMissingCount} with no amount`
              : ""}
          </>
        }
      />
      <SummaryCell
        label={
          afterOverheads
            ? "Forecast profit after overheads (ex GST)"
            : "Forecast profit (ex GST)"
        }
        value={formatDollars(profitCents)}
        tone={profitCents < 0 ? "bad" : "plain"}
        onOpen={() => openView("commitments")}
        openLabel="Open the commitments it is counted from."
        foot={
          <>
            {profitPercent === null ? "—" : `${profitPercent}%`} · contract less
            the larger of agreed and billed ·{" "}
            {afterOverheads
              ? `less ${formatDollars(kpis.profit.overheadCents ?? 0)} of company overheads, allocated by contract value`
              : "no overhead allocation"}
          </>
        }
      />
      <SummaryCell
        label={cash.kind === "BANK" ? "Project cash today" : "Net cash to date"}
        value={formatDollars(
          incGst || cash.kind === "BANK" ? cash.cents : cash.exCents,
        )}
        tone={cash.cents < 0 ? "bad" : "plain"}
        onOpen={() => openView("cash")}
        openLabel="Open Cash flow."
        foot={
          cash.kind === "BANK" && cash.opening ? (
            <>
              From {formatDollars(cash.opening.cents)} on{" "}
              {formatDay(cash.opening.day)}
              {cash.opening.source ? ` (${cash.opening.source})` : ""}, plus
              actual receipts less payments
            </>
          ) : (
            <>Actual receipts less payments · no opening balance recorded</>
          )
        }
      />
      <SummaryCell
        label={`Lowest point ahead (${incGst ? "inc" : "ex"} GST)`}
        value={lowest ? formatDollars(lowest.cents) : "—"}
        tone={lowest && lowest.cents < 0 ? "bad" : "plain"}
        onOpen={() => openView("cash")}
        openLabel="Open Cash flow at the low point."
        foot={
          lowest
            ? lowest.cents < 0
              ? `${columnName(overview, lowest.column)} · funding gap ${formatDollars(lowest.fundingGapCents)}`
              : `${columnName(overview, lowest.column)} · never below zero`
            : "Nothing dated ahead"
        }
      />
    </KpiBand>
  );
}
