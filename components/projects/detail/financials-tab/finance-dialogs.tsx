"use client";

import { Loader2 } from "lucide-react";
import { useId, useState, type ReactNode, type SubmitEvent } from "react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";

import type { ActionOutcome } from "./finance-context";

// The form parts every Financials dialog is built from, so each one labels its
// fields, marks the required ones and shows a refusal beside the form in the
// same way (UI-04, UI-05).

export function RequiredMark() {
  return (
    <>
      <span aria-hidden="true" className="text-destructive-ink">
        {" "}
        *
      </span>
      <span className="sr-only"> (required)</span>
    </>
  );
}

export function Field({
  label,
  hint,
  required = false,
  className,
  children,
  htmlFor,
}: {
  label: string;
  hint?: ReactNode;
  required?: boolean;
  className?: string;
  children: ReactNode;
  htmlFor: string;
}) {
  return (
    <div className={cn("space-y-1.5", className)}>
      <Label htmlFor={htmlFor} className="text-[13px] font-semibold">
        {label}
        {required ? <RequiredMark /> : null}
      </Label>
      {children}
      {hint ? (
        <p id={`${htmlFor}-hint`} className="text-xs text-muted-foreground">
          {hint}
        </p>
      ) : null}
    </div>
  );
}

export function TextField({
  label,
  value,
  onChange,
  required,
  hint,
  type = "text",
  invalid,
  placeholder,
  inputMode,
  className,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  required?: boolean;
  hint?: ReactNode;
  type?: "text" | "date" | "email" | "number";
  invalid?: boolean;
  placeholder?: string;
  inputMode?: "decimal" | "numeric" | "text" | "email";
  className?: string;
}) {
  const id = useId();
  return (
    <Field
      label={label}
      hint={hint}
      required={required}
      htmlFor={id}
      className={className}
    >
      <Input
        id={id}
        type={type}
        value={value}
        inputMode={inputMode}
        placeholder={placeholder}
        onChange={(event) => onChange(event.target.value)}
        required={required}
        aria-required={required || undefined}
        aria-invalid={invalid || undefined}
        aria-describedby={hint ? `${id}-hint` : undefined}
        autoComplete="off"
      />
    </Field>
  );
}

/** A dollars field: typed as dollars, read back as whole cents by the caller. */
export function MoneyField(props: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  required?: boolean;
  hint?: ReactNode;
  invalid?: boolean;
  className?: string;
}) {
  return <TextField {...props} inputMode="decimal" placeholder="0.00" />;
}

export function FormError({ error }: { error: string | null }) {
  if (!error) return null;
  return (
    <p role="alert" className="text-sm font-medium text-destructive-ink">
      {error}
    </p>
  );
}

/**
 * A dialog whose form posts one action. It stays open, with the refusal shown,
 * when the action is refused, and closes only on a write that landed.
 */
export function ActionDialog({
  open,
  onOpenChange,
  title,
  description,
  submitLabel,
  destructive = false,
  wide = false,
  disabled = false,
  onSubmit,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: ReactNode;
  submitLabel: string;
  destructive?: boolean;
  wide?: boolean;
  disabled?: boolean;
  onSubmit: () => Promise<ActionOutcome>;
  children: ReactNode;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setError(null);
  }

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || disabled) return;
    setBusy(true);
    setError(null);
    try {
      const outcome = await onSubmit();
      if (outcome.ok) onOpenChange(false);
      else setError(outcome.error);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent
        className={cn(
          "max-h-[92vh] overflow-y-auto",
          wide ? "sm:max-w-3xl" : "sm:max-w-lg",
        )}
      >
        <form onSubmit={submit} className="space-y-4" noValidate>
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            {description ? (
              <DialogDescription>{description}</DialogDescription>
            ) : null}
          </DialogHeader>
          {children}
          <FormError error={error} />
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
              disabled={busy}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              variant={destructive ? "destructive" : "default"}
              disabled={busy || disabled}
            >
              {busy ? (
                <Loader2 className="size-4 animate-spin" aria-hidden="true" />
              ) : null}
              {submitLabel}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Ask for a reason, then run the action with it. */
export function ReasonDialog({
  open,
  onOpenChange,
  title,
  description,
  submitLabel,
  label = "Reason",
  destructive = false,
  onSubmit,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: ReactNode;
  submitLabel: string;
  label?: string;
  destructive?: boolean;
  onSubmit: (reason: string) => Promise<ActionOutcome>;
}) {
  const id = useId();
  const [reason, setReason] = useState("");
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setReason("");
  }
  return (
    <ActionDialog
      open={open}
      onOpenChange={onOpenChange}
      title={title}
      description={description}
      submitLabel={submitLabel}
      destructive={destructive}
      disabled={!reason.trim()}
      onSubmit={() => onSubmit(reason.trim())}
    >
      <Field label={label} required htmlFor={id}>
        <Textarea
          id={id}
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          rows={3}
          required
          aria-required
        />
      </Field>
    </ActionDialog>
  );
}
