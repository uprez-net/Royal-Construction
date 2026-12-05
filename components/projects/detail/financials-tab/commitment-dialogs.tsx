"use client";

import { Minus, Plus } from "lucide-react";
import { useId, useState } from "react";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  addCommitmentChangeAction,
  addPlannedPaymentAction,
  correctEarnedValueAction,
  createCommitmentAction,
  createTradieCommitmentAction,
  recordBillPaymentAction,
  setBillWithheldAction,
  setCommitmentAllocationsAction,
  updateCommitmentAction,
  updatePlannedPaymentAction,
} from "@/lib/data/project-finance";
import type {
  CommitmentBillInput,
  PlanLine,
} from "@/lib/domain/project-finance/commitment-rules";
import type { FinanceCommitment } from "@/lib/domain/project-finance/overview";

import {
  CHANGE_CATEGORY_LABELS,
  SUPPLY_MODE_LABELS,
  useFinance,
} from "./finance-context";
import { ActionDialog, Field, MoneyField, TextField } from "./finance-dialogs";
import { centsInput, formatCents, isBadAmount, parseCents } from "./money";

type SupplyMode = keyof typeof SUPPLY_MODE_LABELS;

function SelectField<T extends string>({
  label,
  value,
  onChange,
  options,
  required,
  placeholder,
}: {
  label: string;
  value: T | "";
  onChange: (value: T) => void;
  options: readonly { value: T; label: string }[];
  required?: boolean;
  placeholder?: string;
}) {
  const id = useId();
  return (
    <Field label={label} htmlFor={id} required={required}>
      <Select value={value} onValueChange={(next) => onChange(next as T)}>
        <SelectTrigger
          id={id}
          className="w-full"
          aria-required={required || undefined}
        >
          <SelectValue placeholder={placeholder ?? "Choose"} />
        </SelectTrigger>
        <SelectContent>
          {options.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </Field>
  );
}

function CheckField({
  label,
  checked,
  onChange,
  hint,
}: {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  hint?: string;
}) {
  const id = useId();
  return (
    <div className="flex items-start gap-2">
      <Checkbox
        id={id}
        checked={checked}
        onCheckedChange={(value) => onChange(value === true)}
      />
      <div className="space-y-0.5">
        <Label htmlFor={id} className="text-sm font-medium">
          {label}
        </Label>
        {hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
      </div>
    </div>
  );
}

export { CheckField, SelectField };

/** Re-run `reset` each time the dialog opens. */
function useOnOpen(open: boolean, reset: () => void) {
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) reset();
  }
}

/**
 * The commitment as the form was filled from it: its key, and the version
 * read when the dialog opened. A save from a form opened before someone
 * else's change is then refused as stale, not written over it with values
 * nobody re-read.
 */
function useOpenedRef(open: boolean, commitment: FinanceCommitment) {
  const [version, setVersion] = useState(commitment.version);
  useOnOpen(open, () => setVersion(commitment.version));
  return { key: commitment.key, version };
}

// ---- create and edit -----------------------------------------------------------

export function CreateCommitmentDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { run, projectId, openView } = useFinance();
  const [kind, setKind] = useState<"SUPPLIER" | "PROJECT_COST">("SUPPLIER");
  const [description, setDescription] = useState("");
  const [supplier, setSupplier] = useState("");
  const [email, setEmail] = useState("");
  const [mode, setMode] = useState<SupplyMode>("SUPPLY_ONLY");
  const [amount, setAmount] = useState("");
  const [tax, setTax] = useState("");
  const [terms, setTerms] = useState("");
  const [payDay, setPayDay] = useState("");
  const [estimate, setEstimate] = useState("");
  useOnOpen(open, () => {
    setEstimate("");
    setKind("SUPPLIER");
    setDescription("");
    setSupplier("");
    setEmail("");
    setMode("SUPPLY_ONLY");
    setAmount("");
    setTax("");
    setTerms("");
    setPayDay("");
  });
  const amountCents = parseCents(amount);
  const taxCents = parseCents(tax);
  const estimateInvalid = isBadAmount(estimate);
  return (
    <ActionDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Add a supplier order or project cost"
      description="Entered by hand until supplier orders are placed in the app. A tradie's package comes from their quote instead."
      submitLabel="Add commitment"
      wide
      disabled={
        amountCents === null
        || !description.trim()
        || !supplier.trim()
        || estimateInvalid
      }
      onSubmit={async () => {
        const outcome = await run(
          () =>
            createCommitmentAction({
              baseCents: amountCents,
              baseTaxCents: taxCents,
              description,
              estimatedCents: parseCents(estimate),
              expectedPaymentDay: payDay || null,
              kind,
              projectId,
              supplierEmail: email.trim() || null,
              supplierName: supplier,
              supplyMode: kind === "PROJECT_COST" ? "PROJECT_COST" : mode,
              terms: terms.trim() || null,
            }),
          "Commitment added.",
        );
        if (outcome.ok) openView("commitments");
        return outcome;
      }}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <SelectField
          label="Kind"
          value={kind}
          onChange={setKind}
          required
          options={[
            { label: "Supplier order (paid direct)", value: "SUPPLIER" },
            {
              label: "Project cost (fees, insurance, engineer)",
              value: "PROJECT_COST",
            },
          ]}
        />
        {kind === "SUPPLIER" ? (
          <SelectField
            label="Supply mode"
            value={mode}
            onChange={setMode}
            required
            options={[
              { label: SUPPLY_MODE_LABELS.SUPPLY_ONLY, value: "SUPPLY_ONLY" },
              {
                label: SUPPLY_MODE_LABELS.SUPPLY_AND_INSTALL,
                value: "SUPPLY_AND_INSTALL",
              },
            ]}
          />
        ) : (
          <div />
        )}
        <TextField
          label="What it is for"
          value={description}
          onChange={setDescription}
          required
        />
        <TextField
          label="Who is paid"
          value={supplier}
          onChange={setSupplier}
          required
        />
        <MoneyField
          label="Estimated amount ex GST"
          value={estimate}
          onChange={setEstimate}
          invalid={estimateInvalid}
          hint={
            estimateInvalid
              ? "Enter an amount, or leave it empty."
              : "What the offer's cost schedule allowed for it, if known."
          }
        />
        <MoneyField
          label="Amount ex GST"
          value={amount}
          onChange={setAmount}
          required
        />
        <MoneyField
          label="GST on it"
          value={tax}
          onChange={setTax}
          hint="As the quote or order states. Leave empty if it does not say."
        />
        <TextField
          label="Payment terms"
          value={terms}
          onChange={setTerms}
          hint="e.g. 30 days, on order, account."
        />
        <TextField
          label="Expected payment date"
          type="date"
          value={payDay}
          onChange={setPayDay}
          hint="Puts the whole amount on the calendar. Without it the amount shows as not dated."
        />
        <TextField
          label="Supplier email"
          type="email"
          value={email}
          onChange={setEmail}
          className="sm:col-span-2"
        />
      </div>
    </ActionDialog>
  );
}

/**
 * Add a tradie the office has engaged on an activity, outside the app's
 * bookings: stage, then activity, then trade, then the tradie listed under it.
 * The activity's budget from the cost schedule is shown, not typed in: left
 * empty, the estimate is read from it, shared evenly with anyone else on the
 * activity. Only an estimate the office types is stored.
 */
export function CreateTradieCommitmentDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { run, projectId, openView, overview } = useFinance();
  const [stage, setStage] = useState("");
  const [activityId, setActivityId] = useState("");
  const [trade, setTrade] = useState("");
  const [tradieId, setTradieId] = useState("");
  const [estimate, setEstimate] = useState("");
  const [quoted, setQuoted] = useState("");
  const [quotedTax, setQuotedTax] = useState("");
  const [paid, setPaid] = useState("");
  const [paidDay, setPaidDay] = useState("");
  useOnOpen(open, () => {
    setStage("");
    setActivityId("");
    setTrade("");
    setTradieId("");
    setEstimate("");
    setQuoted("");
    setQuotedTax("");
    setPaid("");
    setPaidDay("");
  });

  const stages = overview.contract.stages.filter((s) =>
    overview.milestones.some((m) => m.stage === s.stage),
  );
  const activities = overview.milestones.filter((m) => m.stage === stage);
  const activity = overview.milestones.find((m) => m.id === activityId);
  const sameTrade = (a: string, b: string) =>
    a.trim().toLowerCase() === b.trim().toLowerCase();
  // The trades the build sequence names for the activity, or any trade when
  // it names none.
  const trades = activity
    ? activity.trades.length
      ? activity.trades
      : overview.tradeTypes
    : [];
  const tradies = trade
    ? overview.tradies.filter((t) => t.trades.some((x) => sameTrade(x, trade)))
    : [];

  const chooseStage = (next: string) => {
    setStage(next);
    setActivityId("");
    setTrade("");
    setTradieId("");
  };
  const chooseActivity = (next: string) => {
    setActivityId(next);
    const chosen = overview.milestones.find((m) => m.id === next);
    // One trade named: it is the trade.
    setTrade(chosen?.trades.length === 1 ? chosen.trades[0] : "");
    setTradieId("");
  };
  const chooseTrade = (next: string) => {
    setTrade(next);
    setTradieId("");
  };

  const quotedCents = parseCents(quoted);
  const paidCents = paid.trim() ? parseCents(paid) : 0;
  const invalid =
    isBadAmount(estimate)
    || isBadAmount(quotedTax)
    || paidCents === null
    || (paidCents > 0 && !paidDay)
    || (paidCents === 0 && Boolean(paidDay));

  return (
    <ActionDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Add a tradie"
      description="A tradie engaged on an activity, with their quote and what has been paid to them so far. A tradie booked through the app already has their package here from the booking."
      submitLabel="Add tradie"
      wide
      disabled={
        !activityId || !trade || !tradieId || quotedCents === null || invalid
      }
      onSubmit={async () => {
        const outcome = await run(
          () =>
            createTradieCommitmentAction({
              estimatedCents: parseCents(estimate),
              lastPaidDay: paidDay || null,
              milestoneId: activityId,
              paidCents: paidCents ?? 0,
              projectId,
              quotedCents,
              quotedTaxCents: parseCents(quotedTax),
              trade,
              tradieId,
            }),
          "Tradie added.",
        );
        if (outcome.ok) openView("commitments");
        return outcome;
      }}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <SelectField
          label="Start milestone"
          value={stage}
          onChange={chooseStage}
          required
          placeholder="Choose the stage"
          options={stages.map((s) => ({ label: s.label, value: s.stage }))}
        />
        <SelectField
          label="Activity"
          value={activityId}
          onChange={chooseActivity}
          required
          placeholder={stage ? "Choose the activity" : "Choose the stage first"}
          options={activities.map((m) => ({
            label:
              m.budgetCents > 0
                ? `${m.name} · ${formatCents(m.budgetCents)}`
                : m.name,
            value: m.id,
          }))}
        />
        <SelectField
          label="Trade category"
          value={trade}
          onChange={chooseTrade}
          required
          placeholder={
            activityId ? "Choose the trade" : "Choose the activity first"
          }
          options={trades.map((t) => ({ label: t, value: t }))}
        />
        <SelectField
          label="Tradie"
          value={tradieId}
          onChange={setTradieId}
          required
          placeholder={
            !trade
              ? "Choose the trade first"
              : tradies.length
                ? "Choose the tradie"
                : "No tradie is listed under this trade"
          }
          options={tradies.map((t) => ({ label: t.name, value: t.id }))}
        />
        <MoneyField
          label="Estimated amount ex GST"
          value={estimate}
          onChange={setEstimate}
          invalid={isBadAmount(estimate)}
          hint={
            isBadAmount(estimate)
              ? "Enter an amount, or leave it empty."
              : activity && activity.budgetCents > 0
                ? `Empty: the cost schedule's ${formatCents(activity.budgetCents)} for ${activity.name}, shared with anyone else on it.`
                : "Empty: read from the cost schedule's budget for the activity."
          }
        />
        <MoneyField
          label="Quoted amount ex GST"
          value={quoted}
          onChange={setQuoted}
          required
        />
        <MoneyField
          label="GST on the quote"
          value={quotedTax}
          onChange={setQuotedTax}
          invalid={isBadAmount(quotedTax)}
          hint="As the quote states. Leave empty if it does not say."
        />
        <MoneyField
          label="Amount paid to date (inc GST)"
          value={paid}
          onChange={setPaid}
          invalid={paidCents === null}
          hint="Everything paid to the tradie for this so far, as it left the bank."
        />
        <TextField
          label="Last payment date"
          type="date"
          value={paidDay}
          onChange={setPaidDay}
          required={Boolean(paidCents)}
          hint={
            paidCents === 0 && paidDay
              ? "Enter the amount paid, or clear the date."
              : "The day the last payment was made."
          }
        />
      </div>
    </ActionDialog>
  );
}

export function EditCommitmentDialog({
  commitment,
  open,
  onOpenChange,
}: {
  commitment: FinanceCommitment;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { run, projectId } = useFinance();
  const ref = useOpenedRef(open, commitment);
  const editableBase = commitment.source !== "BOOKINGS";
  const [description, setDescription] = useState("");
  const [supplier, setSupplier] = useState("");
  const [email, setEmail] = useState("");
  const [mode, setMode] = useState<SupplyMode | "">("");
  const [terms, setTerms] = useState("");
  const [amount, setAmount] = useState("");
  const [tax, setTax] = useState("");
  const [reason, setReason] = useState("");
  const [estimate, setEstimate] = useState("");
  const typedEstimate =
    commitment.estimate?.source === "TYPED" ? commitment.estimate.cents : null;
  useOnOpen(open, () => {
    setEstimate(centsInput(typedEstimate));
    setDescription(commitment.description);
    setSupplier(commitment.supplierName ?? "");
    setEmail(commitment.supplierEmail ?? "");
    setMode(commitment.supplyMode ?? "");
    setTerms(commitment.terms ?? "");
    setAmount(commitment.baseKnown ? centsInput(commitment.baseCents) : "");
    setTax(centsInput(commitment.baseTaxCents));
    setReason("");
  });
  const amountCents = parseCents(amount);
  // Typed, but not an amount: refused rather than saved as no change.
  const amountInvalid = editableBase && isBadAmount(amount);
  const taxInvalid = editableBase && isBadAmount(tax);
  const baseChanged =
    editableBase
    && amountCents !== null
    && (!commitment.baseKnown
      || amountCents !== commitment.baseCents
      || parseCents(tax) !== commitment.baseTaxCents);
  const needsReason = baseChanged && commitment.baseKnown;
  const estimateInvalid = isBadAmount(estimate);
  const estimateCents = parseCents(estimate);
  // Empty goes back to the cost schedule's figure; unchanged sends nothing.
  const estimateChanged = !estimateInvalid && estimateCents !== typedEstimate;
  return (
    <ActionDialog
      open={open}
      onOpenChange={onOpenChange}
      title={`Edit ${commitment.label}`}
      description={
        editableBase
          ? commitment.source === "HBCF"
            ? "The HBCF papers print the contract value insured, not the premium, so the premium is entered here against them. A correction keeps the earlier figure in the history."
            : undefined
          : "A booked tradie's package is priced by their quote. To change what they are paid, add a change."
      }
      submitLabel="Save"
      wide
      disabled={
        (needsReason && !reason.trim())
        || amountInvalid
        || taxInvalid
        || estimateInvalid
      }
      onSubmit={() =>
        run(
          () =>
            updateCommitmentAction({
              ...ref,
              ...(estimateChanged ? { estimatedCents: estimateCents } : {}),
              ...(baseChanged
                ? {
                    base: {
                      cents: amountCents,
                      reason: reason.trim() || null,
                      taxCents: parseCents(tax),
                    },
                  }
                : {}),
              description,
              projectId,
              supplierEmail:
                commitment.kind === "TRADE" ? undefined : email.trim() || null,
              supplierName:
                commitment.kind === "TRADE"
                  ? undefined
                  : supplier.trim() || null,
              supplyMode: mode || null,
              terms: terms.trim() || null,
            }),
          "Saved.",
        )
      }
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <TextField
          label="Description"
          value={description}
          onChange={setDescription}
          required
        />
        <SelectField
          label="Supply mode"
          value={mode}
          onChange={setMode}
          placeholder="Not set"
          options={(commitment.kind === "PROJECT_COST"
            ? (["PROJECT_COST"] as const)
            : (["LABOUR_ONLY", "SUPPLY_AND_INSTALL", "SUPPLY_ONLY"] as const)
          ).map((value) => ({ label: SUPPLY_MODE_LABELS[value], value }))}
        />
        {commitment.kind !== "TRADE" ? (
          <>
            <TextField
              label="Who is paid"
              value={supplier}
              onChange={setSupplier}
            />
            <TextField
              label="Supplier email"
              type="email"
              value={email}
              onChange={setEmail}
            />
          </>
        ) : null}
        <TextField label="Payment terms" value={terms} onChange={setTerms} />
        <MoneyField
          label="Estimated amount ex GST"
          value={estimate}
          onChange={setEstimate}
          invalid={estimateInvalid}
          hint={
            estimateInvalid
              ? "Enter an amount, or leave it empty."
              : commitment.estimate?.source === "COST_SCHEDULE"
                ? `Empty: the cost schedule's ${formatCents(commitment.estimate.cents)} for its activities.`
                : "Empty: read from the cost schedule's budgets for its activities."
          }
        />
        {editableBase ? (
          <>
            <MoneyField
              label={
                commitment.source === "HBCF"
                  ? "Premium ex GST"
                  : commitment.kind === "TRADE"
                    ? "Quoted amount ex GST"
                    : "Amount ex GST"
              }
              value={amount}
              onChange={setAmount}
              invalid={amountInvalid}
              hint={amountInvalid ? "Enter an amount." : undefined}
            />
            <MoneyField
              label="GST on it"
              value={tax}
              onChange={setTax}
              invalid={taxInvalid}
              hint={
                taxInvalid
                  ? "Enter an amount, or leave it empty."
                  : "As the document states; empty if it does not say."
              }
            />
            {needsReason ? (
              <TextField
                label="Why the amount is corrected"
                value={reason}
                onChange={setReason}
                required
                className="sm:col-span-2"
              />
            ) : null}
          </>
        ) : null}
      </div>
    </ActionDialog>
  );
}

// ---- changes -------------------------------------------------------------------

export function ChangeDialog({
  commitment,
  open,
  onOpenChange,
}: {
  commitment: FinanceCommitment;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { run, projectId } = useFinance();
  const ref = useOpenedRef(open, commitment);
  const [category, setCategory] =
    useState<keyof typeof CHANGE_CATEGORY_LABELS>("CHANGE");
  const [direction, setDirection] = useState<"UP" | "DOWN">("UP");
  const [amount, setAmount] = useState("");
  const [tax, setTax] = useState("");
  const [reason, setReason] = useState("");
  const [evidence, setEvidence] = useState("");
  const [approve, setApprove] = useState(false);
  useOnOpen(open, () => {
    setCategory("CHANGE");
    setDirection("UP");
    setAmount("");
    setTax("");
    setReason("");
    setEvidence("");
    setApprove(false);
  });
  const cents = parseCents(amount);
  const sign = direction === "UP" ? 1 : -1;
  let evidenceUrl: string | null = null;
  try {
    evidenceUrl = evidence.trim() ? new URL(evidence.trim()).toString() : null;
  } catch {
    evidenceUrl = null;
  }
  return (
    <ActionDialog
      open={open}
      onOpenChange={onOpenChange}
      title={`Add a change to ${commitment.label}`}
      description="Kept separate from the quote, with its reason and evidence. Only an approved change moves the agreed amount and the forecast."
      submitLabel={approve ? "Add and approve" : "Add for approval"}
      wide
      disabled={
        cents === null
        || cents <= 0
        || isBadAmount(tax)
        || !reason.trim()
        || (evidence.trim() !== "" && !evidenceUrl)
      }
      onSubmit={() =>
        run(
          () =>
            addCommitmentChangeAction({
              ...ref,
              amountCents: sign * (cents ?? 0),
              approve,
              category,
              evidence: evidenceUrl
                ? { name: "Supplier evidence", url: evidenceUrl }
                : null,
              projectId,
              reason,
              taxCents: sign * (parseCents(tax) ?? 0),
            }),
          approve ? "Change approved." : "Change added for approval.",
        )
      }
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <SelectField
          label="Kind"
          value={category}
          onChange={setCategory}
          required
          options={(["CHANGE", "PERMIT", "EXTRA"] as const).map((value) => ({
            label: CHANGE_CATEGORY_LABELS[value],
            value,
          }))}
        />
        <SelectField
          label="Direction"
          value={direction}
          onChange={setDirection}
          required
          options={[
            { label: "Adds to the agreed amount", value: "UP" },
            { label: "Reduces it", value: "DOWN" },
          ]}
        />
        <MoneyField
          label="Amount ex GST"
          value={amount}
          onChange={setAmount}
          required
        />
        <MoneyField
          label="GST on it"
          value={tax}
          onChange={setTax}
          invalid={isBadAmount(tax)}
          hint={
            isBadAmount(tax)
              ? "Enter an amount, or leave it empty for none."
              : "As stated; 0 if none."
          }
        />
        <TextField
          label="Reason"
          value={reason}
          onChange={setReason}
          required
          className="sm:col-span-2"
        />
        <TextField
          label="Evidence link"
          value={evidence}
          onChange={setEvidence}
          hint="A link to the supplier's quote or email, if there is one."
          invalid={evidence.trim() !== "" && !evidenceUrl}
          className="sm:col-span-2"
        />
        <div className="sm:col-span-2">
          <CheckField
            label="Approve it now"
            checked={approve}
            onChange={setApprove}
            hint="You are recorded as the approver. Leave unticked to approve it later."
          />
        </div>
      </div>
    </ActionDialog>
  );
}

// ---- planned payments ---------------------------------------------------------------

export function PlanDialog({
  commitment,
  plan,
  open,
  onOpenChange,
}: {
  commitment: FinanceCommitment;
  /** The plan being edited, or null to add one. */
  plan: PlanLine | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { run, projectId, overview } = useFinance();
  const ref = useOpenedRef(open, commitment);
  const [amount, setAmount] = useState("");
  const [day, setDay] = useState("");
  const [description, setDescription] = useState("");
  const [planVersion, setPlanVersion] = useState(plan?.version ?? 0);
  useOnOpen(open, () => {
    setPlanVersion(plan?.version ?? 0);
    const suggested = Math.max(0, commitment.figures.undatedCents);
    setAmount(
      plan
        ? centsInput(plan.amountCents)
        : suggested
          ? centsInput(suggested)
          : "",
    );
    setDay(plan?.day ?? overview.asOf);
    setDescription(plan?.description ?? "");
  });
  const cents = parseCents(amount);
  return (
    <ActionDialog
      open={open}
      onOpenChange={onOpenChange}
      title={
        plan
          ? "Change a planned payment"
          : `Plan a payment on ${commitment.label}`
      }
      description={
        plan
          ? undefined
          : commitment.plans.length > 0
            ? "Bills recorded after a plan is made pay it off in date order."
            : "Once a commitment has a plan of its own, the plan replaces the dates read from its bookings."
      }
      submitLabel={plan ? "Save" : "Add payment"}
      disabled={cents === null || cents <= 0 || !day || !description.trim()}
      onSubmit={() =>
        run(
          () =>
            plan && plan.planId
              ? updatePlannedPaymentAction({
                  amountCents: cents,
                  description,
                  expectedDay: day,
                  planId: plan.planId,
                  projectId,
                  version: planVersion,
                })
              : addPlannedPaymentAction({
                  ...ref,
                  amountCents: cents,
                  description,
                  expectedDay: day,
                  projectId,
                }),
          plan ? "Planned payment changed." : "Planned payment added.",
        )
      }
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <MoneyField
          label="Amount ex GST"
          value={amount}
          onChange={setAmount}
          required
        />
        <TextField
          label="Expected on"
          type="date"
          value={day}
          onChange={setDay}
          required
        />
        <TextField
          label="What it is for"
          value={description}
          onChange={setDescription}
          required
          hint="e.g. Deposit, Progress claim 2, On completion."
          className="sm:col-span-2"
        />
      </div>
    </ActionDialog>
  );
}

// ---- earned value ----------------------------------------------------------------

export function EarnedDialog({
  commitment,
  open,
  onOpenChange,
}: {
  commitment: FinanceCommitment;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { run, projectId } = useFinance();
  const ref = useOpenedRef(open, commitment);
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");
  const [clear, setClear] = useState(false);
  useOnOpen(open, () => {
    setAmount(centsInput(commitment.figures.earnedCents));
    setReason("");
    setClear(false);
  });
  const cents = parseCents(amount);
  const overridden = commitment.earnedOverrideCents !== null;
  return (
    <ActionDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Correct the earned value"
      description="When the invoice-to-activity split or a recorded completion is wrong. The figure it replaces stays in the history with your reason."
      submitLabel={clear ? "Clear the correction" : "Save correction"}
      disabled={!reason.trim() || (!clear && cents === null)}
      onSubmit={() =>
        run(
          () =>
            correctEarnedValueAction({
              ...ref,
              earnedCents: clear ? null : cents,
              projectId,
              reason,
            }),
          "Earned value corrected.",
        )
      }
    >
      <div className="grid gap-4">
        {!clear ? (
          <MoneyField
            label="Earned to date, ex GST"
            value={amount}
            onChange={setAmount}
            required
          />
        ) : null}
        <TextField
          label="Reason"
          value={reason}
          onChange={setReason}
          required
        />
        {overridden ? (
          <CheckField
            label="Clear the correction instead"
            checked={clear}
            onChange={setClear}
            hint="Go back to the value worked out from completed work."
          />
        ) : null}
      </div>
    </ActionDialog>
  );
}

// ---- activity allocation ------------------------------------------------------------

export function AllocationDialog({
  commitment,
  open,
  onOpenChange,
}: {
  commitment: FinanceCommitment;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { run, projectId, overview } = useFinance();
  const ref = useOpenedRef(open, commitment);
  const [rows, setRows] = useState<{ milestoneId: string; amount: string }[]>(
    [],
  );
  useOnOpen(open, () =>
    setRows(
      commitment.allocations.length
        ? commitment.allocations.map((a) => ({
            amount: centsInput(a.cents),
            milestoneId: a.milestoneId,
          }))
        : [{ amount: "", milestoneId: "" }],
    ),
  );
  const filled = rows.filter(
    (r) => r.milestoneId && parseCents(r.amount) !== null,
  );
  // Saving replaces the whole split: a row half filled in would be dropped
  // without anyone removing it, so it is finished or removed first.
  const incomplete = rows
    .map((r, index) => ({ index, r }))
    .filter(({ r }) => !r.milestoneId || parseCents(r.amount) === null)
    .map(({ index }) => index);
  const total = filled.reduce((t, r) => t + (parseCents(r.amount) ?? 0), 0);
  const agreed = commitment.figures.agreedCents;
  return (
    <ActionDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Split across activities"
      description="For reporting only. It changes no value, bill, payment date or status."
      submitLabel="Save split"
      wide
      disabled={incomplete.length > 0}
      onSubmit={() =>
        run(
          () =>
            setCommitmentAllocationsAction({
              ...ref,
              allocations: filled.map((r) => ({
                cents: parseCents(r.amount)!,
                milestoneId: r.milestoneId,
              })),
              projectId,
            }),
          "Split saved.",
        )
      }
    >
      <ul className="space-y-2">
        {rows.map((row, index) => (
          <li
            key={index}
            className="grid grid-cols-[1fr_9rem_auto] items-end gap-2"
          >
            <SelectField
              label={`Activity ${index + 1}`}
              value={row.milestoneId}
              onChange={(milestoneId) =>
                setRows((all) =>
                  all.map((r, i) => (i === index ? { ...r, milestoneId } : r)),
                )
              }
              options={overview.milestones.map((m) => ({
                label: m.name,
                value: m.id,
              }))}
            />
            <MoneyField
              label="Amount"
              invalid={isBadAmount(row.amount)}
              value={row.amount}
              onChange={(amount) =>
                setRows((all) =>
                  all.map((r, i) => (i === index ? { ...r, amount } : r)),
                )
              }
            />
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={`Remove activity ${index + 1}`}
              onClick={() =>
                setRows((all) => all.filter((_, i) => i !== index))
              }
            >
              <Minus className="size-4" aria-hidden="true" />
            </Button>
          </li>
        ))}
      </ul>
      {incomplete.length ? (
        <p role="alert" className="text-xs text-destructive-ink">
          {incomplete.length === 1 ? "Activity" : "Activities"}{" "}
          {incomplete.map((i) => i + 1).join(", ")}: choose the activity and
          enter the amount, or remove {incomplete.length === 1 ? "it" : "them"}.
        </p>
      ) : null}
      <div className="flex items-center justify-between text-sm">
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() =>
            setRows((all) => [...all, { amount: "", milestoneId: "" }])
          }
        >
          <Plus className="size-4" aria-hidden="true" />
          Add activity
        </Button>
        <span
          className={total === agreed ? "text-success-ink" : "text-warning-ink"}
          role="status"
        >
          {formatCents(total)} of {formatCents(agreed)} agreed
          {total === agreed ? "" : " · does not add up to the agreed amount"}
        </span>
      </div>
    </ActionDialog>
  );
}

// ---- payment on a bill ----------------------------------------------------------

export function PaymentDialog({
  bill,
  onClose,
}: {
  bill: CommitmentBillInput | null;
  onClose: () => void;
}) {
  const { run, projectId, overview } = useFinance();
  const [amount, setAmount] = useState("");
  const [day, setDay] = useState("");
  const [reference, setReference] = useState("");
  // What was paid when the dialog opened. A payment recorded since is not
  // written over unseen: the save is refused, and the dialog shows it.
  const [expectedPaid, setExpectedPaid] = useState(0);
  const [moved, setMoved] = useState(false);
  const [shown, setShown] = useState<string | null>(null);
  if ((bill?.id ?? null) !== shown) {
    setShown(bill?.id ?? null);
    setAmount(bill ? centsInput(bill.paidCents || bill.totalCents) : "");
    setDay(bill?.paidDay ?? overview.asOf);
    setReference(bill?.paymentReference ?? "");
    setExpectedPaid(bill?.paidCents ?? 0);
    setMoved(false);
  }
  // The bill as it is now, once the refusal has reloaded the figures.
  const current = bill
    ? overview.commitments
        .flatMap((c) => c.bills)
        .find((b) => b.id === bill.id && b.type === bill.type)
    : undefined;
  const cents = parseCents(amount);
  return (
    <ActionDialog
      open={bill !== null}
      onOpenChange={(open) => !open && onClose()}
      title={`Record payment of ${bill?.invoiceNumber ?? "this bill"}`}
      description={`What was actually paid, inc GST, and the day it left the bank. Total ${bill ? formatCents(bill.totalCents) : ""} inc GST. Approval is not payment: until this is recorded the bill sits on its due date.`}
      submitLabel={moved ? "Confirm payment" : "Record payment"}
      disabled={cents === null || !day}
      onSubmit={async () => {
        // Confirming after a refusal: the payment now recorded is the one
        // the office has just been shown.
        const expected = moved && current ? current.paidCents : expectedPaid;
        const outcome = await run(
          () =>
            recordBillPaymentAction({
              amountPaidCents: cents,
              bill: { id: bill!.id, type: bill!.type },
              expectedPaidCents: expected,
              paidDay: day,
              projectId,
              reference: reference.trim() || null,
            }),
          "Payment recorded.",
        );
        if (!outcome.ok && outcome.code === "domain_stale_version") {
          setExpectedPaid(expected);
          setMoved(true);
        }
        return outcome;
      }}
    >
      {moved && current ? (
        <p
          role="status"
          className="rounded-lg bg-warning-light px-3 py-2 text-sm text-warning-ink"
        >
          Paid to date is now {formatCents(current.paidCents)} inc GST. Check
          the amount below is the total paid to date, then confirm.
        </p>
      ) : null}
      <div className="grid gap-4 sm:grid-cols-2">
        <MoneyField
          label="Paid to date (inc GST)"
          value={amount}
          onChange={setAmount}
          required
        />
        <TextField
          label="Paid on"
          type="date"
          value={day}
          onChange={setDay}
          required
        />
        <TextField
          label="Payment reference"
          value={reference}
          onChange={setReference}
          className="sm:col-span-2"
        />
      </div>
    </ActionDialog>
  );
}

/**
 * Withhold part of a recorded bill, or change how much (BILL-06). The part is
 * not billed, due or paid; the bill keeps the sender's own figures.
 */
export function WithholdDialog({
  bill,
  onClose,
}: {
  bill: CommitmentBillInput | null;
  onClose: () => void;
}) {
  const { run, projectId } = useFinance();
  const [amount, setAmount] = useState("");
  const [gst, setGst] = useState("");
  const [reason, setReason] = useState("");
  const [shown, setShown] = useState<string | null>(null);
  if ((bill?.id ?? null) !== shown) {
    setShown(bill?.id ?? null);
    setAmount(bill && bill.withheldCents ? centsInput(bill.withheldCents) : "");
    setGst(bill && bill.withheldCents ? centsInput(bill.withheldTaxCents) : "");
    setReason(bill?.withheldReason ?? "");
  }
  const cents = parseCents(amount);
  const taxCents = parseCents(gst);
  const invoicedTax = bill ? bill.taxCents + bill.withheldTaxCents : 0;
  const suggested =
    bill && cents && bill.invoicedSubTotalCents
      ? Math.round((invoicedTax * cents) / bill.invoicedSubTotalCents)
      : null;
  return (
    <ActionDialog
      open={bill !== null}
      onOpenChange={(open) => !open && onClose()}
      title={`Withhold part of ${bill?.invoiceNumber ?? "this bill"}`}
      description={`Billed ${bill ? formatCents(bill.invoicedSubTotalCents) : ""} ex GST. The part withheld is not billed, due or paid until it is released, and nothing is sent to the sender.`}
      submitLabel="Withhold"
      disabled={
        cents === null
        || cents <= 0
        || taxCents === null
        || !reason.trim()
        || (bill !== null && cents >= bill.invoicedSubTotalCents)
      }
      onSubmit={() =>
        run(
          () =>
            setBillWithheldAction({
              bill: { id: bill!.id, type: bill!.type },
              projectId,
              withheld: {
                amountCents: cents!,
                reason: reason.trim(),
                taxCents: taxCents!,
              },
            }),
          "Part of the bill withheld.",
        )
      }
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <MoneyField
          label="Withheld, ex GST"
          value={amount}
          onChange={setAmount}
          required
        />
        <MoneyField
          label="GST on it"
          value={gst}
          onChange={setGst}
          required
          hint={
            suggested !== null
              ? `At the bill's own GST: ${formatCents(suggested)}`
              : undefined
          }
        />
        <TextField
          label="Why it is not approved"
          value={reason}
          onChange={setReason}
          required
          className="sm:col-span-2"
        />
      </div>
    </ActionDialog>
  );
}
