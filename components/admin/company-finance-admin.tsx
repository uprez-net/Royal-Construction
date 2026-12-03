"use client";

import { Trash2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { toast } from "sonner";

import { SectionCard } from "@/components/common/section-card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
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
  removeOverheadRateAction,
  setOverheadRateAction,
  updateBasSettingsAction,
  type CompanyFinanceActionResult,
} from "@/lib/actions/company-finance";
import type { CompanyFinanceSettingsRecord } from "@/lib/domain/project-finance/company-finance";
import { cn } from "@/lib/utils";

// Admin → Company finance: the company's monthly overheads, shared onto each
// project by contract value, and the BAS rule that dates a project's GST to
// the ATO. Both are off until set here, and each project's Financials says so.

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
const monthLabel = (month: string) => {
  const [year, value] = month.split("-").map(Number);
  return `${MONTHS[value - 1]} ${year}`;
};
const money = (cents: number) =>
  (cents / 100).toLocaleString("en-AU", {
    currency: "AUD",
    maximumFractionDigits: 2,
    minimumFractionDigits: 2,
    style: "currency",
  });

function parseCents(value: string): number | null {
  const text = value.replace(/[$,\s]/g, "");
  if (!/^\d+(\.\d{1,2})?$/.test(text)) return null;
  return Math.round(Number(text) * 100);
}

export function CompanyFinanceAdmin({
  settings,
}: {
  settings: CompanyFinanceSettingsRecord;
}) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [month, setMonth] = useState("");
  const [amount, setAmount] = useState("");
  const [source, setSource] = useState("");
  const [bas, setBas] = useState(settings.bas);

  const submit = (
    write: () => Promise<CompanyFinanceActionResult>,
    success: string,
    onDone?: () => void,
  ) =>
    startTransition(async () => {
      const result = await write();
      if (!result.ok) {
        toast.error(result.error);
        return;
      }
      toast.success(success);
      onDone?.();
      router.refresh();
    });

  const cents = parseCents(amount);
  const basChanged =
    bas.enabled !== settings.bas.enabled
    || bas.cycle !== settings.bas.cycle
    || bas.basis !== settings.bas.basis
    || bas.dueRule !== settings.bas.dueRule;

  const choose = <K extends "cycle" | "basis" | "dueRule">(
    key: K,
    label: string,
    options: readonly { value: (typeof bas)[K]; label: string }[],
  ) => (
    <div className="space-y-1.5">
      <Label htmlFor={`bas-${key}`}>{label}</Label>
      <Select
        value={bas[key]}
        onValueChange={(value) =>
          setBas({ ...bas, [key]: value as (typeof bas)[K] })
        }
      >
        <SelectTrigger id={`bas-${key}`} className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {options.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );

  return (
    <div className="space-y-6">
      <SectionCard
        title="Company overheads"
        description="The company's overheads for a month, ex GST: rent, vehicles, insurance, office wages. Each month's figure is shared across the projects under construction that month (start date to estimated end date), in proportion to their contract values. A figure runs from its month until the next one. With none set, no project shows overheads."
      >
        {settings.rates.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No monthly figure yet: the overheads switch on every project&apos;s
            Cash flow stays off.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[560px] border-collapse">
              <caption className="sr-only">Monthly overhead figures</caption>
              <thead className={TABLE_HEAD_ROW_CLASS}>
                <tr>
                  {["From", "Per month, ex GST", "Source", ""].map(
                    (label, i) => (
                      <th
                        key={i}
                        scope="col"
                        className={cn(
                          TABLE_HEAD_CELL_CLASS,
                          i === 1 && "text-right",
                        )}
                      >
                        {label || <span className="sr-only">Actions</span>}
                      </th>
                    ),
                  )}
                </tr>
              </thead>
              <tbody>
                {settings.rates.map((rate) => (
                  <tr key={rate.id} className={TABLE_ROW_CLASS}>
                    <td className={TABLE_CELL_CLASS}>
                      {monthLabel(rate.fromMonth)}
                    </td>
                    <td
                      className={cn(TABLE_CELL_CLASS, "text-right font-mono")}
                    >
                      {money(rate.monthlyCents)}
                    </td>
                    <td className={TABLE_CELL_CLASS}>{rate.source}</td>
                    <td className={TABLE_CELL_CLASS}>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={isPending}
                        aria-label={`Remove the figure from ${monthLabel(rate.fromMonth)}`}
                        onClick={() =>
                          submit(
                            () =>
                              removeOverheadRateAction({
                                rateId: rate.id,
                                reason: "Removed under Admin, Company finance",
                              }),
                            "Overhead figure removed.",
                          )
                        }
                      >
                        <Trash2 className="size-3.5" aria-hidden="true" />
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <form
          className="mt-4 grid gap-3 sm:grid-cols-[10rem_10rem_1fr_auto] sm:items-end"
          onSubmit={(event) => {
            event.preventDefault();
            if (!month || cents === null || !source.trim()) return;
            submit(
              () =>
                setOverheadRateAction({
                  fromMonth: month,
                  monthlyCents: cents,
                  source: source.trim(),
                }),
              `Overheads from ${monthLabel(month)} saved.`,
              () => {
                setAmount("");
                setSource("");
              },
            );
          }}
        >
          <div className="space-y-1.5">
            <Label htmlFor="overhead-month">From month</Label>
            <Input
              id="overhead-month"
              type="month"
              value={month}
              onChange={(event) => setMonth(event.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="overhead-amount">Per month, ex GST</Label>
            <Input
              id="overhead-amount"
              inputMode="decimal"
              placeholder="0.00"
              value={amount}
              onChange={(event) => setAmount(event.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="overhead-source">Where the figure comes from</Label>
            <Input
              id="overhead-source"
              placeholder="FY26 accounts: rent, vehicles, office wages"
              value={source}
              onChange={(event) => setSource(event.target.value)}
            />
          </div>
          <Button
            type="submit"
            disabled={isPending || !month || cents === null || !source.trim()}
          >
            Save figure
          </Button>
        </form>
      </SectionCard>

      <SectionCard
        title="BAS timing"
        description="When a project's GST reaches the ATO. On, each project's Cash flow (inc GST) shows the GST collected on its claims less the GST paid on its bills, as each states it, on each BAS due date. A due date on a weekend or public holiday moves to the next business day. It is an allocation: the business lodges one BAS for every job."
      >
        <div className="space-y-4">
          <div className="flex items-center gap-2">
            <Switch
              id="bas-enabled"
              checked={bas.enabled}
              onCheckedChange={(enabled) => setBas({ ...bas, enabled })}
            />
            <Label htmlFor="bas-enabled">Show BAS timing on projects</Label>
          </div>
          <div className="grid gap-4 sm:grid-cols-3">
            {choose("cycle", "BAS cycle", [
              { label: "Quarterly", value: "QUARTERLY" },
              { label: "Monthly", value: "MONTHLY" },
            ])}
            {choose("basis", "GST accounting basis", [
              { label: "Cash: when money moves", value: "CASH" },
              { label: "Accruals: when invoiced", value: "ACCRUAL" },
            ])}
            {choose("dueRule", "Due dates", [
              {
                label: "ATO dates (28 Oct, 28 Feb, 28 Apr, 28 Jul)",
                value: "ATO_STANDARD",
              },
              {
                label: "Tax agent (25 Nov, 28 Feb, 26 May, 25 Aug)",
                value: "TAX_AGENT",
              },
            ])}
          </div>
          <p className="text-xs text-muted-foreground">
            Monthly BAS is due on the 21st of the next month either way. Confirm
            the cycle, basis and dates with your accountant before turning this
            on.
          </p>
          <Button
            type="button"
            disabled={isPending || !basChanged}
            onClick={() =>
              submit(
                () =>
                  updateBasSettingsAction({
                    ...bas,
                    version: settings.version,
                  }),
                bas.enabled ? "BAS timing saved." : "BAS timing turned off.",
              )
            }
          >
            Save BAS settings
          </Button>
        </div>
      </SectionCard>
    </div>
  );
}
