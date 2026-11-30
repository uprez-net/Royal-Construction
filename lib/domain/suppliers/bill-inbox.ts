import {
  CommitmentBillStatus,
  GraphMailbox,
  SupplierOrderStatus,
} from "@prisma/client";

import type { DomainDb } from "../db";
import { DomainNotFoundError } from "../errors";
import type { DomainPrincipal } from "../principal";
import {
  inboxDay,
  inboxLineItems,
  inboxMoney,
  insertInboxEntry,
  requireInternal,
  type QueueEmailedInvoiceInput,
} from "../tradies/invoice-inbox";
import { extractSupplierOrderRef } from "./order-reference";

// A supplier's bill that arrives by email (BILL-01, for suppliers).
//
// The inbound mail webhook recognises the sender as a supplier in the
// directory (`findSupplierBySender`), and the mail workflow
// (lib/workflow/supplier-bill-email.ts) reads each attachment. A bill is
// placed by the order reference it quotes -- in the subject, the body, or
// printed on the invoice itself, which is where a merchant puts "your order
// number" -- and otherwise by the supplier's only open order. It is then
// queued in the same inbox as a tradie's bill, where it counts nowhere until
// the office approves it onto a commitment.

export type SupplierBillPlacement = {
  readonly supplier: { readonly id: string; readonly name: string };
  readonly projectId: string | null;
  readonly projectName: string | null;
  readonly orderId: string | null;
  /** How it was placed, for the log: never shown as fact. */
  readonly basis: "REFERENCE" | "ONLY_OPEN_ORDER" | "ONLY_PROJECT" | null;
};

const OPEN = [SupplierOrderStatus.SENT, SupplierOrderStatus.PLACED];

/**
 * Which project and order a supplier's bill is for. `texts` are searched for
 * an order reference in order: the subject first, then the body, then the
 * text read off the attachment. A reference to another supplier's order is
 * ignored -- the sender is who is asking to be paid.
 */
export async function placeEmailedSupplierBill(
  principal: DomainPrincipal,
  input: {
    readonly supplierId: string;
    readonly texts: readonly (string | null | undefined)[];
  },
  db: DomainDb,
): Promise<SupplierBillPlacement> {
  requireInternal(principal);
  const supplier = await db.supplier.findUnique({
    select: { id: true, name: true },
    where: { id: input.supplierId },
  });
  if (!supplier) throw new DomainNotFoundError("Supplier not found.");

  const reference = extractSupplierOrderRef(...input.texts);
  if (reference) {
    const order = await db.supplierOrder.findUnique({
      select: {
        id: true,
        project: { select: { id: true, name: true } },
        status: true,
        supplierId: true,
      },
      where: { reference },
    });
    if (
      order
      && order.supplierId === supplier.id
      && order.status !== SupplierOrderStatus.CANCELLED
    ) {
      return {
        basis: "REFERENCE",
        orderId: order.id,
        projectId: order.project.id,
        projectName: order.project.name,
        supplier,
      };
    }
  }

  const open = await db.supplierOrder.findMany({
    select: { id: true, project: { select: { id: true, name: true } } },
    where: { status: { in: OPEN }, supplierId: supplier.id },
  });
  if (open.length === 1) {
    return {
      basis: "ONLY_OPEN_ORDER",
      orderId: open[0].id,
      projectId: open[0].project.id,
      projectName: open[0].project.name,
      supplier,
    };
  }
  const projects = new Map(open.map((o) => [o.project.id, o.project.name]));
  if (projects.size === 1) {
    const [[projectId, projectName]] = [...projects.entries()];
    return {
      basis: "ONLY_PROJECT",
      orderId: null,
      projectId,
      projectName,
      supplier,
    };
  }
  return {
    basis: null,
    orderId: null,
    projectId: null,
    projectName: null,
    supplier,
  };
}

export type QueueSupplierBillInput = Omit<
  QueueEmailedInvoiceInput,
  "tradieId" | "scheduleId"
> & {
  readonly supplierId: string;
  readonly supplierOrderId: string | null;
};

export type QueueSupplierBillOutcome =
  | { readonly outcome: "queued"; readonly inboxId: string }
  | { readonly outcome: "already-queued"; readonly inboxId: string }
  /** This supplier's bill with this number is already recorded here. */
  | { readonly outcome: "already-recorded" };

/**
 * Queue one supplier bill for the office. Safe to run twice for the same
 * attachment, as a tradie's is.
 */
export async function queueEmailedSupplierBill(
  principal: DomainPrincipal,
  input: QueueSupplierBillInput,
  db: DomainDb,
): Promise<QueueSupplierBillOutcome> {
  requireInternal(principal);
  const existing = await db.tradieInvoiceInbox.findUnique({
    select: { id: true },
    where: {
      graphMessageId_attachmentId: {
        attachmentId: input.attachmentId,
        graphMessageId: input.graphMessageId,
      },
    },
  });
  if (existing) return { inboxId: existing.id, outcome: "already-queued" };

  if (input.supplierOrderId) {
    const order = await db.supplierOrder.findUnique({
      select: { projectId: true, supplierId: true },
      where: { id: input.supplierOrderId },
    });
    if (
      !order
      || order.projectId !== input.projectId
      || order.supplierId !== input.supplierId
    ) {
      throw new DomainNotFoundError("That order is not this supplier's here.");
    }
  }

  // Already recorded against one of this supplier's commitments here:
  // queueing it would only ask the office to refuse a duplicate.
  const invoiceNumber = input.invoiceNumber?.trim() || null;
  if (invoiceNumber) {
    const recorded = await db.commitmentBill.findFirst({
      select: { id: true },
      where: {
        commitment: { supplierId: input.supplierId },
        invoiceNumber: { equals: invoiceNumber, mode: "insensitive" },
        projectId: input.projectId,
        status: CommitmentBillStatus.APPROVED,
      },
    });
    if (recorded) return { outcome: "already-recorded" };
  }

  return insertInboxEntry(
    {
      attachmentId: input.attachmentId,
      documentName: input.document.name,
      documentUrl: input.document.url,
      dueDate: inboxDay(input.dueDate),
      fromAddress: input.fromAddress,
      graphMessageId: input.graphMessageId,
      invoiceNumber,
      issuedDate: inboxDay(input.issuedDate),
      lineItems: inboxLineItems(input.lineItems),
      mailbox:
        input.mailbox === "admin" ? GraphMailbox.ADMIN : GraphMailbox.BUSINESS,
      projectId: input.projectId,
      receivedAt: input.receivedAt,
      subTotal: inboxMoney(input.subTotal),
      subject: input.subject.slice(0, 500),
      supplierId: input.supplierId,
      supplierOrderId: input.supplierOrderId,
      total: inboxMoney(input.total),
      totalTax: inboxMoney(input.totalTax),
    },
    db,
  );
}
