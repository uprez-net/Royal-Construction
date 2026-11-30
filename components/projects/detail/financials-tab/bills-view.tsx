"use client";

import { AlertTriangle, FileText } from "lucide-react";
import { useState } from "react";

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
  holdInboxBillAction,
  rejectInboxBillAction,
} from "@/lib/data/project-finance";
import type {
  FinanceInboxItem,
  FinanceUnallocatedBill,
} from "@/lib/domain/project-finance/overview";
import { fileHref } from "@/lib/files/file-href";
import { cn } from "@/lib/utils";

import {
  ApproveBillDialog,
  CorrectBillDialog,
  MatchBillDialog,
} from "./bill-dialogs";
import { useFinance } from "./finance-context";
import { ReasonDialog } from "./finance-dialogs";
import { formatCents, formatDay, formatDollars } from "./money";

const CONFIDENCE_TONE = {
  HIGH: "success",
  LOW: "danger",
  MEDIUM: "warning",
} as const;
const CONFIDENCE_WORD = { HIGH: "High", LOW: "Low", MEDIUM: "Medium" } as const;

export function BillsView() {
  const { overview, run, projectId } = useFinance();
  const { bills } = overview;
  const [approving, setApproving] = useState<FinanceInboxItem | null>(null);
  const [correcting, setCorrecting] = useState<FinanceInboxItem | null>(null);
  const [holding, setHolding] = useState<FinanceInboxItem | null>(null);
  const [rejecting, setRejecting] = useState<FinanceInboxItem | null>(null);
  const [matching, setMatching] = useState<FinanceUnallocatedBill | null>(null);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2 text-sm" role="status">
        {bills.pendingCount ? (
          <>
            <StatusPill tone="warning">{bills.pendingCount} waiting</StatusPill>
            <span className="text-muted-foreground">
              {formatDollars(bills.pendingCents)} ex GST not yet in the cash
              forecast
              {bills.unknownAmountCount
                ? ` · ${bills.unknownAmountCount} with no amount read`
                : ""}
            </span>
          </>
        ) : (
          <StatusPill tone="success">No emailed bills waiting</StatusPill>
        )}
      </div>
      <p className="text-xs text-muted-foreground">
        Bills arrive from the office mailboxes, read off their attachment: from
        tradies, and from suppliers listed under Admin, Suppliers. A
        supplier&apos;s bill is placed by the order number it quotes. Tradie
        bills also arrive from Xero, and an email copy and a Xero copy of one
        bill are matched by tradie and invoice number, so it is recorded once.
        Nothing here counts until it is approved; approving puts its approved
        amount on its due date and replaces the planned payment it covers. Part
        of a bill can be withheld with a reason. Nothing is ever sent to the
        tradie or supplier from here.
      </p>

      {bills.inbox.map((item, index) => (
        <InboxCard
          key={item.id}
          item={item}
          primary={index === 0}
          onApprove={() => setApproving(item)}
          onCorrect={() => setCorrecting(item)}
          onHold={() => setHolding(item)}
          onReject={() => setRejecting(item)}
        />
      ))}

      <SectionCard
        title="Recorded bills not matched to a package"
        description="Known to be this project's -- usually a Xero bill with no booking reference -- but not yet attached to a tradie's package. They count nowhere until matched."
        flush
      >
        {bills.unallocated.length === 0 ? (
          <p className="px-4 pb-4 text-sm text-muted-foreground sm:px-5">
            Every recorded bill is matched.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[640px] border-collapse">
              <thead className={TABLE_HEAD_ROW_CLASS}>
                <tr>
                  {[
                    "Tradie",
                    "Bill",
                    "Source",
                    "Issued",
                    "Due",
                    "Ex GST",
                    "",
                  ].map((h) => (
                    <th
                      key={h}
                      scope="col"
                      className={cn(
                        TABLE_HEAD_CELL_CLASS,
                        h === "Ex GST" && "text-right",
                      )}
                    >
                      {h || <span className="sr-only">Actions</span>}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {bills.unallocated.map((bill) => (
                  <tr key={bill.id} className={TABLE_ROW_CLASS}>
                    <td className={TABLE_CELL_CLASS}>{bill.tradieName}</td>
                    <td className={cn(TABLE_CELL_CLASS, "font-mono")}>
                      {bill.invoiceNumber ?? "No number"}
                    </td>
                    <td className={TABLE_CELL_CLASS}>
                      {bill.source === "XERO" ? "Xero" : "Entered here"}
                    </td>
                    <td className={cn(TABLE_CELL_CLASS, "font-mono")}>
                      {formatDay(bill.issuedDay)}
                    </td>
                    <td className={cn(TABLE_CELL_CLASS, "font-mono")}>
                      {formatDay(bill.dueDay)}
                    </td>
                    <td
                      className={cn(TABLE_CELL_CLASS, "text-right font-mono")}
                    >
                      {formatCents(bill.subTotalCents)}
                    </td>
                    <td className={TABLE_CELL_CLASS}>
                      {bill.candidateKeys.length ? (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => setMatching(bill)}
                        >
                          Match to package
                        </Button>
                      ) : (
                        <span className="text-xs text-muted-foreground">
                          No package for this tradie here: schedule them first
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </SectionCard>

      <ApproveBillDialog item={approving} onClose={() => setApproving(null)} />
      <CorrectBillDialog
        item={correcting}
        onClose={() => setCorrecting(null)}
      />
      <MatchBillDialog bill={matching} onClose={() => setMatching(null)} />
      <ReasonDialog
        open={holding !== null}
        onOpenChange={(o) => !o && setHolding(null)}
        title={`Hold ${holding?.fields.invoiceNumber ?? "this bill"}`}
        description="It stays out of every figure until approved or rejected. Nobody outside the office is told."
        submitLabel="Hold bill"
        onSubmit={(reason) =>
          run(
            () =>
              holdInboxBillAction({
                inboxId: holding!.id,
                projectId,
                reason,
                version: holding!.version,
              }),
            "Bill held.",
          )
        }
      />
      <ReasonDialog
        open={rejecting !== null}
        onOpenChange={(o) => !o && setRejecting(null)}
        title={`Reject ${rejecting?.fields.invoiceNumber ?? "this bill"}`}
        description="For a duplicate, a wrong bill, or one that is not this job's. The document and its history are kept, and nothing is sent to the sender."
        submitLabel="Reject bill"
        destructive
        onSubmit={(reason) =>
          run(
            () =>
              rejectInboxBillAction({
                inboxId: rejecting!.id,
                projectId,
                reason,
                version: rejecting!.version,
              }),
            "Bill rejected.",
          )
        }
      />
    </div>
  );
}

function InboxCard({
  item,
  primary,
  onApprove,
  onCorrect,
  onHold,
  onReject,
}: {
  item: FinanceInboxItem;
  /** One primary action per view: the oldest bill's. */
  primary: boolean;
  onApprove: () => void;
  onCorrect: () => void;
  onHold: () => void;
  onReject: () => void;
}) {
  const { overview } = useFinance();
  const suggested = item.suggestion
    ? overview.commitments.find((c) => c.key === item.suggestion!.commitmentKey)
    : null;
  const { fields } = item;
  const blocking = item.duplicates.some((d) => d.blocking);
  const received = new Date(item.receivedAt).toLocaleDateString("en-AU", {
    day: "numeric",
    month: "short",
    timeZone: overview.timeZone,
  });
  const overBy =
    suggested && fields.subTotalCents !== null
      ? fields.subTotalCents - Math.max(0, suggested.figures.leftToBillCents)
      : null;

  return (
    <article
      aria-labelledby={`bill-${item.id}`}
      className="overflow-hidden rounded-xl bg-card shadow-sm ring-1 ring-foreground/4"
    >
      <header className="flex flex-wrap justify-between gap-3 border-b border-border px-4 py-3 sm:px-5">
        <div className="min-w-0">
          <h3
            id={`bill-${item.id}`}
            className="flex flex-wrap items-center gap-2 font-semibold"
          >
            {item.fromName}
            <StatusPill tone="info">
              {item.sender === "SUPPLIER" ? "Supplier" : "Tradie"}
            </StatusPill>
            {item.order ? (
              <span className="font-mono text-xs font-normal text-muted-foreground">
                {item.order.reference}
              </span>
            ) : null}
            <StatusPill tone={item.status === "HELD" ? "warning" : "neutral"}>
              {item.status === "HELD" ? "Held" : "Waiting"}
            </StatusPill>
          </h3>
          <p className="text-xs text-muted-foreground">
            {item.mailbox === "ADMIN" ? "admin" : "info"} mailbox · read from
            the attachment · received {received} ·{" "}
            <span className="font-mono">
              {fields.invoiceNumber ?? "no number read"}
            </span>
          </p>
          {item.reason ? (
            <p className="text-xs text-warning-ink">Held: {item.reason}</p>
          ) : null}
        </div>
        <div className="text-right">
          <p className="font-mono text-lg font-medium tabular-nums">
            {fields.subTotalCents === null
              ? "No amount read"
              : formatCents(fields.subTotalCents)}{" "}
            <span className="font-sans text-xs text-muted-foreground">
              ex GST
            </span>
          </p>
          <p className="text-xs text-muted-foreground">
            {fields.totalCents === null
              ? ""
              : `${formatCents(fields.totalCents)} inc GST · `}
            due {fields.dueDate ? formatDay(fields.dueDate) : "not read"}
          </p>
        </div>
      </header>

      <div className="space-y-3 px-4 py-3 text-sm sm:px-5">
        <p className="flex flex-wrap items-center gap-2">
          <span className="text-muted-foreground">
            Read confidence (field check):
          </span>
          <StatusPill tone={CONFIDENCE_TONE[item.confidence.level]}>
            {CONFIDENCE_WORD[item.confidence.level]}
          </StatusPill>
          {item.confidence.reasons.length ? (
            <span className="text-xs text-muted-foreground">
              {item.confidence.reasons.join(" · ")}
            </span>
          ) : null}
          {item.original ? (
            <span className="text-xs text-muted-foreground">
              · corrected by the office (first read:{" "}
              {item.original.invoiceNumber ?? "no number"},{" "}
              {item.original.subTotalCents === null
                ? "no amount"
                : formatCents(item.original.subTotalCents)}
              )
            </span>
          ) : (
            <span className="text-xs text-muted-foreground">
              · every value is unverified until checked
            </span>
          )}
        </p>

        {item.lines.length ? (
          <table className="w-full border-collapse">
            <caption className="sr-only">Lines read from the bill</caption>
            <thead className={TABLE_HEAD_ROW_CLASS}>
              <tr>
                <th scope="col" className={TABLE_HEAD_CELL_CLASS}>
                  Line read from the bill
                </th>
                <th
                  scope="col"
                  className={cn(TABLE_HEAD_CELL_CLASS, "text-right")}
                >
                  Ex GST
                </th>
                <th
                  scope="col"
                  className={cn(TABLE_HEAD_CELL_CLASS, "text-right")}
                >
                  GST
                </th>
              </tr>
            </thead>
            <tbody>
              {item.lines.map((line, index) => (
                <tr key={index} className={TABLE_ROW_CLASS}>
                  <td className={TABLE_CELL_CLASS}>
                    {line.description || "—"}
                  </td>
                  <td className={cn(TABLE_CELL_CLASS, "text-right font-mono")}>
                    {line.amountCents === null
                      ? "—"
                      : formatCents(line.amountCents)}
                  </td>
                  <td className={cn(TABLE_CELL_CLASS, "text-right font-mono")}>
                    {line.taxCents === null ? "—" : formatCents(line.taxCents)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p className="text-xs text-muted-foreground">
            No separate lines were read.
          </p>
        )}

        <p>
          <span className="text-muted-foreground">
            {item.sender === "SUPPLIER"
              ? "Suggested order or cost: "
              : "Suggested package: "}
          </span>
          {suggested ? (
            <>
              <strong>{suggested.label}</strong>{" "}
              <StatusPill tone={CONFIDENCE_TONE[item.suggestion!.level]}>
                {CONFIDENCE_WORD[item.suggestion!.level]} confidence
              </StatusPill>
              <span className="block text-xs text-muted-foreground">
                {item.suggestion!.basis}
              </span>
              {overBy !== null && overBy > 0 ? (
                <span className="mt-1 flex items-center gap-1 text-xs font-medium text-warning-ink">
                  <AlertTriangle className="size-3.5" aria-hidden="true" />
                  {formatCents(overBy)} more than is left to bill on it: mark
                  the extra lines when approving.
                </span>
              ) : null}
            </>
          ) : (
            <StatusPill tone="danger">
              {item.candidateKeys.length
                ? item.sender === "SUPPLIER"
                  ? "Choose the order or cost when approving"
                  : "Choose the package when approving"
                : item.sender === "SUPPLIER"
                  ? "No supplier order or cost on this project yet"
                  : "No package for this tradie on this project"}
            </StatusPill>
          )}
        </p>

        {item.duplicates.map((duplicate) => (
          <p
            key={duplicate.label}
            className={cn(
              "flex items-center gap-1.5 text-xs font-medium",
              duplicate.blocking ? "text-destructive-ink" : "text-warning-ink",
            )}
          >
            <AlertTriangle className="size-3.5" aria-hidden="true" />
            {duplicate.blocking ? "Duplicate: " : "Possible duplicate: "}
            {duplicate.label}
          </p>
        ))}
      </div>

      <footer className="flex flex-wrap items-center gap-2 border-t border-border bg-muted/40 px-4 py-2.5 sm:px-5">
        <Button
          type="button"
          size="sm"
          variant={primary ? "default" : "outline"}
          onClick={onApprove}
          disabled={blocking || item.candidateKeys.length === 0}
        >
          Review and approve
        </Button>
        <Button type="button" variant="outline" size="sm" onClick={onCorrect}>
          Correct what was read
        </Button>
        {item.status === "PENDING" ? (
          <Button type="button" variant="outline" size="sm" onClick={onHold}>
            Hold
          </Button>
        ) : null}
        <Button type="button" variant="ghost" size="sm" onClick={onReject}>
          Reject
        </Button>
        <a
          href={fileHref(item.documentUrl)}
          target="_blank"
          rel="noreferrer"
          className="ml-auto inline-flex items-center gap-1 text-xs font-medium text-royal-gold-ink-text underline-offset-2 hover:underline"
        >
          <FileText className="size-3.5" aria-hidden="true" />
          {item.documentName}
        </a>
      </footer>
    </article>
  );
}
