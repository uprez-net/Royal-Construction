"use client";

import { Plus } from "lucide-react";
import { Fragment, useMemo, useState } from "react";

import {
  ListToolbar,
  TableCard,
  TOOLBAR_BUTTON_CLASS,
  TOOLBAR_SELECT_TRIGGER_CLASS,
  ToolbarSearch,
} from "@/components/common/list-toolbar";
import { StatusPill } from "@/components/common/status-pill";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  TABLE_CELL_CLASS,
  TABLE_HEAD_CELL_CLASS,
  TABLE_HEAD_ROW_CLASS,
  TABLE_ROW_CLASS,
  TABLE_ROW_HOVER_CLASS,
} from "@/components/ui/table-styles";
import type { FinanceCommitment } from "@/lib/domain/project-finance/overview";
import { cn } from "@/lib/utils";

import { CommitmentDetail } from "./commitment-detail";
import {
  CreateCommitmentDialog,
  CreateTradieCommitmentDialog,
} from "./commitment-dialogs";
import { KIND_LABELS, SUPPLY_MODE_LABELS, useFinance } from "./finance-context";
import { formatDay, formatDollars } from "./money";

const KIND_ORDER = ["TRADE", "SUPPLIER", "PROJECT_COST"] as const;

const SORTS = {
  agreed: "Agreed, largest first",
  left: "Left to bill, largest first",
  name: "Name",
  next: "Next cash out, soonest first",
} as const;
type Sort = keyof typeof SORTS;

export function SupplyModePill({
  mode,
}: {
  mode: FinanceCommitment["supplyMode"];
}) {
  if (!mode) return <StatusPill tone="neutral">Not set</StatusPill>;
  const tone =
    mode === "LABOUR_ONLY"
      ? "info"
      : mode === "SUPPLY_AND_INSTALL"
        ? "success"
        : mode === "SUPPLY_ONLY"
          ? "primary"
          : "neutral";
  return <StatusPill tone={tone}>{SUPPLY_MODE_LABELS[mode]}</StatusPill>;
}

export function CommitmentFlags({
  commitment,
}: {
  commitment: FinanceCommitment;
}) {
  if (commitment.figures.flags.length === 0) {
    return <StatusPill tone="success">OK</StatusPill>;
  }
  return (
    <span className="flex flex-wrap gap-1">
      {commitment.figures.flags.map((flag) => (
        <StatusPill key={flag.code} tone={flag.tone}>
          {flag.label}
        </StatusPill>
      ))}
    </span>
  );
}

function EarnedBar({ commitment }: { commitment: FinanceCommitment }) {
  const { agreedCents, earnedCents } = commitment.figures;
  const share =
    agreedCents > 0 ? Math.min(100, (earnedCents / agreedCents) * 100) : 0;
  return (
    <span className="flex items-center gap-2">
      <span
        className="inline-block h-1.5 w-14 overflow-hidden rounded-full bg-muted"
        role="img"
        aria-label={`${Math.round(share)}% of agreed earned`}
      >
        <i
          className="block h-full bg-royal-gold"
          style={{ width: `${share}%` }}
        />
      </span>
      <span className="font-mono tabular-nums">
        {formatDollars(earnedCents)}
      </span>
    </span>
  );
}

export function CommitmentsView() {
  const { overview, selectedCommitment, openView } = useFinance();
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<Sort>("name");
  const [creating, setCreating] = useState(false);
  const [addingTradie, setAddingTradie] = useState(false);

  const visible = useMemo(() => {
    const needle = search.trim().toLowerCase();
    const matches = overview.commitments.filter(
      (c) =>
        !needle
        || [
          c.label,
          c.description,
          c.supplierName ?? "",
          c.trade ?? "",
          ...c.activities,
        ]
          .join(" ")
          .toLowerCase()
          .includes(needle),
    );
    const sorted = [...matches];
    sorted.sort((a, b) => {
      switch (sort) {
        case "agreed":
          return b.figures.agreedCents - a.figures.agreedCents;
        case "left":
          return b.figures.leftToBillCents - a.figures.leftToBillCents;
        case "next":
          return (a.figures.nextCashOut?.day ?? "9999").localeCompare(
            b.figures.nextCashOut?.day ?? "9999",
          );
        default:
          return a.label.localeCompare(b.label);
      }
    });
    return sorted;
  }, [overview.commitments, search, sort]);

  const selected =
    overview.commitments.find((c) => c.key === selectedCommitment) ?? null;
  const select = (key: string) =>
    openView("commitments", {
      commitment: key === selectedCommitment ? null : key,
    });

  return (
    <div className="space-y-4">
      <TableCard
        header={
          <ListToolbar
            className="border-b-0 pb-0"
            start={
              <h2 className="font-heading text-[17px] font-semibold">
                Commitments
              </h2>
            }
          >
            <ToolbarSearch
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Search tradie, supplier, activity"
              aria-label="Search commitments"
            />
            <Select
              value={sort}
              onValueChange={(value) => setSort(value as Sort)}
            >
              <SelectTrigger
                className={TOOLBAR_SELECT_TRIGGER_CLASS}
                aria-label="Sort commitments"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {Object.entries(SORTS).map(([value, label]) => (
                  <SelectItem key={value} value={value}>
                    {label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button
              type="button"
              className={TOOLBAR_BUTTON_CLASS}
              onClick={() => setCreating(true)}
            >
              <Plus className="size-4" aria-hidden="true" />
              Add supplier order or cost
            </Button>
            <Button
              type="button"
              variant="outline"
              className={TOOLBAR_BUTTON_CLASS}
              onClick={() => setAddingTradie(true)}
            >
              <Plus className="size-4" aria-hidden="true" />
              Add tradie
            </Button>
          </ListToolbar>
        }
      >
        {overview.commitments.length === 0 ? (
          <p className="px-5 py-8 text-sm text-muted-foreground">
            Nothing is committed yet. A tradie&apos;s package appears here once
            their booking is approved with a quote, or once they are added with
            Add tradie; supplier orders and project costs are added with the
            button above.
          </p>
        ) : visible.length === 0 ? (
          <p className="px-5 py-8 text-sm text-muted-foreground">
            No commitment matches &ldquo;{search}&rdquo;.{" "}
            <button
              type="button"
              className="font-medium text-royal-gold-ink-text underline-offset-2 hover:underline"
              onClick={() => setSearch("")}
            >
              Clear the search
            </button>
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[1180px] border-collapse">
              <caption className="sr-only">
                Commitments, grouped by kind. Amounts ex GST.
              </caption>
              <thead className={TABLE_HEAD_ROW_CLASS}>
                <tr>
                  {[
                    ["Commitment", ""],
                    ["Supply mode", ""],
                    ["Estimated", "text-right"],
                    ["Agreed", "text-right"],
                    ["Earned", ""],
                    ["Billed", "text-right"],
                    ["Paid", "text-right"],
                    ["Left to bill", "text-right"],
                    ["Next cash out", ""],
                    ["Flags", ""],
                  ].map(([label, align]) => (
                    <th
                      key={label}
                      scope="col"
                      className={cn(TABLE_HEAD_CELL_CLASS, align)}
                    >
                      {label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {KIND_ORDER.map((kind) => {
                  const rows = visible.filter((c) => c.kind === kind);
                  if (rows.length === 0) return null;
                  const total = rows.reduce(
                    (t, c) => t + c.figures.agreedCents,
                    0,
                  );
                  return (
                    <Fragment key={kind}>
                      <tr className="bg-muted/60">
                        <th
                          scope="rowgroup"
                          colSpan={10}
                          className="px-4 py-1.5 text-left text-[10.5px] font-bold tracking-[0.05em] text-muted-foreground uppercase"
                        >
                          {KIND_LABELS[kind]} · {rows.length} ·{" "}
                          <span className="font-mono normal-case">
                            {formatDollars(total)}
                          </span>
                        </th>
                      </tr>
                      {rows.map((c) => (
                        <tr
                          key={c.key}
                          className={cn(
                            TABLE_ROW_CLASS,
                            TABLE_ROW_HOVER_CLASS,
                            "cursor-pointer",
                            c.key === selectedCommitment
                              && "bg-royal-gold-light hover:bg-royal-gold-light",
                          )}
                          onClick={() => select(c.key)}
                        >
                          <th
                            scope="row"
                            className={cn(
                              TABLE_CELL_CLASS,
                              "text-left font-semibold",
                            )}
                          >
                            <button
                              type="button"
                              className="text-left underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-ring"
                              aria-expanded={c.key === selectedCommitment}
                              onClick={(event) => {
                                event.stopPropagation();
                                select(c.key);
                              }}
                            >
                              {c.label}
                            </button>
                            <span className="block text-xs font-normal text-muted-foreground">
                              {c.activities.length
                                ? c.activities.slice(0, 3).join(" · ")
                                : c.description}
                              {c.activities.length > 3
                                ? ` +${c.activities.length - 3}`
                                : ""}
                            </span>
                          </th>
                          <td className={TABLE_CELL_CLASS}>
                            <SupplyModePill mode={c.supplyMode} />
                          </td>
                          <td
                            className={cn(
                              TABLE_CELL_CLASS,
                              "text-right font-mono tabular-nums",
                            )}
                          >
                            {c.estimate ? (
                              <>
                                {formatDollars(c.estimate.cents)}
                                <span className="block font-sans text-[11px] text-muted-foreground">
                                  {c.estimate.source === "TYPED"
                                    ? "entered"
                                    : c.estimate.sharedActivities
                                      ? "cost schedule, shared"
                                      : "cost schedule"}
                                </span>
                              </>
                            ) : (
                              "—"
                            )}
                          </td>
                          <td
                            className={cn(
                              TABLE_CELL_CLASS,
                              "text-right font-mono tabular-nums",
                            )}
                          >
                            {c.baseKnown
                              ? formatDollars(c.figures.agreedCents)
                              : "—"}
                          </td>
                          <td className={TABLE_CELL_CLASS}>
                            <EarnedBar commitment={c} />
                          </td>
                          <td
                            className={cn(
                              TABLE_CELL_CLASS,
                              "text-right font-mono tabular-nums",
                            )}
                          >
                            {formatDollars(c.figures.billedCents)}
                          </td>
                          <td
                            className={cn(
                              TABLE_CELL_CLASS,
                              "text-right font-mono tabular-nums",
                            )}
                          >
                            {formatDollars(c.figures.paidCents)}
                            <span className="sr-only"> inc GST</span>
                            {c.lastPaidDay ? (
                              <span className="block text-[11px] text-muted-foreground">
                                last {formatDay(c.lastPaidDay)}
                              </span>
                            ) : null}
                          </td>
                          <td
                            className={cn(
                              TABLE_CELL_CLASS,
                              "text-right font-mono tabular-nums",
                              c.figures.leftToBillCents < 0
                                && "text-destructive-ink",
                            )}
                          >
                            {formatDollars(c.figures.leftToBillCents)}
                          </td>
                          <td
                            className={cn(
                              TABLE_CELL_CLASS,
                              "whitespace-nowrap",
                            )}
                          >
                            {c.figures.nextCashOut ? (
                              <>
                                <span className="font-mono">
                                  {formatDay(c.figures.nextCashOut.day)}
                                </span>{" "}
                                ·{" "}
                                <span className="font-mono">
                                  {formatDollars(c.figures.nextCashOut.cents)}
                                </span>
                              </>
                            ) : (
                              "—"
                            )}
                          </td>
                          <td className={TABLE_CELL_CLASS}>
                            <CommitmentFlags commitment={c} />
                          </td>
                        </tr>
                      ))}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
            <p className="px-4 py-2 text-xs text-muted-foreground sm:px-5">
              Amounts ex GST, except Paid, which is what left the bank. Supply
              mode says whether materials are inside a price, so they are not
              counted twice. Estimated is what the offer&apos;s cost schedule
              gave the work: entered against the commitment, or the budget of
              the activities it is on, shared evenly where several commitments
              are on one activity. It never changes what is agreed or paid.
            </p>
          </div>
        )}
      </TableCard>

      {selected ? (
        <CommitmentDetail commitment={selected} />
      ) : overview.commitments.length ? (
        <p className="text-sm text-muted-foreground">
          Select a commitment to see its quote, changes, bills, payments and
          plan.
        </p>
      ) : null}

      <CreateCommitmentDialog open={creating} onOpenChange={setCreating} />
      <CreateTradieCommitmentDialog
        open={addingTradie}
        onOpenChange={setAddingTradie}
      />
    </div>
  );
}
