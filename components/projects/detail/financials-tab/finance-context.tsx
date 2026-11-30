"use client";

import { useQueryClient } from "@tanstack/react-query";
import { usePathname, useSearchParams } from "next/navigation";
import { createContext, useCallback, useContext, useMemo } from "react";
import { toast } from "sonner";

import type { ProjectFinanceResult } from "@/lib/data/project-finance";
import type { ProjectFinanceOverview } from "@/lib/domain/project-finance/overview";

import { formatDay, formatMonth } from "./money";

// What every view in the Financials section shares: the one overview read,
// how a write runs and refreshes it, and the section's own place in the URL.

export const FINANCE_VIEWS = [
  "cash",
  "commitments",
  "bills",
  "materials",
] as const;
export type FinanceView = (typeof FINANCE_VIEWS)[number];

export const FINANCE_VIEW_LABELS: Record<FinanceView, string> = {
  bills: "Bills inbox",
  cash: "Cash flow",
  commitments: "Commitments",
  materials: "Materials",
};

/** The section's URL parameters, beside the project's own `activeTab`. */
export const FINANCE_PARAM = {
  commitment: "fc",
  gst: "fgst",
  overheads: "foh",
  view: "fin",
} as const;

export function financeKey(projectId: string) {
  return ["project-finance", projectId] as const;
}

export type ActionOutcome =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly error: string;
      readonly field?: string;
      /** The domain's refusal code, when the server refused it. */
      readonly code?: string;
    };

type FinanceContextValue = {
  /**
   * The overview as the views show it: with company overheads shared in when
   * the switch is on, so the chart, the table, the lowest point and the
   * drill-through all read the same event set (CALC-02).
   */
  readonly overview: ProjectFinanceOverview;
  /** As read, without overheads: what an export or a write starts from. */
  readonly rawOverview: ProjectFinanceOverview;
  /** Company overheads are shared into the forecast (only once configured). */
  readonly showOverheads: boolean;
  readonly setShowOverheads: (on: boolean) => void;
  readonly projectId: string;
  /** Show amounts inc GST, from the tax each source states. */
  readonly incGst: boolean;
  /**
   * Run a write. On success the overview it answers with replaces the one on
   * screen, so every figure refreshes from the same records.
   */
  readonly run: (
    action: () => Promise<ProjectFinanceResult>,
    success?: string,
  ) => Promise<ActionOutcome>;
  readonly openView: (
    view: FinanceView,
    extra?: Partial<Record<"commitment", string | null>>,
  ) => void;
  readonly selectedCommitment: string | null;
  readonly setIncGst: (inc: boolean) => void;
};

const FinanceContext = createContext<FinanceContextValue | null>(null);

export function useFinance(): FinanceContextValue {
  const value = useContext(FinanceContext);
  if (!value) throw new Error("useFinance outside the Financials section");
  return value;
}

/** The section's URL state, written with replaceState as the project tabs are. */
export function useFinanceUrl() {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const rawView = searchParams.get(FINANCE_PARAM.view);
  const view: FinanceView = (FINANCE_VIEWS as readonly string[]).includes(
    rawView ?? "",
  )
    ? (rawView as FinanceView)
    : "cash";
  const selectedCommitment = searchParams.get(FINANCE_PARAM.commitment);
  const incGst = searchParams.get(FINANCE_PARAM.gst) === "inc";
  const showOverheads = searchParams.get(FINANCE_PARAM.overheads) === "1";

  const write = useCallback(
    (changes: Record<string, string | null>) => {
      const params = new URLSearchParams(window.location.search);
      for (const [key, value] of Object.entries(changes)) {
        if (value === null) params.delete(key);
        else params.set(key, value);
      }
      window.history.replaceState(null, "", `${pathname}?${params.toString()}`);
    },
    [pathname],
  );

  const openView = useCallback(
    (
      next: FinanceView,
      extra?: Partial<Record<"commitment", string | null>>,
    ) => {
      write({
        [FINANCE_PARAM.view]: next,
        ...(extra && "commitment" in extra
          ? { [FINANCE_PARAM.commitment]: extra.commitment ?? null }
          : {}),
      });
    },
    [write],
  );
  const setIncGst = useCallback(
    (inc: boolean) => write({ [FINANCE_PARAM.gst]: inc ? "inc" : null }),
    [write],
  );
  const setShowOverheads = useCallback(
    (on: boolean) => write({ [FINANCE_PARAM.overheads]: on ? "1" : null }),
    [write],
  );
  return {
    incGst,
    openView,
    selectedCommitment,
    setIncGst,
    setShowOverheads,
    showOverheads,
    view,
  };
}

export function FinanceProvider({
  overview,
  projectId,
  url,
  children,
}: {
  overview: ProjectFinanceOverview;
  projectId: string;
  url: ReturnType<typeof useFinanceUrl>;
  children: React.ReactNode;
}) {
  const queryClient = useQueryClient();
  const run = useCallback(
    async (
      action: () => Promise<ProjectFinanceResult>,
      success?: string,
    ): Promise<ActionOutcome> => {
      try {
        const result = await action();
        if (!result.ok) {
          // Refused because the record moved on: show the current one, so
          // the next attempt starts from what is there now.
          if (result.code === "domain_stale_version") {
            void queryClient.invalidateQueries({
              queryKey: financeKey(projectId),
            });
          }
          return {
            code: result.code,
            error: result.error,
            field: result.field,
            ok: false,
          };
        }
        if (result.overview) {
          queryClient.setQueryData(financeKey(projectId), result.overview);
        } else {
          // Saved, but the figures did not come back with it: read them
          // again. The write itself is not repeated.
          void queryClient.invalidateQueries({
            queryKey: financeKey(projectId),
          });
        }
        if (success) toast.success(success);
        return { ok: true };
      } catch {
        // No answer came back: the write may or may not have landed, so the
        // figures are read again rather than guessed.
        void queryClient.invalidateQueries({ queryKey: financeKey(projectId) });
        return {
          error:
            "No answer from the server. The figures have been reloaded; check whether it saved before trying again.",
          ok: false,
        };
      }
    },
    [projectId, queryClient],
  );
  const withOverheads = overview.cash.withOverheads;
  const showOverheads = url.showOverheads && withOverheads !== null;
  const shown = useMemo<ProjectFinanceOverview>(
    () =>
      showOverheads && withOverheads
        ? {
            ...overview,
            cash: {
              ...overview.cash,
              events: [...overview.cash.events, ...withOverheads.events],
              grid: withOverheads.grid,
            },
            kpis: { ...overview.kpis, lowest: withOverheads.lowest },
          }
        : overview,
    [overview, showOverheads, withOverheads],
  );
  const value = useMemo<FinanceContextValue>(
    () => ({
      incGst: url.incGst,
      openView: url.openView,
      overview: shown,
      projectId,
      rawOverview: overview,
      run,
      selectedCommitment: url.selectedCommitment,
      setIncGst: url.setIncGst,
      setShowOverheads: url.setShowOverheads,
      showOverheads,
    }),
    [overview, projectId, run, shown, showOverheads, url],
  );
  return (
    <FinanceContext.Provider value={value}>{children}</FinanceContext.Provider>
  );
}

// ---- labels ------------------------------------------------------------------

export const SUPPLY_MODE_LABELS = {
  LABOUR_ONLY: "Labour only",
  PROJECT_COST: "Project cost",
  SUPPLY_AND_INSTALL: "Supply & install",
  SUPPLY_ONLY: "Supply only",
} as const;

export const SUPPLIER_ORDER_STATUS_LABELS = {
  CANCELLED: "Cancelled",
  DRAFT: "Draft",
  PLACED: "Placed",
  SENT: "Emailed",
} as const;

export const SUPPLIER_ORDER_STATUS_TONES = {
  CANCELLED: "neutral",
  DRAFT: "warning",
  PLACED: "success",
  SENT: "success",
} as const;

export const KIND_LABELS = {
  PROJECT_COST: "Project costs",
  SUPPLIER: "Supplier orders",
  TRADE: "Trades",
} as const;

export const CASH_STATUS_LABELS = {
  CLAIMED: "Claimed, awaiting payment",
  DUE: "Billed, due",
  FORECAST: "Expected",
  OVERDUE: "Overdue",
  PAID: "Paid",
  PLANNED: "Committed, not billed",
  RECEIVED: "Received",
  ALLOCATED: "Allocated, not a project payment",
} as const;

export const CASH_STATUS_TONES = {
  CLAIMED: "info",
  DUE: "warning",
  FORECAST: "success",
  OVERDUE: "danger",
  PAID: "neutral",
  PLANNED: "neutral",
  RECEIVED: "success",
  ALLOCATED: "neutral",
} as const;

export const MATERIAL_STATUS_LABELS = {
  DELIVERED: "Delivered",
  INSTALLED: "Installed",
  ORDERED: "Ordered",
  PENDING: "Selected",
} as const;

export const MATERIAL_STEPS = [
  "PENDING",
  "ORDERED",
  "DELIVERED",
  "INSTALLED",
] as const;

export const CHANGE_CATEGORY_LABELS = {
  CHANGE: "Change",
  EXTRA: "Billed extra",
  PERMIT: "Permit",
} as const;

/** "w/c 2 Dec" or "Dec 2026": a column's own name. */
export function columnName(
  overview: ProjectFinanceOverview,
  index: number,
): string {
  const column = overview.cash.grid.columns[index];
  if (!column) return "";
  if (column.kind === "EARLIER") return "Earlier";
  if (column.kind === "LATER") return "Later";
  return overview.cash.grid.period === "MONTHLY"
    ? formatMonth(column.start!)
    : `w/c ${formatDay(column.start)}`;
}
