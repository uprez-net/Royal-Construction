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
import { centsInput, formatCents, formatDay, parseCents } from "./money";

type Line = {
  description: string;
  amount: string;
  tax: string;
  kind: "CONTRACT" | "EXTRA";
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
      amount: centsInput(item.fields.subTotalCents),
      description: "Whole bill",
      kind: "CONTRACT",
      tax: centsInput(item.fields.totalTaxCents),
    },
  ];
}

/**
 * Approve an emailed bill: check every field, attach it to one package and
 * booking, say which lines are extras, and confirm anything doubtful. The
 * server refuses an approval that skips a check; this dialog asks for each one
 * up front so that refusal is rare.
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
  const [ackLow, setAckLow] = useState(false);
  const [ackDuplicate, setAckDuplicate] = useState(false);
  const [ackOver, setAckOver] = useState(false);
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
      setIssued(item.fields.issuedDate ?? overview.asOf);
      setDue(item.fields.dueDate ?? "");
      setSubTotal(centsInput(item.fields.subTotalCents));
      setGst(centsInput(item.fields.totalTaxCents));
      setLines(startLines(item));
      setRaiseExtra(true);
      setAckLow(false);
      setAckDuplicate(false);
      setAckOver(false);
    }
  }

  const commitment = overview.commitments.find((c) => c.key === key) ?? null;
  const subTotalCents = parseCents(subTotal);
  const gstCents = parseCents(gst);
  const extraCents = lines
    .filter((l) => l.kind === "EXTRA")
    .reduce((t, l) => t + (parseCents(l.amount) ?? 0), 0);
  const counted = (subTotalCents ?? 0) - (raiseExtra ? extraCents : 0);
  const left = commitment ? commitment.figures.leftToBillCents : 0;
  const over = commitment !== null && counted > left;
  const lowConfidence = item?.confidence.level === "LOW" && !item.original;
  const possibleDuplicate = Boolean(item?.duplicates.some((d) => !d.blocking));
  const ready =
    commitment !== null
    && scheduleId !== ""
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
      title={`Approve ${item?.tradieName ?? ""}'s bill`}
      description="Check every field against the document. Approving records the bill once, updates the package, puts its unpaid amount on its due date and replaces the planned payment it covers."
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
              lines: lines
                .filter((l) => parseCents(l.amount) !== null)
                .map((l) => ({
                  amountCents: parseCents(l.amount)!,
                  description: l.description,
                  kind: l.kind,
                  taxCents: parseCents(l.tax),
                })),
              projectId,
              raiseExtraAsChange: raiseExtra && extraCents > 0,
              scheduleId,
              version: item!.version,
            }),
          `Bill ${number} approved${due ? `, due ${formatDay(due)}` : ""}.`,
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
          options={(item?.candidateKeys ?? []).map((candidate) => ({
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
            label: `${b.label} (${formatDay(b.startDay)})`,
            value: b.id,
          }))}
        />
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
          />
          <MoneyField label="GST" value={gst} onChange={setGst} required />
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
              className="grid grid-cols-[1fr_7rem_9rem_auto] items-end gap-2"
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
                value={line.amount}
                onChange={(amount) =>
                  setLines((all) =>
                    all.map((l, i) => (i === index ? { ...l, amount } : l)),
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
            label={`Raise the ${formatCents(extraCents)} extra as an approved change on the package`}
            checked={raiseExtra}
            onChange={setRaiseExtra}
            hint="Keeps it apart from the quote, with this bill as its evidence. If the client should pay for it, raise a client variation from the Variations tab too."
          />
        ) : null}
      </fieldset>

      {commitment ? (
        <p className="rounded-lg bg-muted px-3 py-2 text-sm">
          {commitment.label}: {formatCents(commitment.figures.agreedCents)}{" "}
          agreed, {formatCents(commitment.figures.billedCents)} billed,{" "}
          {formatCents(left)} left to bill. This bill counts{" "}
          {formatCents(counted)} against it.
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
            label={`Approve ${formatCents(counted - Math.max(0, left))} over the agreed amount`}
            checked={ackOver}
            onChange={setAckOver}
            hint="Or mark the extra lines above and raise them as a change, or hold the bill and ask the tradie."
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
