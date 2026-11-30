"use client";

import { Minus, Plus } from "lucide-react";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import {
  approveInboxBillAction,
  correctInboxBillAction,
  matchUnplacedBillAction,
} from "@/lib/data/project-finance";
import type {
  FinanceInboxItem,
  FinanceUnallocatedBill,
} from "@/lib/domain/project-finance/overview";

import { CheckField, SelectField } from "./commitment-dialogs";
import { useFinance } from "./finance-context";
import { ActionDialog, MoneyField, TextField } from "./finance-dialogs";
import {
  centsInput,
  formatCents,
  formatDay,
  isBadAmount,
  parseCents,
} from "./money";

type Line = {
  description: string;
  amount: string;
  tax: string;
  kind: "CONTRACT" | "EXTRA";
  /**
   * The bill printed no lines: this one stands for the whole bill, and its
   * amount and GST are the reviewed bill's own until someone edits them.
   */
  whole?: boolean;
};

function startLines(item: FinanceInboxItem): Line[] {
  if (item.lines.length) {
    return item.lines.map((line) => ({
      amount: centsInput(line.amountCents),
      description: line.description,
      kind: "CONTRACT",
      tax: centsInput(line.taxCents),
    }));
  }
  return [
    {
      amount: "",
      description: "Whole bill",
      kind: "CONTRACT",
      tax: "",
      whole: true,
    },
  ];
}

/**
 * Approve an emailed bill: check every field, attach it to one commitment (a
 * tradie's package and booking, or a supplier's order or cost), say which
 * lines are extras, withhold any part not agreed, and confirm anything
 * doubtful. The server refuses an approval that skips a check; this dialog
 * asks for each one up front so that refusal is rare.
 */
export function ApproveBillDialog({
  item,
  onClose,
}: {
  item: FinanceInboxItem | null;
  onClose: () => void;
}) {
  const { overview, run, projectId } = useFinance();
  const [key, setKey] = useState("");
  const [scheduleId, setScheduleId] = useState("");
  const [number, setNumber] = useState("");
  const [issued, setIssued] = useState("");
  const [due, setDue] = useState("");
  const [subTotal, setSubTotal] = useState("");
  const [gst, setGst] = useState("");
  const [lines, setLines] = useState<Line[]>([]);
  const [raiseExtra, setRaiseExtra] = useState(true);
  const [withhold, setWithhold] = useState(false);
  const [withheldAmount, setWithheldAmount] = useState("");
  const [withheldGst, setWithheldGst] = useState("");
  const [withheldReason, setWithheldReason] = useState("");
  const [ackLow, setAckLow] = useState(false);
  const [ackDuplicate, setAckDuplicate] = useState(false);
  // The overrun the reviewer confirmed: a different amount asks again.
  const [ackOverCents, setAckOverCents] = useState<number | null>(null);
  const [shown, setShown] = useState<string | null>(null);
  if ((item?.id ?? null) !== shown) {
    setShown(item?.id ?? null);
    if (item) {
      const firstKey =
        item.suggestion?.commitmentKey
        ?? (item.candidateKeys.length === 1 ? item.candidateKeys[0] : "");
      const commitment = overview.commitments.find((c) => c.key === firstKey);
      setKey(firstKey);
      setScheduleId(
        item.suggestion?.scheduleId
          ?? (commitment && commitment.bookings.length === 1
            ? commitment.bookings[0].id
            : ""),
      );
      setNumber(item.fields.invoiceNumber ?? "");
      // No date read is left blank for the reviewer to enter, not guessed.
      setIssued(item.fields.issuedDate ?? "");
      setDue(item.fields.dueDate ?? "");
      setSubTotal(centsInput(item.fields.subTotalCents));
      setGst(centsInput(item.fields.totalTaxCents));
      setLines(startLines(item));
      setRaiseExtra(true);
      setWithhold(false);
      setWithheldAmount("");
      setWithheldGst("");
      setWithheldReason("");
      setAckLow(false);
      setAckDuplicate(false);
      setAckOverCents(null);
    }
  }

  const supplier = item?.sender === "SUPPLIER";
  const commitment = overview.commitments.find((c) => c.key === key) ?? null;
  const subTotalCents = parseCents(subTotal);
  const gstCents = parseCents(gst);
  // The whole-bill line follows the reviewed fields.
  const lineAmount = (l: Line) => (l.whole ? subTotal : l.amount);
  const lineTax = (l: Line) => (l.whole ? gst : l.tax);
  // A line whose amount is not a number, or an extra with none, would be
  // dropped from the approval; it is fixed or removed first.
  const badLines = lines
    .map((l, index) => ({ index, l }))
    .filter(
      ({ l }) =>
        isBadAmount(lineAmount(l))
        || isBadAmount(lineTax(l))
        || (l.kind === "EXTRA" && parseCents(lineAmount(l)) === null),
    )
    .map(({ index }) => index);
  const extraCents = lines
    .filter((l) => l.kind === "EXTRA")
    .reduce((t, l) => t + (parseCents(lineAmount(l)) ?? 0), 0);
  const withheldCents = withhold ? (parseCents(withheldAmount) ?? 0) : 0;
  const withheldTaxCents = withhold ? parseCents(withheldGst) : 0;
  // The bill's own GST on the withheld part, as a suggestion only.
  const suggestedWithheldGst =
    withheldCents > 0 && subTotalCents && gstCents !== null
      ? Math.round((gstCents * withheldCents) / subTotalCents)
      : null;
  const withholdValid =
    !withhold
    || (withheldCents > 0
      && withheldCents < (subTotalCents ?? 0)
      && withheldTaxCents !== null
      && withheldTaxCents <= (gstCents ?? 0)
      && withheldReason.trim() !== "");
  const counted =
    (subTotalCents ?? 0) - (raiseExtra ? extraCents : 0) - withheldCents;
  const left = commitment ? commitment.figures.leftToBillCents : 0;
  const over = commitment !== null && counted > left;
  const overCents = over ? counted - Math.max(0, left) : 0;
  const ackOver = over && ackOverCents === overCents;
  // The fields as they stand now: a correction that still reads as low
  // confidence is confirmed too.
  const lowConfidence = item?.confidence.level === "LOW";
  const possibleDuplicate = Boolean(item?.duplicates.some((d) => !d.blocking));
  const ready =
    commitment !== null
    && (supplier || scheduleId !== "")
    && withholdValid
    && badLines.length === 0
    && (raiseExtra ? extraCents : 0) + withheldCents <= (subTotalCents ?? 0)
    && number.trim() !== ""
    && issued !== ""
    && subTotalCents !== null
    && gstCents !== null
    && extraCents <= (subTotalCents ?? 0)
    && (!lowConfidence || ackLow)
    && (!possibleDuplicate || ackDuplicate)
    && (!over || ackOver);

  return (
    <ActionDialog
      open={item !== null}
      onOpenChange={(open) => !open && onClose()}
      title={`Approve ${item?.fromName ?? ""}'s bill`}
      description={`Check every field against the document. Approving records the bill once, updates the ${supplier ? "order or cost" : "package"}, puts its approved unpaid amount on its due date and replaces the planned payment it covers.`}
      submitLabel="Approve and attach"
      wide
      disabled={!ready}
      onSubmit={() =>
        run(
          () =>
            approveInboxBillAction({
              acknowledged: {
                lowConfidence: ackLow || undefined,
                overCommitment: ackOver || undefined,
                possibleDuplicate: ackDuplicate || undefined,
              },
              commitmentKey: key,
              fields: {
                dueDay: due || null,
                invoiceNumber: number,
                issuedDay: issued,
                notes: null,
                subTotalCents: subTotalCents!,
                taxCents: gstCents!,
              },
              inboxId: item!.id,
              // Only a contract line left wholly blank is left out; every
              // other line was checked above.
              lines: lines
                .filter((l) => parseCents(lineAmount(l)) !== null)
                .map((l) => ({
                  amountCents: parseCents(lineAmount(l))!,
                  description: l.description,
                  kind: l.kind,
                  taxCents: parseCents(lineTax(l)),
                })),
              projectId,
              raiseExtraAsChange: raiseExtra && extraCents > 0,
              scheduleId: supplier ? null : scheduleId,
              version: item!.version,
              withheld: withhold
                ? {
                    amountCents: withheldCents,
                    reason: withheldReason.trim(),
                    taxCents: withheldTaxCents ?? 0,
                  }
                : null,
            }),
          `Bill ${number} approved${withhold ? `, ${formatCents(withheldCents)} withheld` : ""}${due ? `, due ${formatDay(due)}` : ""}.`,
        )
      }
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <SelectField
          label={supplier ? "Order or cost" : "Package"}
          value={key}
          required
          onChange={(next) => {
            setKey(next);
            const chosen = overview.commitments.find((c) => c.key === next);
            setScheduleId(
              chosen && chosen.bookings.length === 1
                ? chosen.bookings[0].id
                : "",
            );
          }}
          options={(item?.candidateKeys ?? []).map((candidate) => ({
            label:
              overview.commitments.find((c) => c.key === candidate)?.label
              ?? candidate,
            value: candidate,
          }))}
        />
        {supplier ? (
          <div />
        ) : (
          <SelectField
            label="Booking it bills"
            value={scheduleId}
            required
            onChange={setScheduleId}
            options={(commitment?.bookings ?? []).map((b) => ({
              label: `${b.label} (${formatDay(b.startDay)})`,
              value: b.id,
            }))}
          />
        )}
        <TextField
          label="Invoice number"
          value={number}
          onChange={setNumber}
          required
        />
        <TextField
          label="Invoice date"
          type="date"
          value={issued}
          onChange={setIssued}
          required
        />
        <TextField
          label="Due date"
          type="date"
          value={due}
          onChange={setDue}
          hint="As printed on the bill. Empty: placed on the invoice date."
        />
        <div className="grid grid-cols-2 gap-3">
          <MoneyField
            label="Ex GST"
            value={subTotal}
            onChange={setSubTotal}
            required
            invalid={isBadAmount(subTotal)}
            hint={isBadAmount(subTotal) ? "Enter an amount." : undefined}
          />
          <MoneyField
            label="GST"
            value={gst}
            onChange={setGst}
            required
            invalid={isBadAmount(gst)}
            hint={isBadAmount(gst) ? "Enter an amount; 0 if none." : undefined}
          />
        </div>
      </div>

      <fieldset className="space-y-2">
        <legend className="text-[13px] font-semibold">
          Lines: within the agreed price, or an extra?
        </legend>
        <ul className="space-y-2">
          {lines.map((line, index) => (
            <li
              key={index}
              className="grid grid-cols-[1fr_7rem_6rem_9rem_auto] items-end gap-2"
            >
              <TextField
                label={`Line ${index + 1}`}
                value={line.description}
                onChange={(description) =>
                  setLines((all) =>
                    all.map((l, i) =>
                      i === index ? { ...l, description } : l,
                    ),
                  )
                }
              />
              <MoneyField
                label="Ex GST"
                value={lineAmount(line)}
                invalid={badLines.includes(index)}
                onChange={(amount) =>
                  setLines((all) =>
                    all.map((l, i) =>
                      i === index
                        ? { ...l, amount, tax: lineTax(l), whole: false }
                        : l,
                    ),
                  )
                }
              />
              <MoneyField
                label="GST"
                value={lineTax(line)}
                invalid={isBadAmount(lineTax(line))}
                onChange={(tax) =>
                  setLines((all) =>
                    all.map((l, i) =>
                      i === index
                        ? { ...l, amount: lineAmount(l), tax, whole: false }
                        : l,
                    ),
                  )
                }
              />
              <SelectField
                label="Looks like"
                value={line.kind}
                onChange={(kind) =>
                  setLines((all) =>
                    all.map((l, i) => (i === index ? { ...l, kind } : l)),
                  )
                }
                options={[
                  { label: "Within agreed", value: "CONTRACT" },
                  { label: "Extra", value: "EXTRA" },
                ]}
              />
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={`Remove line ${index + 1}`}
                onClick={() =>
                  setLines((all) => all.filter((_, i) => i !== index))
                }
              >
                <Minus className="size-4" aria-hidden="true" />
              </Button>
            </li>
          ))}
        </ul>
        {badLines.length ? (
          <p role="alert" className="text-xs text-destructive-ink">
            {badLines.length === 1 ? "Line" : "Lines"}{" "}
            {badLines.map((i) => i + 1).join(", ")}: enter{" "}
            {badLines.length === 1 ? "its amount" : "their amounts"} (an extra
            needs one), or remove {badLines.length === 1 ? "it" : "them"}.
          </p>
        ) : null}
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() =>
            setLines((all) => [
              ...all,
              { amount: "", description: "", kind: "EXTRA", tax: "" },
            ])
          }
        >
          <Plus className="size-4" aria-hidden="true" />
          Add a line
        </Button>
        {extraCents > 0 ? (
          <CheckField
            label={`Raise the ${formatCents(extraCents)} extra as an approved change on the ${supplier ? "order" : "package"}`}
            checked={raiseExtra}
            onChange={setRaiseExtra}
            hint="Keeps it apart from the quote, with this bill as its evidence. If the client should pay for it, raise a client variation from the Variations tab too. If it is not agreed, withhold it below instead."
          />
        ) : null}
      </fieldset>

      <fieldset className="space-y-2">
        <legend className="sr-only">Approve only part</legend>
        <CheckField
          label="Approve only part of this bill"
          checked={withhold}
          onChange={(next) => {
            setWithhold(next);
            if (next && !withheldAmount && extraCents > 0 && !raiseExtra) {
              setWithheldAmount(centsInput(extraCents));
            }
          }}
          hint="The part withheld is not billed, not due and not paid. It stays on the bill, visible, until it is released. Nothing is sent to the sender."
        />
        {withhold ? (
          <div className="grid gap-3 sm:grid-cols-[9rem_9rem_1fr]">
            <MoneyField
              label="Withheld, ex GST"
              value={withheldAmount}
              onChange={setWithheldAmount}
              required
            />
            <MoneyField
              label="GST on it"
              value={withheldGst}
              onChange={setWithheldGst}
              required
              hint={
                suggestedWithheldGst !== null
                  ? `At the bill's own GST: ${formatCents(suggestedWithheldGst)}`
                  : undefined
              }
            />
            <TextField
              label="Why it is not approved"
              value={withheldReason}
              onChange={setWithheldReason}
              required
            />
          </div>
        ) : null}
      </fieldset>

      {commitment ? (
        <p className="rounded-lg bg-muted px-3 py-2 text-sm">
          {commitment.label}: {formatCents(commitment.figures.agreedCents)}{" "}
          agreed, {formatCents(commitment.figures.billedCents)} billed,{" "}
          {formatCents(left)} left to bill. This bill counts{" "}
          {formatCents(counted)} against it
          {withheldCents > 0
            ? `, with ${formatCents(withheldCents)} withheld`
            : ""}
          .
        </p>
      ) : null}

      <div className="space-y-2">
        {lowConfidence ? (
          <CheckField
            label="I have checked every field against the document"
            checked={ackLow}
            onChange={setAckLow}
            hint={`The read was low confidence: ${item?.confidence.reasons.join("; ")}.`}
          />
        ) : null}
        {possibleDuplicate ? (
          <CheckField
            label="This is a different bill, not a duplicate"
            checked={ackDuplicate}
            onChange={setAckDuplicate}
            hint={item?.duplicates
              .filter((d) => !d.blocking)
              .map((d) => d.label)
              .join(" ")}
          />
        ) : null}
        {over ? (
          <CheckField
            label={`Approve ${formatCents(overCents)} over the agreed amount`}
            checked={ackOver}
            onChange={(checked) => setAckOverCents(checked ? overCents : null)}
            hint="Or mark the extra lines above and raise them as a change, withhold the part not agreed, or hold the bill and ask the sender."
          />
        ) : null}
      </div>
    </ActionDialog>
  );
}

/** Correct what was read off an emailed bill; the first read is kept beside it. */
export function CorrectBillDialog({
  item,
  onClose,
}: {
  item: FinanceInboxItem | null;
  onClose: () => void;
}) {
  const { run, projectId } = useFinance();
  const [number, setNumber] = useState("");
  const [issued, setIssued] = useState("");
  const [due, setDue] = useState("");
  const [subTotal, setSubTotal] = useState("");
  const [gst, setGst] = useState("");
  const [shown, setShown] = useState<string | null>(null);
  if ((item?.id ?? null) !== shown) {
    setShown(item?.id ?? null);
    if (item) {
      setNumber(item.fields.invoiceNumber ?? "");
      setIssued(item.fields.issuedDate ?? "");
      setDue(item.fields.dueDate ?? "");
      setSubTotal(centsInput(item.fields.subTotalCents));
      setGst(centsInput(item.fields.totalTaxCents));
    }
  }
  return (
    <ActionDialog
      open={item !== null}
      onOpenChange={(open) => !open && onClose()}
      title="Correct what was read"
      description="The values first read off the document are kept and shown beside your correction."
      submitLabel="Save correction"
      onSubmit={() =>
        run(
          () =>
            correctInboxBillAction({
              fields: {
                dueDay: due || null,
                invoiceNumber: number.trim() || null,
                issuedDay: issued || null,
                subTotalCents: parseCents(subTotal),
                taxCents: parseCents(gst),
              },
              inboxId: item!.id,
              projectId,
              version: item!.version,
            }),
          "Correction saved.",
        )
      }
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <TextField label="Invoice number" value={number} onChange={setNumber} />
        <TextField
          label="Invoice date"
          type="date"
          value={issued}
          onChange={setIssued}
        />
        <TextField label="Due date" type="date" value={due} onChange={setDue} />
        <div />
        <MoneyField label="Ex GST" value={subTotal} onChange={setSubTotal} />
        <MoneyField label="GST" value={gst} onChange={setGst} />
      </div>
    </ActionDialog>
  );
}

export function MatchBillDialog({
  bill,
  onClose,
}: {
  bill: FinanceUnallocatedBill | null;
  onClose: () => void;
}) {
  const { overview, run, projectId } = useFinance();
  const [key, setKey] = useState("");
  const [scheduleId, setScheduleId] = useState("");
  const [shown, setShown] = useState<string | null>(null);
  if ((bill?.id ?? null) !== shown) {
    setShown(bill?.id ?? null);
    const only = bill?.candidateKeys.length === 1 ? bill.candidateKeys[0] : "";
    setKey(only);
    const commitment = overview.commitments.find((c) => c.key === only);
    setScheduleId(
      commitment && commitment.bookings.length === 1
        ? commitment.bookings[0].id
        : "",
    );
  }
  const commitment = overview.commitments.find((c) => c.key === key) ?? null;
  return (
    <ActionDialog
      open={bill !== null}
      onOpenChange={(open) => !open && onClose()}
      title={`Match ${bill?.invoiceNumber ?? "this bill"} to a package`}
      description={`${bill?.tradieName ?? ""} · ${bill ? formatCents(bill.subTotalCents) : ""} ex GST. Once matched it counts against the package and replaces its planned payment.`}
      submitLabel="Match"
      disabled={!key || !scheduleId}
      onSubmit={() =>
        run(
          () =>
            matchUnplacedBillAction({
              commitmentKey: key,
              invoiceId: bill!.id,
              projectId,
              scheduleId,
            }),
          "Bill matched.",
        )
      }
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <SelectField
          label="Package"
          value={key}
          required
          onChange={(next) => {
            setKey(next);
            const chosen = overview.commitments.find((c) => c.key === next);
            setScheduleId(
              chosen && chosen.bookings.length === 1
                ? chosen.bookings[0].id
                : "",
            );
          }}
          options={(bill?.candidateKeys ?? []).map((candidate) => ({
            label:
              overview.commitments.find((c) => c.key === candidate)?.label
              ?? candidate,
            value: candidate,
          }))}
        />
        <SelectField
          label="Booking it bills"
          value={scheduleId}
          required
          onChange={setScheduleId}
          options={(commitment?.bookings ?? []).map((b) => ({
            label: b.label,
            value: b.id,
          }))}
        />
      </div>
    </ActionDialog>
  );
}
