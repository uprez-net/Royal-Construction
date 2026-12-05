"use client";

import { ExternalLink, Pencil, Plus } from "lucide-react";
import { useState, type ReactNode } from "react";

import { SectionCard } from "@/components/common/section-card";
import { StatusPill } from "@/components/common/status-pill";
import { Button } from "@/components/ui/button";
import {
  TABLE_CELL_CLASS,
  TABLE_HEAD_CELL_CLASS,
  TABLE_HEAD_ROW_CLASS,
  TABLE_ROW_CLASS,
} from "@/components/ui/table-styles";
import {
  cancelCommitmentAction,
  cancelPlannedPaymentAction,
  decideCommitmentChangeAction,
  setBillWithheldAction,
  voidBillAction,
} from "@/lib/data/project-finance";
import type {
  CommitmentBillInput,
  PlanLine,
} from "@/lib/domain/project-finance/commitment-rules";
import type { FinanceCommitment } from "@/lib/domain/project-finance/overview";
import { fileHref } from "@/lib/files/file-href";
import { cn } from "@/lib/utils";

import {
  AllocationDialog,
  ChangeDialog,
  EarnedDialog,
  EditCommitmentDialog,
  PaymentDialog,
  PlanDialog,
  WithholdDialog,
} from "./commitment-dialogs";
import { CommitmentFlags, SupplyModePill } from "./commitments-view";
import {
  CHANGE_CATEGORY_LABELS,
  KIND_LABELS,
  useFinance,
} from "./finance-context";
import { ReasonDialog } from "./finance-dialogs";
import { formatCents, formatDay, formatSignedCents } from "./money";
import { RecheckInvoiceDialog } from "./recheck-invoice-dialog";
import { RecordBillDialog } from "./record-bill-dialog";

const EARNED_BASIS = {
  BILLED: "taken as the bills, until goods are tracked",
  COMPLETED_WORK:
    "from completed bookings: invoiced for them, or their agreed price",
  DELIVERED_MATERIALS: "from its materials marked delivered",
  OVERRIDE: "corrected by hand",
} as const;

const SOURCE_LABEL = {
  BOOKINGS: "The tradie's quote, captured when they were scheduled",
  HBCF: "HBCF claim papers on the project; premium entered by the office",
  MANUAL: "Entered by hand",
  SUPPLIER_ORDER: "A supplier order raised from Materials",
} as const;

function Section({
  title,
  action,
  children,
}: {
  title: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="text-[11px] font-semibold tracking-[0.06em] text-muted-foreground uppercase">
          {title}
        </h4>
        {action}
      </div>
      {children}
    </section>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0">{children}</dd>
    </>
  );
}

function Th({
  children,
  right = false,
}: {
  children: ReactNode;
  right?: boolean;
}) {
  return (
    <th
      scope="col"
      className={cn(TABLE_HEAD_CELL_CLASS, "px-3", right && "text-right")}
    >
      {children}
    </th>
  );
}

function Td({
  children,
  right = false,
  mono = false,
}: {
  children: ReactNode;
  right?: boolean;
  mono?: boolean;
}) {
  return (
    <td
      className={cn(
        TABLE_CELL_CLASS,
        "px-3",
        right && "text-right",
        mono && "font-mono tabular-nums",
      )}
    >
      {children}
    </td>
  );
}

export function CommitmentDetail({
  commitment,
}: {
  commitment: FinanceCommitment;
}) {
  const { overview, run, projectId } = useFinance();
  const [dialog, setDialog] = useState<
    | "edit"
    | "change"
    | "plan"
    | "earned"
    | "allocation"
    | "bill"
    | "withdraw"
    | null
  >(null);
  const [editingPlan, setEditingPlan] = useState<PlanLine | null>(null);
  const [paying, setPaying] = useState<CommitmentBillInput | null>(null);
  const [voiding, setVoiding] = useState<CommitmentBillInput | null>(null);
  const [withholding, setWithholding] = useState<CommitmentBillInput | null>(
    null,
  );
  const [releasing, setReleasing] = useState<CommitmentBillInput | null>(null);
  const [removingPlan, setRemovingPlan] = useState<PlanLine | null>(null);
  const [rejecting, setRejecting] = useState<{
    id: string;
    version: number;
  } | null>(null);
  const [recheck, setRecheck] = useState<string | null>(null);
  const { figures } = commitment;

  const recordIds = new Set([
    commitment.rowId,
    ...commitment.changes.map((c) => c.id),
    ...commitment.plans.map((p) => p.id),
    ...commitment.bills.map((b) => b.id),
  ]);
  const history = overview.audit.filter((entry) =>
    recordIds.has(entry.recordId),
  );
  const explicitPlan = figures.plan.some((line) => line.source === "PLANNED");
  const milestoneName = new Map(overview.milestones.map((m) => [m.id, m.name]));
  const overBooked = new Set(
    commitment.bookings
      .filter((b) => b.agreedCents > 0 && b.invoicedCents > b.agreedCents)
      .map((b) => b.id),
  );

  return (
    <SectionCard
      title={commitment.label}
      description={`${KIND_LABELS[commitment.kind].replace(/s$/, "")} · ${commitment.description}`}
      action={
        <div className="flex flex-wrap items-center gap-2">
          <SupplyModePill mode={commitment.supplyMode} />
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setDialog("edit")}
          >
            <Pencil className="size-4" aria-hidden="true" />
            Edit
          </Button>
          {commitment.source === "MANUAL" && commitment.bills.length === 0 ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setDialog("withdraw")}
            >
              Withdraw
            </Button>
          ) : null}
        </div>
      }
    >
      <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_minmax(0,1.25fr)]">
        <div className="space-y-5">
          <dl className="grid grid-cols-[9.5rem_1fr] gap-x-3 gap-y-1.5 text-sm">
            <Fact label="Source">
              {SOURCE_LABEL[commitment.source]}
              {commitment.order ? (
                <span className="block font-mono text-xs text-muted-foreground">
                  {commitment.order.reference}
                </span>
              ) : null}
            </Fact>
            {commitment.tradieName ? (
              <Fact label="Tradie">{commitment.tradieName}</Fact>
            ) : null}
            {commitment.source === "MANUAL" && commitment.milestoneId ? (
              <Fact label="Activity">
                {commitment.activities[0] ?? "—"}
                {commitment.trade ? (
                  <span className="block text-xs text-muted-foreground">
                    {commitment.trade}
                  </span>
                ) : null}
              </Fact>
            ) : null}
            <Fact label="Estimated">
              {commitment.estimate ? (
                <>
                  <span className="font-mono">
                    {formatCents(commitment.estimate.cents)}
                  </span>
                  <span className="block text-xs text-muted-foreground">
                    {commitment.estimate.source === "TYPED"
                      ? "Entered against it"
                      : commitment.estimate.sharedActivities
                        ? "Cost schedule budget, shared with other commitments on the same activity"
                        : "Cost schedule budget for its activities"}
                  </span>
                </>
              ) : (
                <span className="text-muted-foreground">
                  Not on an activity with a budget
                </span>
              )}
            </Fact>
            {commitment.supplierName ? (
              <Fact label="Paid to">
                {commitment.supplierName}
                {commitment.supplierEmail ? (
                  <span className="block text-xs text-muted-foreground">
                    {commitment.supplierEmail}
                  </span>
                ) : null}
              </Fact>
            ) : null}
            <Fact label={commitment.kind === "TRADE" ? "Quote / base" : "Base"}>
              {commitment.baseKnown ? (
                <span className="font-mono">
                  {formatCents(figures.baseCents)}
                </span>
              ) : (
                <StatusPill tone="danger">Not entered</StatusPill>
              )}
              {commitment.baseReason ? (
                <span className="block text-xs text-muted-foreground">
                  Corrected: {commitment.baseReason}
                </span>
              ) : null}
            </Fact>
            <Fact label="Approved changes">
              <span className="font-mono">
                {formatSignedCents(figures.approvedChangesCents)}
              </span>
              {figures.pendingChangesCents ? (
                <span className="block text-xs text-warning-ink">
                  {formatSignedCents(figures.pendingChangesCents)} awaiting
                  approval, not counted
                </span>
              ) : null}
            </Fact>
            <Fact label="Agreed">
              <strong className="font-mono">
                {formatCents(figures.agreedCents)}
              </strong>
              {figures.agreedTaxCents !== null ? (
                <span className="text-xs text-muted-foreground">
                  {" "}
                  + {formatCents(figures.agreedTaxCents)} GST
                </span>
              ) : null}
            </Fact>
            <Fact label="Terms">{commitment.terms ?? "Not recorded"}</Fact>
            <Fact label="Earned">
              <span className="font-mono">
                {formatCents(figures.earnedCents)}
              </span>{" "}
              <span className="text-xs text-muted-foreground">
                {EARNED_BASIS[figures.earnedBasis]}
              </span>
              {commitment.earnedOverrideReason ? (
                <span className="block text-xs text-muted-foreground">
                  Why: {commitment.earnedOverrideReason}
                </span>
              ) : null}
              <button
                type="button"
                className="block text-xs font-medium text-royal-gold-ink-text underline-offset-2 hover:underline"
                onClick={() => setDialog("earned")}
              >
                Correct earned value
              </button>
            </Fact>
            <Fact label="Billed">
              <span className="font-mono">
                {formatCents(figures.billedCents)}
              </span>
            </Fact>
            <Fact label="Paid">
              <span className="font-mono">
                {formatCents(figures.paidCents)}
              </span>{" "}
              <span className="text-xs text-muted-foreground">inc GST</span>
              {commitment.lastPaidDay ? (
                <span className="block text-xs text-muted-foreground">
                  Last payment {formatDay(commitment.lastPaidDay)}
                </span>
              ) : null}
            </Fact>
            <Fact label="Left to bill">
              <span
                className={cn(
                  "font-mono",
                  figures.leftToBillCents < 0 && "text-destructive-ink",
                )}
              >
                {formatCents(figures.leftToBillCents)}
              </span>
            </Fact>
            <Fact label="Not dated">
              <span
                className={cn(
                  "font-mono",
                  figures.undatedCents > 0 && "text-destructive-ink",
                )}
              >
                {formatCents(Math.max(0, figures.undatedCents))}
              </span>
            </Fact>
          </dl>
          <CommitmentFlags commitment={commitment} />

          <Section
            title="Changes"
            action={
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setDialog("change")}
              >
                <Plus className="size-4" aria-hidden="true" />
                Add change
              </Button>
            }
          >
            {commitment.changes.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                No changes. Permits paid under this package go here too.
              </p>
            ) : (
              <ul className="divide-y divide-border text-sm">
                {commitment.changes.map((change) => (
                  <li
                    key={change.id}
                    className="flex flex-wrap items-center gap-2 py-2"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="font-medium">
                        {CHANGE_CATEGORY_LABELS[change.category]}:
                      </span>{" "}
                      {change.reason}
                      {change.evidenceUrl ? (
                        <a
                          href={
                            change.evidenceUrl.startsWith("http")
                              ? fileHref(change.evidenceUrl)
                              : change.evidenceUrl
                          }
                          target="_blank"
                          rel="noreferrer"
                          className="ml-1 inline-flex items-center gap-0.5 text-xs text-royal-gold-ink-text underline-offset-2 hover:underline"
                        >
                          evidence{" "}
                          <ExternalLink className="size-3" aria-hidden="true" />
                        </a>
                      ) : null}
                    </span>
                    <span className="font-mono tabular-nums">
                      {formatSignedCents(change.amountCents)}
                    </span>
                    <StatusPill
                      tone={
                        change.status === "APPROVED"
                          ? "success"
                          : change.status === "REJECTED"
                            ? "neutral"
                            : "warning"
                      }
                    >
                      {change.status === "APPROVED"
                        ? "Approved"
                        : change.status === "REJECTED"
                          ? "Rejected"
                          : "Awaiting approval"}
                    </StatusPill>
                    {change.status === "PENDING" ? (
                      <span className="flex gap-1">
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          onClick={() =>
                            void run(
                              () =>
                                decideCommitmentChangeAction({
                                  changeId: change.id,
                                  decision: "APPROVE",
                                  projectId,
                                  reason: null,
                                  version: change.version,
                                }),
                              "Change approved.",
                            )
                          }
                        >
                          Approve
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          onClick={() =>
                            setRejecting({
                              id: change.id,
                              version: change.version,
                            })
                          }
                        >
                          Reject
                        </Button>
                      </span>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
          </Section>

          {commitment.kind === "TRADE" && commitment.source === "BOOKINGS" ? (
            <Section title="Bookings in this package">
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-sm">
                  <thead className={TABLE_HEAD_ROW_CLASS}>
                    <tr>
                      <Th>Activity</Th>
                      <Th>Dates</Th>
                      <Th right>Agreed</Th>
                      <Th right>Invoiced</Th>
                      <Th>Work</Th>
                    </tr>
                  </thead>
                  <tbody>
                    {commitment.bookings.map((booking) => (
                      <tr key={booking.id} className={TABLE_ROW_CLASS}>
                        <Td>{booking.label}</Td>
                        <Td mono>
                          {formatDay(booking.startDay)}–
                          {formatDay(booking.endDay)}
                        </Td>
                        <Td right mono>
                          {booking.priceBasis === "NONE"
                            ? "No price"
                            : formatCents(booking.agreedCents)}
                        </Td>
                        <Td right mono>
                          {formatCents(booking.invoicedCents)}
                          {overBooked.has(booking.id) ? (
                            <button
                              type="button"
                              className="block font-sans text-xs text-destructive-ink underline-offset-2 hover:underline"
                              onClick={() => setRecheck(booking.id)}
                            >
                              Over quote: ask to recheck
                            </button>
                          ) : null}
                        </Td>
                        <Td>
                          <StatusPill
                            tone={booking.completed ? "success" : "neutral"}
                          >
                            {booking.completed ? "Done" : "Not done"}
                          </StatusPill>
                        </Td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Section>
          ) : null}

          <Section
            title="Activity split (reporting only)"
            action={
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setDialog("allocation")}
              >
                {commitment.allocations.length ? "Edit split" : "Add split"}
              </Button>
            }
          >
            {commitment.allocations.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                None. Optional: it never changes the value, a bill or a cash
                date.
              </p>
            ) : (
              <ul className="space-y-1 text-sm">
                {commitment.allocations.map((a) => (
                  <li
                    key={a.milestoneId}
                    className="flex justify-between gap-2"
                  >
                    <span>
                      {milestoneName.get(a.milestoneId) ?? "Removed activity"}
                    </span>
                    <span className="font-mono">{formatCents(a.cents)}</span>
                  </li>
                ))}
              </ul>
            )}
          </Section>
        </div>

        <div className="space-y-5">
          <Section
            title="Bills against it"
            action={
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setDialog("bill")}
              >
                <Plus className="size-4" aria-hidden="true" />
                Record bill
              </Button>
            }
          >
            {commitment.bills.length === 0 ? (
              <p className="text-sm text-muted-foreground">No bills yet.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[560px] border-collapse text-sm">
                  <thead className={TABLE_HEAD_ROW_CLASS}>
                    <tr>
                      <Th>Bill</Th>
                      <Th>Issued</Th>
                      <Th>Due</Th>
                      <Th right>Ex GST</Th>
                      <Th right>Paid</Th>
                      <Th>Status</Th>
                      <Th>
                        <span className="sr-only">Actions</span>
                      </Th>
                    </tr>
                  </thead>
                  <tbody>
                    {commitment.bills.map((bill) => {
                      const paid =
                        bill.paidCents >= bill.totalCents
                        && bill.totalCents > 0;
                      const overdue =
                        !paid
                        && (bill.dueDay ?? bill.issuedDay) < overview.asOf;
                      return (
                        <tr key={bill.id} className={TABLE_ROW_CLASS}>
                          <Td mono>
                            {bill.documentUrl ? (
                              <a
                                href={fileHref(bill.documentUrl)}
                                target="_blank"
                                rel="noreferrer"
                                className="underline-offset-2 hover:underline"
                              >
                                {bill.invoiceNumber ?? "No number"}
                              </a>
                            ) : (
                              (bill.invoiceNumber ?? "No number")
                            )}
                            <span className="block font-sans text-[11px] text-muted-foreground">
                              {bill.source === "XERO"
                                ? "From Xero"
                                : "Entered here"}
                            </span>
                          </Td>
                          <Td mono>{formatDay(bill.issuedDay)}</Td>
                          <Td mono>{formatDay(bill.dueDay)}</Td>
                          <Td right mono>
                            {formatCents(bill.subTotalCents)}
                            {bill.withheldCents > 0 ? (
                              <span
                                className="block font-sans text-[11px] text-warning-ink"
                                title={bill.withheldReason ?? undefined}
                              >
                                of {formatCents(bill.invoicedSubTotalCents)} ·{" "}
                                {formatCents(bill.withheldCents)} withheld
                              </span>
                            ) : null}
                          </Td>
                          <Td right mono>
                            {formatCents(bill.paidCents)}
                            {bill.paidDay ? (
                              <span className="block text-[11px] text-muted-foreground">
                                {formatDay(bill.paidDay)}
                              </span>
                            ) : null}
                          </Td>
                          <Td>
                            <StatusPill
                              tone={
                                paid
                                  ? "success"
                                  : overdue
                                    ? "danger"
                                    : bill.paidCents
                                      ? "info"
                                      : "warning"
                              }
                            >
                              {paid
                                ? "Paid"
                                : overdue
                                  ? "Overdue"
                                  : bill.paidCents
                                    ? "Part paid"
                                    : "Awaiting payment"}
                            </StatusPill>
                          </Td>
                          <Td>
                            <span className="mb-1 flex gap-1">
                              {bill.withheldCents > 0 ? (
                                <Button
                                  type="button"
                                  variant="outline"
                                  size="sm"
                                  onClick={() => setReleasing(bill)}
                                >
                                  Release withheld
                                </Button>
                              ) : null}
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                onClick={() => setWithholding(bill)}
                              >
                                {bill.withheldCents > 0
                                  ? "Change withheld"
                                  : "Withhold part"}
                              </Button>
                            </span>
                            {bill.source === "MANUAL" ? (
                              <span className="flex gap-1">
                                <Button
                                  type="button"
                                  variant="outline"
                                  size="sm"
                                  onClick={() => setPaying(bill)}
                                >
                                  {bill.paidCents
                                    ? "Payment"
                                    : "Record payment"}
                                </Button>
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="sm"
                                  onClick={() => setVoiding(bill)}
                                >
                                  Void
                                </Button>
                              </span>
                            ) : (
                              <span className="text-xs text-muted-foreground">
                                Paid and voided in Xero
                              </span>
                            )}
                          </Td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </Section>

          <Section
            title="Planned payments"
            action={
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  setEditingPlan(null);
                  setDialog("plan");
                }}
              >
                <Plus className="size-4" aria-hidden="true" />
                Plan a payment
              </Button>
            }
          >
            {!explicitPlan && figures.plan.length > 0 ? (
              <p className="text-xs text-muted-foreground">
                No plan typed: each booking&apos;s unbilled price is expected on
                the day it ends. Planning a payment replaces these.
              </p>
            ) : null}
            {figures.plan.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                Nothing planned.
                {figures.undatedCents > 0
                  ? ` ${formatCents(figures.undatedCents)} has no date and is not in the cash forecast.`
                  : ""}
              </p>
            ) : (
              <table className="w-full border-collapse text-sm">
                <thead className={TABLE_HEAD_ROW_CLASS}>
                  <tr>
                    <Th>Expected</Th>
                    <Th>For</Th>
                    <Th right>Planned</Th>
                    <Th right>Billed against it</Th>
                    <Th right>Still to pay</Th>
                    <Th>
                      <span className="sr-only">Actions</span>
                    </Th>
                  </tr>
                </thead>
                <tbody>
                  {figures.plan.map((line) => (
                    <tr key={line.id} className={TABLE_ROW_CLASS}>
                      <Td mono>{formatDay(line.day)}</Td>
                      <Td>{line.description}</Td>
                      <Td right mono>
                        {formatCents(line.amountCents)}
                      </Td>
                      <Td right mono>
                        {formatCents(line.consumedCents)}
                      </Td>
                      <Td right mono>
                        {formatCents(line.remainingCents)}
                      </Td>
                      <Td>
                        {line.planId ? (
                          <span className="flex gap-1">
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              onClick={() => {
                                setEditingPlan(line);
                                setDialog("plan");
                              }}
                            >
                              Change
                            </Button>
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              onClick={() => setRemovingPlan(line)}
                            >
                              Remove
                            </Button>
                          </span>
                        ) : (
                          <span className="text-xs text-muted-foreground">
                            {line.source === "CHANGES"
                              ? "With the last booking"
                              : "From booking"}
                          </span>
                        )}
                      </Td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {figures.undatedCents !== 0 && figures.plan.length > 0 ? (
              <p
                className={cn(
                  "text-xs",
                  figures.undatedCents > 0
                    ? "text-destructive-ink"
                    : "text-warning-ink",
                )}
              >
                {figures.undatedCents > 0
                  ? `${formatCents(figures.undatedCents)} of what is left to bill has no date.`
                  : `The plan is ${formatCents(-figures.undatedCents)} more than what is left to bill.`}
              </p>
            ) : null}
          </Section>

          <Section title="History">
            {history.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                Nothing has been changed here yet.
              </p>
            ) : (
              <ol className="space-y-1.5 text-xs">
                {history.slice(0, 20).map((entry) => (
                  <li key={entry.id}>
                    <span className="font-mono">
                      {new Date(entry.at).toLocaleString("en-AU", {
                        timeZone: overview.timeZone,
                      })}
                    </span>{" "}
                    · {entry.actor} ·{" "}
                    {entry.action.replaceAll(".", " ").replaceAll("-", " ")}
                    {entry.reason ? (
                      <span className="text-muted-foreground">
                        {" "}
                        · {entry.reason}
                      </span>
                    ) : null}
                  </li>
                ))}
              </ol>
            )}
          </Section>
        </div>
      </div>

      <EditCommitmentDialog
        commitment={commitment}
        open={dialog === "edit"}
        onOpenChange={(o) => !o && setDialog(null)}
      />
      <ChangeDialog
        commitment={commitment}
        open={dialog === "change"}
        onOpenChange={(o) => !o && setDialog(null)}
      />
      <PlanDialog
        commitment={commitment}
        plan={editingPlan}
        open={dialog === "plan"}
        onOpenChange={(o) => !o && setDialog(null)}
      />
      <EarnedDialog
        commitment={commitment}
        open={dialog === "earned"}
        onOpenChange={(o) => !o && setDialog(null)}
      />
      <AllocationDialog
        commitment={commitment}
        open={dialog === "allocation"}
        onOpenChange={(o) => !o && setDialog(null)}
      />
      <RecordBillDialog
        commitment={commitment}
        open={dialog === "bill"}
        onOpenChange={(o) => !o && setDialog(null)}
      />
      <PaymentDialog bill={paying} onClose={() => setPaying(null)} />
      <WithholdDialog bill={withholding} onClose={() => setWithholding(null)} />
      <ReasonDialog
        open={releasing !== null}
        onOpenChange={(o) => !o && setReleasing(null)}
        title={`Release what is withheld on ${releasing?.invoiceNumber ?? "this bill"}`}
        description={`${releasing ? formatCents(releasing.withheldCents) : ""} ex GST becomes billed and due on the bill's due date. Withheld because: ${releasing?.withheldReason ?? "no reason recorded"}.`}
        submitLabel="Release"
        onSubmit={(reason) =>
          run(
            () =>
              setBillWithheldAction({
                bill: { id: releasing!.id, type: releasing!.type },
                projectId,
                withheld: { amountCents: 0, reason, taxCents: 0 },
              }),
            "Withheld part released.",
          )
        }
      />
      <RecheckInvoiceDialog
        projectId={projectId}
        scheduleId={recheck}
        onOpenChange={(o) => !o && setRecheck(null)}
      />
      <ReasonDialog
        open={dialog === "withdraw"}
        onOpenChange={(o) => !o && setDialog(null)}
        title="Withdraw this commitment"
        description="For one entered by mistake. It stops counting anywhere; its history is kept."
        submitLabel="Withdraw"
        destructive
        onSubmit={(reason) =>
          run(
            () =>
              cancelCommitmentAction({
                key: commitment.key,
                projectId,
                reason,
                version: commitment.version,
              }),
            "Commitment withdrawn.",
          )
        }
      />
      <ReasonDialog
        open={voiding !== null}
        onOpenChange={(o) => !o && setVoiding(null)}
        title={`Void ${voiding?.invoiceNumber ?? "this bill"}`}
        description="For a bill entered twice, against the wrong commitment, or withdrawn. It stops counting; the document and history stay."
        submitLabel="Void bill"
        destructive
        onSubmit={(reason) =>
          run(
            () =>
              voidBillAction({
                billId: voiding!.id,
                projectId,
                reason,
                type: voiding!.type,
              }),
            "Bill voided.",
          )
        }
      />
      <ReasonDialog
        open={rejecting !== null}
        onOpenChange={(o) => !o && setRejecting(null)}
        title="Reject this change"
        submitLabel="Reject change"
        onSubmit={(reason) =>
          run(
            () =>
              decideCommitmentChangeAction({
                changeId: rejecting!.id,
                decision: "REJECT",
                projectId,
                reason,
                version: rejecting!.version,
              }),
            "Change rejected.",
          )
        }
      />
      <ReasonDialog
        open={removingPlan !== null}
        onOpenChange={(o) => !o && setRemovingPlan(null)}
        title="Remove this planned payment"
        description="Its amount goes back to not dated until it is planned again."
        submitLabel="Remove"
        label="Why it is removed"
        onSubmit={(reason) =>
          run(
            () =>
              cancelPlannedPaymentAction({
                planId: removingPlan!.planId!,
                projectId,
                reason,
                version: removingPlan!.version ?? 0,
              }),
            "Planned payment removed.",
          )
        }
      />
    </SectionCard>
  );
}
