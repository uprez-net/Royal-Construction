"use client";

import { upload } from "@vercel/blob/client";
import { FileText, Loader2, Sparkles, Upload, X } from "lucide-react";
import { useEffect, useRef, useState, type ChangeEvent } from "react";

import { Button } from "@/components/ui/button";
import {
  readBillDocumentAction,
  recordCommitmentBillAction,
  recordPackageBillAction,
} from "@/lib/data/project-finance";
import type { FinanceCommitment } from "@/lib/domain/project-finance/overview";
import {
  TRADIE_INVOICE_DOCUMENT_TYPES,
  tradieInvoiceDocumentFolder,
} from "@/lib/domain/tradies/invoice-document-files";
import { fileHref } from "@/lib/files/file-href";
import type { ClientPayload } from "@/utils/validators";

import { CheckField, SelectField } from "./commitment-dialogs";
import { useFinance } from "./finance-context";
import { ActionDialog, MoneyField, TextField } from "./finance-dialogs";
import { formatCents, parseCents } from "./money";

type DocumentState =
  | { readonly status: "none" }
  | {
      readonly status: "uploading";
      readonly name: string;
      readonly progress: number;
    }
  | { readonly status: "reading"; readonly name: string; readonly url: string }
  | {
      readonly status: "ready";
      readonly name: string;
      readonly url: string;
      readonly note: string;
      readonly filled: boolean;
    }
  | {
      readonly status: "failed";
      readonly name: string;
      readonly message: string;
    };

/** The fields a read of the document can fill in. */
type ReadField = "number" | "issued" | "due" | "subTotal" | "gst";

/**
 * Record a bill that came by email or on paper, against its commitment. A
 * tradie's bill goes on one of the package's bookings; a supplier's or a
 * project cost's on the commitment itself. The document is kept with it and
 * read to fill in the form, which the office then checks.
 */
export function RecordBillDialog({
  commitment,
  open,
  onOpenChange,
}: {
  commitment: FinanceCommitment;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { run, projectId, overview } = useFinance();
  // A booked tradie's bill goes on a booking; one entered by hand has none,
  // and its bills are recorded against the commitment like a supplier's.
  const isTrade =
    commitment.kind === "TRADE" && commitment.source === "BOOKINGS";
  const [scheduleId, setScheduleId] = useState("");
  const [number, setNumber] = useState("");
  const [issued, setIssued] = useState("");
  const [due, setDue] = useState("");
  const [subTotal, setSubTotal] = useState("");
  const [gst, setGst] = useState("");
  const [notes, setNotes] = useState("");
  const [document, setDocument] = useState<DocumentState>({ status: "none" });
  const fileInput = useRef<HTMLInputElement>(null);
  // Bumped on every new file, removal and opening, so a slow read of a file
  // already replaced cannot fill the form with the wrong bill.
  const documentRun = useRef(0);
  // What the read put in each field, so removing the document takes back
  // only what it filled in and nobody has changed since.
  const fromDocument = useRef<Partial<Record<ReadField, string>>>({});
  useEffect(() => {
    documentRun.current += 1;
    fromDocument.current = {};
  }, [open]);
  // The fields as they stand, for a read that finishes later: a field the
  // office changed while the document was being read is not overwritten.
  const latest = useRef<Record<ReadField, string>>({
    due,
    gst,
    issued,
    number,
    subTotal,
  });
  useEffect(() => {
    latest.current = { due, gst, issued, number, subTotal };
  });
  // The overrun the office confirmed: a different amount asks again.
  const [ackOverCents, setAckOverCents] = useState<number | null>(null);

  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setScheduleId(
        commitment.bookings.length === 1 ? commitment.bookings[0].id : "",
      );
      setNumber("");
      setIssued(overview.asOf);
      setDue("");
      setSubTotal("");
      setGst("");
      setNotes("");
      setDocument({ status: "none" });
      setAckOverCents(null);
    }
  }

  const subTotalCents = parseCents(subTotal);
  const gstCents = parseCents(gst);
  const totalCents =
    subTotalCents !== null && gstCents !== null
      ? subTotalCents + gstCents
      : null;
  const left = commitment.figures.leftToBillCents;
  const overCents =
    subTotalCents !== null && subTotalCents > left
      ? subTotalCents - Math.max(0, left)
      : 0;
  const ackOver = overCents > 0 && ackOverCents === overCents;

  async function chooseFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    documentRun.current += 1;
    const runId = documentRun.current;
    const current = () => runId === documentRun.current;
    const before = { ...latest.current };
    if (
      !(TRADIE_INVOICE_DOCUMENT_TYPES as readonly string[]).includes(file.type)
    ) {
      setDocument({
        message: "Upload a PDF or a photo (JPG, PNG or WebP).",
        name: file.name,
        status: "failed",
      });
      return;
    }
    setDocument({ name: file.name, progress: 0, status: "uploading" });
    let url: string;
    try {
      const blob = await upload(
        `${tradieInvoiceDocumentFolder(projectId)}${file.name}`,
        file,
        {
          access: "private",
          clientPayload: JSON.stringify({
            fileName: file.name,
            fileSize: file.size,
            isOfferFile: false,
            projectId,
            uploadType: "project-file",
          } satisfies ClientPayload),
          handleUploadUrl: "/api/upload",
          onUploadProgress: ({ percentage }) => {
            if (current())
              setDocument({
                name: file.name,
                progress: percentage,
                status: "uploading",
              });
          },
        },
      );
      url = blob.url;
    } catch {
      if (current())
        setDocument({
          message: "The file could not be uploaded. Try again.",
          name: file.name,
          status: "failed",
        });
      return;
    }
    if (!current()) return;
    setDocument({ name: file.name, status: "reading", url });
    let note =
      "The document is attached, but could not be read. Fill in the details by hand.";
    const filled: string[] = [];
    try {
      const result = await readBillDocumentAction({
        contentType: file.type,
        name: file.name,
        projectId,
        url,
      });
      if (!current()) return;
      if (result.ok) {
        const fields = result.fields;
        const fill = (
          field: ReadField,
          value: string | null,
          set: (value: string) => void,
          label: string,
        ) => {
          if (value === null || value === "") return;
          if (latest.current[field] !== before[field]) return;
          set(value);
          fromDocument.current[field] = value;
          filled.push(label);
        };
        fromDocument.current = {};
        fill("number", fields.invoiceNumber, setNumber, "invoice number");
        fill("issued", fields.issuedDate, setIssued, "date");
        fill("due", fields.dueDate, setDue, "due date");
        fill(
          "subTotal",
          fields.subTotal === null ? null : fields.subTotal.toFixed(2),
          setSubTotal,
          "amount",
        );
        fill(
          "gst",
          fields.totalTax === null ? null : fields.totalTax.toFixed(2),
          setGst,
          "GST",
        );
        note = filled.length
          ? `Filled in the ${filled.join(", ")} from the document. Check them before saving.`
          : "Nothing could be read from the document. It is still attached; fill in the details by hand.";
      } else {
        note = result.error;
      }
    } catch {
      if (!current()) return;
    }
    setDocument({
      filled: filled.length > 0,
      name: file.name,
      note,
      status: "ready",
      url,
    });
  }

  const attached =
    document.status === "ready" || document.status === "reading"
      ? { name: document.name, url: document.url }
      : null;
  const documentBusy =
    document.status === "uploading" || document.status === "reading";
  const ready =
    !documentBusy
    && number.trim() !== ""
    && issued !== ""
    && subTotalCents !== null
    && gstCents !== null
    && (overCents === 0 || ackOver)
    && (!isTrade || scheduleId !== "");

  /** Take back what the removed document filled in, if still as it put it. */
  function clearFromDocument() {
    const was = fromDocument.current;
    if (was.number !== undefined && number === was.number) setNumber("");
    if (was.issued !== undefined && issued === was.issued) {
      setIssued(overview.asOf);
    }
    if (was.due !== undefined && due === was.due) setDue("");
    if (was.subTotal !== undefined && subTotal === was.subTotal) {
      setSubTotal("");
    }
    if (was.gst !== undefined && gst === was.gst) setGst("");
    fromDocument.current = {};
  }

  return (
    <ActionDialog
      open={open}
      onOpenChange={onOpenChange}
      title={`Record a bill: ${commitment.label}`}
      description={
        isTrade
          ? "For a bill that came by email or on paper. Bills the bookkeeper enters in Xero come through on their own, and a copy typed in here is matched to them by number rather than counted twice."
          : "Entered as approved: it counts against this commitment and replaces its planned payments in date order."
      }
      submitLabel="Record bill"
      wide
      disabled={!ready}
      onSubmit={() =>
        run(
          () =>
            isTrade
              ? recordPackageBillAction({
                  commitmentKey: commitment.key,
                  confirmOverrun: ackOver || undefined,
                  document: attached,
                  fields: {
                    dueDay: due || null,
                    invoiceNumber: number,
                    issuedDay: issued,
                    notes: notes.trim() || null,
                    subTotalCents: subTotalCents!,
                    taxCents: gstCents!,
                  },
                  projectId,
                  scheduleId,
                })
              : recordCommitmentBillAction({
                  confirmOverrun: ackOver || undefined,
                  document: attached,
                  dueDay: due || null,
                  invoiceNumber: number,
                  issuedDay: issued,
                  key: commitment.key,
                  notes: notes.trim() || null,
                  projectId,
                  subTotalCents: subTotalCents!,
                  taxCents: gstCents!,
                }),
          "Bill recorded.",
        )
      }
    >
      <div className="space-y-1.5">
        <span className="text-[13px] font-semibold">
          Bill document{" "}
          <span className="font-normal text-muted-foreground">(optional)</span>
        </span>
        <input
          ref={fileInput}
          type="file"
          accept={TRADIE_INVOICE_DOCUMENT_TYPES.join(",")}
          className="sr-only"
          tabIndex={-1}
          aria-hidden="true"
          onChange={(event) => void chooseFile(event)}
        />
        {document.status === "none" || document.status === "failed" ? (
          <button
            type="button"
            onClick={() => fileInput.current?.click()}
            className="flex w-full items-center gap-3 rounded-lg border border-dashed border-border bg-muted/30 px-4 py-3 text-left text-sm transition-colors hover:bg-muted/60 focus-visible:outline-2 focus-visible:outline-ring"
          >
            <Upload
              className="size-5 shrink-0 text-muted-foreground"
              aria-hidden="true"
            />
            <span>
              <span className="block font-medium">Upload the bill</span>
              <span className="block text-xs text-muted-foreground">
                PDF or photo. Saved with the bill and read to fill in the
                details below.
              </span>
            </span>
          </button>
        ) : (
          <div className="flex items-center gap-3 rounded-lg border border-border bg-card px-4 py-3 text-sm">
            <FileText
              className="size-5 shrink-0 text-muted-foreground"
              aria-hidden="true"
            />
            <span className="min-w-0 flex-1">
              <span className="block truncate font-medium">
                {document.name}
              </span>
              <span
                className="flex items-center gap-1.5 text-xs text-muted-foreground"
                role="status"
              >
                {document.status === "uploading" ? (
                  <>
                    <Loader2
                      className="size-3.5 animate-spin"
                      aria-hidden="true"
                    />
                    Uploading… {Math.round(document.progress)}%
                  </>
                ) : document.status === "reading" ? (
                  <>
                    <Sparkles
                      className="size-3.5 animate-pulse"
                      aria-hidden="true"
                    />
                    Reading the bill…
                  </>
                ) : (
                  <span
                    className={document.filled ? "text-success-ink" : undefined}
                  >
                    {document.note}
                  </span>
                )}
              </span>
            </span>
            {document.status === "ready" ? (
              <a
                href={fileHref(document.url)}
                target="_blank"
                rel="noreferrer"
                className="text-xs font-medium text-royal-gold-ink-text underline-offset-2 hover:underline"
              >
                Open
              </a>
            ) : null}
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-7"
              onClick={() => {
                documentRun.current += 1;
                clearFromDocument();
                setDocument({ status: "none" });
              }}
              aria-label="Remove the bill document"
            >
              <X className="size-4" aria-hidden="true" />
            </Button>
          </div>
        )}
        {document.status === "failed" ? (
          <p role="alert" className="text-xs text-destructive-ink">
            {document.name}: {document.message}
          </p>
        ) : null}
      </div>

      {isTrade ? (
        <SelectField
          label="Booking it bills"
          value={scheduleId}
          onChange={setScheduleId}
          required
          placeholder="Choose the booking"
          options={commitment.bookings.map((b) => ({
            label: b.label,
            value: b.id,
          }))}
        />
      ) : null}

      <div className="grid gap-4 sm:grid-cols-3">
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
          hint="As printed. Empty: shown on the invoice date."
        />
        <MoneyField
          label="Amount ex GST"
          value={subTotal}
          onChange={setSubTotal}
          required
        />
        <MoneyField
          label="GST"
          value={gst}
          onChange={setGst}
          required
          hint="As printed; 0 if none."
        />
        <div className="flex flex-col gap-1.5 text-sm">
          <span className="text-[13px] font-semibold">Total inc GST</span>
          <span className="flex h-9 items-center font-mono text-lg tabular-nums">
            {totalCents === null ? "—" : formatCents(totalCents)}
          </span>
        </div>
      </div>
      <TextField label="Notes" value={notes} onChange={setNotes} />
      {overCents > 0 ? (
        <CheckField
          label={`Record ${formatCents(overCents)} over the agreed amount`}
          checked={ackOver}
          onChange={(checked) => setAckOverCents(checked ? overCents : null)}
          hint={`${commitment.label}: ${formatCents(commitment.figures.agreedCents)} agreed, ${formatCents(Math.max(0, left))} left to bill. Or add the extra as a change first.`}
        />
      ) : null}
    </ActionDialog>
  );
}
