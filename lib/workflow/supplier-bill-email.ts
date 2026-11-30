import { reportWorkflowError } from "@/lib/workflow/report-failure";
import { put } from "@/lib/blob";

import { readInvoiceBytesWithText } from "@/lib/agent/tradieInvoiceExtractionAgent";
import { findAdminUserIds } from "@/lib/domain/identity/users";
import { systemPrincipal } from "@/lib/domain/principal";
import {
  placeEmailedSupplierBill,
  queueEmailedSupplierBill,
} from "@/lib/domain/suppliers/bill-inbox";
import {
  invoiceAttachmentCandidates,
  type InvoiceAttachmentCandidate,
} from "@/lib/domain/tradies/invoice-inbox";
import { tradieInvoiceDocumentFolder } from "@/lib/domain/tradies/invoice-document-files";
import { createGraphContext } from "@/lib/graph/client";
import { getGraphConfig } from "@/lib/graph/config";
import { withGraphRetry } from "@/lib/graph/retry";
import { triggerNotification } from "@/lib/notification/novu";
import prisma from "@/lib/prisma";
import { createNotification } from "@/types/notification";

/**
 * A supplier's email with attachments: find the bills among them, read them,
 * and queue each against the project and order it bills, for the office to
 * approve (lib/domain/suppliers/bill-inbox.ts).
 *
 * The same shape as the tradie invoice workflow: the webhook only enqueues
 * this, and each attachment is a step of its own, retried and resumed on its
 * own. Nothing here counts anywhere until somebody approves it.
 */
export interface SupplierBillEmailInput {
  readonly graphMessageId: string;
  readonly mailbox: "business" | "admin";
  readonly supplierId: string;
  readonly from: string;
  readonly subject: string;
  readonly body: string;
  /** ISO. */
  readonly receivedAt: string;
}

const LOG = "[supplier-bill-email]";
const PRINCIPAL = systemPrincipal("workflow:supplier-bill-email");

async function graph(mailbox: SupplierBillEmailInput["mailbox"]) {
  return createGraphContext(getGraphConfig(mailbox));
}

async function listCandidates(
  input: SupplierBillEmailInput,
): Promise<readonly InvoiceAttachmentCandidate[]> {
  "use step";
  const client = await graph(input.mailbox);
  const attachments = await withGraphRetry(
    "list supplier bill attachments",
    () => client.listMessageAttachments(input.graphMessageId),
  );
  return invoiceAttachmentCandidates(attachments);
}

type AttachmentOutcome = {
  readonly outcome: "queued" | "duplicate" | "not-an-invoice" | "unplaced";
  readonly projectId: string | null;
  readonly projectName: string | null;
  readonly supplierName: string;
};

/** Read one attachment, place it, and queue it when it is a bill we can place. */
async function processAttachment(
  input: SupplierBillEmailInput,
  file: InvoiceAttachmentCandidate,
): Promise<AttachmentOutcome> {
  "use step";
  const client = await graph(input.mailbox);
  const data = await withGraphRetry("download supplier bill attachment", () =>
    client.downloadMessageAttachment(input.graphMessageId, file.id),
  );
  const { reading, text } = await readInvoiceBytesWithText({
    contentType: file.contentType,
    data,
    fileName: file.name,
  });
  const placement = await placeEmailedSupplierBill(
    PRINCIPAL,
    {
      supplierId: input.supplierId,
      texts: [input.subject, input.body, text],
    },
    prisma,
  );
  const base = {
    projectId: placement.projectId,
    projectName: placement.projectName,
    supplierName: placement.supplier.name,
  };
  if (reading.documentKind !== "INVOICE") {
    return { ...base, outcome: "not-an-invoice" };
  }
  if (!placement.projectId) return { ...base, outcome: "unplaced" };

  // A fixed path per message and attachment inside the project's invoice
  // folder, which approving it checks for: a retry overwrites its own object.
  const safeName = file.name.replace(/[^\w.\- ]+/g, "_").slice(-120);
  const blob = await put(
    `${tradieInvoiceDocumentFolder(placement.projectId)}supplier-email/${input.graphMessageId.slice(-24).replace(/[^\w-]/g, "_")}-${file.id.slice(-12).replace(/[^\w-]/g, "_")}-${safeName}`,
    data,
    {
      access: "private",
      addRandomSuffix: false,
      allowOverwrite: true,
      contentType: file.contentType,
    },
  );

  const queued = await queueEmailedSupplierBill(
    PRINCIPAL,
    {
      attachmentId: file.id,
      document: { name: file.name, url: blob.url },
      dueDate: reading.dueDate,
      fromAddress: input.from,
      graphMessageId: input.graphMessageId,
      invoiceNumber: reading.invoiceNumber,
      issuedDate: reading.issuedDate,
      lineItems: reading.lineItems,
      mailbox: input.mailbox,
      projectId: placement.projectId,
      receivedAt: new Date(input.receivedAt),
      subTotal: reading.subTotal,
      subject: input.subject,
      supplierId: input.supplierId,
      supplierOrderId: placement.orderId,
      total: reading.total,
      totalTax: reading.totalTax,
    },
    prisma,
  );
  return {
    ...base,
    outcome: queued.outcome === "queued" ? "queued" : "duplicate",
  };
}

/** Tell the office: what is waiting where, or what could not be placed. */
async function notifyOffice(
  input: SupplierBillEmailInput,
  outcomes: readonly AttachmentOutcome[],
): Promise<void> {
  "use step";
  const admins = await findAdminUserIds(prisma);
  // An empty list means everyone to Novu; with no admins, tell nobody.
  if (admins.length === 0) return;
  const queued = new Map<string, { name: string; count: number }>();
  for (const outcome of outcomes) {
    if (outcome.outcome !== "queued" || !outcome.projectId) continue;
    const entry = queued.get(outcome.projectId) ?? {
      count: 0,
      name: outcome.projectName ?? "the project",
    };
    entry.count += 1;
    queued.set(outcome.projectId, entry);
  }
  const supplierName = outcomes[0]?.supplierName ?? "A supplier";
  for (const [projectId, entry] of queued) {
    await triggerNotification(
      admins,
      createNotification("supplierBillEmailed", {
        count: entry.count,
        projectId,
        projectName: entry.name,
        supplierName,
      }),
    );
  }
  if (outcomes.some((o) => o.outcome === "unplaced")) {
    await triggerNotification(
      admins,
      createNotification("supplierBillEmailUnmatched", {
        subject: input.subject || "(no subject)",
        supplierName,
      }),
    );
  }
}

export const processSupplierBillEmail = async (
  input: SupplierBillEmailInput,
): Promise<Record<AttachmentOutcome["outcome"] | "failed", number>> => {
  "use workflow";
  try {
    return await runProcessSupplierBillEmail(input);
  } catch (error) {
    await reportWorkflowError("processSupplierBillEmail", error);
    throw error;
  }
};

const runProcessSupplierBillEmail = async (
  input: SupplierBillEmailInput,
): Promise<Record<AttachmentOutcome["outcome"] | "failed", number>> => {
  const files = await listCandidates(input);
  const counts: Record<AttachmentOutcome["outcome"] | "failed", number> = {
    duplicate: 0,
    failed: 0,
    "not-an-invoice": 0,
    queued: 0,
    unplaced: 0,
  };
  const outcomes: AttachmentOutcome[] = [];
  for (const file of files) {
    try {
      const outcome = await processAttachment(input, file);
      outcomes.push(outcome);
      counts[outcome.outcome] += 1;
    } catch (error) {
      // Out of retries. Logged with the file's name so it can be found in
      // Outlook; the other attachments still get their turn.
      counts.failed += 1;
      console.error(
        `${LOG} ${input.graphMessageId} "${file.name}": could not be read`,
        error,
      );
    }
  }
  if (counts.queued > 0 || counts.unplaced > 0) {
    await notifyOffice(input, outcomes);
  }
  console.log(
    `${LOG} ${input.graphMessageId} from supplier ${input.supplierId}: ${JSON.stringify(counts)}`,
  );
  return counts;
};
