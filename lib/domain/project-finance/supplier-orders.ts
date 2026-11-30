import {
  CommitmentBillStatus,
  CommitmentKind,
  CommitmentSource,
  MaterialStatus,
  OutboxEventKind,
  SupplierOrderStatus,
  SupplyMode,
  type Prisma,
} from "@prisma/client";

import { generateSupplierOrderEmail } from "../../../utils/generate-email";
import { authorizeProjectFinancials } from "../access/projects";
import type { DomainDb, TransactionalDomainDb } from "../db";
import {
  DomainNotFoundError,
  DomainStaleVersionError,
  DomainTransitionError,
  DomainValidationError,
} from "../errors";
import { runOutboxEffectWithOutcome } from "../outbox";
import { attributionUserId, type DomainPrincipal } from "../principal";
import { generateSupplierOrderRef } from "../suppliers/order-reference";
import { toCents } from "../tradies/billing-rules";
import { recordFinancialAudit } from "./audit";
import {
  dayDate,
  decimal,
  requireCents,
  requireTax,
  requireText,
} from "./shared";

// Supplier orders: the materials the office buys directly, ordered from a
// supplier in the directory (lib/domain/suppliers/directory.ts).
//
// A draft commits nothing. Sending it -- emailed from here through the
// outbox, or marked placed when it went by phone or a portal -- is the moment
// it becomes the SUPPLIER commitment that owns its cost (DATA-01: the order is
// the canonical source of a supplier commitment's value). In the same
// transaction the materials on it are linked to that commitment and marked
// ordered. From then on the lines are fixed; a different price is a change
// on the commitment, with its own reason and approval (COM-08).
//
// The bill that follows quotes the order's reference, which is how an emailed
// bill finds this project and this order (lib/domain/suppliers/bill-inbox.ts).

export type SupplierOrderLineInput = {
  readonly description: string;
  /** Up to three decimal places: 2.5 m3 of concrete is a real line. */
  readonly quantity: number;
  /** Ex GST, per unit. */
  readonly unitCents: number;
  /** The material on this project the line buys, when there is one. */
  readonly materialId: string | null;
};

export type SupplierOrderLine = SupplierOrderLineInput & {
  readonly totalCents: number;
};

export type SaveSupplierOrderInput = {
  readonly projectId: string;
  /** Absent for a new draft. */
  readonly orderId?: string | null;
  readonly version?: number | null;
  readonly supplierId: string;
  readonly description: string;
  readonly lines: readonly SupplierOrderLineInput[];
  /** The GST the supplier's price states; null when it does not say. */
  readonly taxCents: number | null;
  readonly deliveryDay: string | null;
  readonly deliveryAddress: string | null;
  readonly expectedPaymentDay: string | null;
  readonly supplierReference: string | null;
  readonly notes: string | null;
};

export type SupplierOrderOutcome = {
  readonly projectId: string;
  readonly orderId: string;
};

const MAX_LINES = 60;

/** A line's total, in whole cents. */
export function supplierOrderLineTotal(line: {
  readonly quantity: number;
  readonly unitCents: number;
}): number {
  return Math.round(line.quantity * line.unitCents);
}

/** The stored lines, read defensively: the column is JSON. */
export function supplierOrderLines(value: unknown): SupplierOrderLine[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((raw) => {
    if (!raw || typeof raw !== "object") return [];
    const line = raw as Record<string, unknown>;
    const quantity = Number(line.quantity);
    const unitCents = Number(line.unitCents);
    if (!Number.isFinite(quantity) || !Number.isFinite(unitCents)) return [];
    return [
      {
        description:
          typeof line.description === "string" ? line.description : "",
        materialId:
          typeof line.materialId === "string" ? line.materialId : null,
        quantity,
        totalCents: supplierOrderLineTotal({ quantity, unitCents }),
        unitCents,
      },
    ];
  });
}

function checkLines(
  lines: readonly SupplierOrderLineInput[],
): SupplierOrderLine[] {
  if (lines.length === 0) {
    throw new DomainValidationError(
      "An order needs at least one line.",
      "lines",
    );
  }
  if (lines.length > MAX_LINES) {
    throw new DomainValidationError(
      `An order can have up to ${MAX_LINES} lines.`,
      "lines",
    );
  }
  const seen = new Set<string>();
  return lines.map((line, index) => {
    const description = requireText(
      line.description,
      `Line ${index + 1} needs a description.`,
      "lines",
    ).slice(0, 300);
    if (
      !Number.isFinite(line.quantity)
      || line.quantity <= 0
      || Math.round(line.quantity * 1000) !== line.quantity * 1000
    ) {
      throw new DomainValidationError(
        `Line ${index + 1}: the quantity must be above 0, to at most three decimal places.`,
        "lines",
      );
    }
    const unitCents = requireCents(line.unitCents, "lines", {
      allowZero: true,
    });
    if (line.materialId) {
      if (seen.has(line.materialId)) {
        throw new DomainValidationError(
          "The same material is on two lines. Put it on one, with the full quantity.",
          "lines",
        );
      }
      seen.add(line.materialId);
    }
    return {
      description,
      materialId: line.materialId,
      quantity: line.quantity,
      totalCents: supplierOrderLineTotal({
        quantity: line.quantity,
        unitCents,
      }),
      unitCents,
    };
  });
}

/**
 * The materials a draft names, checked to be this project's and free: a
 * material already owned by a commitment would make a second cash line for
 * the same thing (MAT-03).
 */
async function checkMaterials(
  projectId: string,
  lines: readonly SupplierOrderLine[],
  db: DomainDb,
) {
  const ids = lines
    .map((line) => line.materialId)
    .filter((id): id is string => Boolean(id));
  if (ids.length === 0) return [];
  const materials = await db.material.findMany({
    select: {
      commitmentId: true,
      id: true,
      name: true,
      projectId: true,
      status: true,
      version: true,
    },
    where: { id: { in: ids } },
  });
  for (const id of ids) {
    const material = materials.find((m) => m.id === id);
    if (!material || material.projectId !== projectId) {
      throw new DomainNotFoundError(
        "A material on the order is not on this project.",
      );
    }
    if (material.commitmentId) {
      throw new DomainValidationError(
        `${material.name} is already paid through another order or package. Unlink it there first, or leave it off this order.`,
        "lines",
      );
    }
  }
  return materials;
}

async function orderOnProject(
  input: { readonly projectId: string; readonly orderId: string },
  db: DomainDb,
) {
  const order = await db.supplierOrder.findUnique({
    include: { supplier: true },
    where: { id: input.orderId },
  });
  if (!order || order.projectId !== input.projectId) {
    throw new DomainNotFoundError(
      "That supplier order is not on this project.",
    );
  }
  return order;
}

function assertVersion(order: { version: number }, version: number) {
  if (order.version !== version) {
    throw new DomainStaleVersionError(undefined, version, order.version);
  }
}

function assertDraft(order: { status: SupplierOrderStatus }) {
  if (order.status !== SupplierOrderStatus.DRAFT) {
    throw new DomainTransitionError(
      order.status === SupplierOrderStatus.CANCELLED
        ? "This order was cancelled."
        : "This order has gone to the supplier, so its lines are fixed. A different price is a change on its commitment.",
      order.status,
      SupplierOrderStatus.DRAFT,
    );
  }
}

/** Create a draft order, or change one that has not gone yet. */
export async function saveSupplierOrderDraft(
  principal: DomainPrincipal,
  input: SaveSupplierOrderInput,
  db: DomainDb,
): Promise<SupplierOrderOutcome> {
  await authorizeProjectFinancials(principal, input.projectId, db);
  const supplier = await db.supplier.findUnique({
    select: { archivedAt: true, id: true },
    where: { id: input.supplierId },
  });
  if (!supplier) throw new DomainNotFoundError("That supplier is not listed.");
  if (supplier.archivedAt) {
    throw new DomainValidationError(
      "That supplier is archived. Restore it under Admin, Suppliers, or choose another.",
      "supplierId",
    );
  }
  const description = requireText(
    input.description,
    "Say what the order is for.",
    "description",
  ).slice(0, 300);
  const lines = checkLines(input.lines);
  const subTotalCents = lines.reduce((t, line) => t + line.totalCents, 0);
  const taxCents =
    input.taxCents === null
      ? null
      : requireTax(input.taxCents, subTotalCents, "totalTax");
  await checkMaterials(input.projectId, lines, db);
  const fields = {
    deliveryAddress: input.deliveryAddress?.trim() || null,
    deliveryDate: input.deliveryDay
      ? dayDate(input.deliveryDay, "deliveryDate")
      : null,
    description,
    expectedPaymentDate: input.expectedPaymentDay
      ? dayDate(input.expectedPaymentDay, "expectedPaymentDate")
      : null,
    lines: lines as unknown as Prisma.InputJsonValue,
    notes: input.notes?.trim() || null,
    subTotal: decimal(subTotalCents),
    supplierId: supplier.id,
    supplierReference: input.supplierReference?.trim() || null,
    totalTax: taxCents === null ? null : decimal(taxCents),
  };

  if (!input.orderId) {
    const created = await db.supplierOrder.create({
      data: {
        ...fields,
        createdById: attributionUserId(principal),
        projectId: input.projectId,
        reference: generateSupplierOrderRef(),
      },
    });
    await recordFinancialAudit(
      principal,
      {
        action: "supplier-order.drafted",
        after: { ...fields, reference: created.reference, subTotalCents },
        projectId: input.projectId,
        recordId: created.id,
        recordType: "SUPPLIER_ORDER",
      },
      db,
    );
    return { orderId: created.id, projectId: input.projectId };
  }

  const order = await orderOnProject(
    { orderId: input.orderId, projectId: input.projectId },
    db,
  );
  assertDraft(order);
  assertVersion(order, input.version ?? -1);
  const updated = await db.supplierOrder.updateMany({
    data: { ...fields, version: { increment: 1 } },
    where: {
      id: order.id,
      status: SupplierOrderStatus.DRAFT,
      version: order.version,
    },
  });
  if (updated.count !== 1) throw new DomainStaleVersionError();
  await recordFinancialAudit(
    principal,
    {
      action: "supplier-order.edited",
      after: { ...fields, subTotalCents },
      before: {
        lines: order.lines,
        subTotal: order.subTotal,
        supplierId: order.supplierId,
        totalTax: order.totalTax,
      },
      projectId: input.projectId,
      recordId: order.id,
      recordType: "SUPPLIER_ORDER",
    },
    db,
  );
  return { orderId: order.id, projectId: input.projectId };
}

export type SupplierOrderEmail = {
  readonly to: string;
  readonly subject: string;
  readonly html: string;
};

/** The order email exactly as it would go, for the office to read first. */
export async function prepareSupplierOrderEmail(
  principal: DomainPrincipal,
  input: { readonly projectId: string; readonly orderId: string },
  db: DomainDb,
): Promise<SupplierOrderEmail> {
  const project = await authorizeProjectFinancials(
    principal,
    input.projectId,
    db,
  );
  const order = await orderOnProject(input, db);
  assertDraft(order);
  const to = order.supplier.email?.trim();
  if (!to) {
    throw new DomainValidationError(
      `${order.supplier.name} has no email address. Add one under Admin, Suppliers, or mark the order placed if it went another way.`,
      "supplierId",
    );
  }
  const site = await db.project.findUniqueOrThrow({
    select: {
      location: true,
      siteManager: { select: { email: true, name: true, phone: true } },
    },
    where: { id: project.id },
  });
  const lines = supplierOrderLines(order.lines);
  const { subject, html } = generateSupplierOrderEmail({
    deliveryAddress: order.deliveryAddress ?? site.location ?? null,
    deliveryDay: order.deliveryDate?.toISOString().slice(0, 10) ?? null,
    description: order.description,
    lines,
    notes: order.notes,
    projectName: project.name,
    reference: order.reference,
    siteManager: {
      email: site.siteManager?.email ?? "",
      name: site.siteManager?.name ?? "Unassigned",
      phone: site.siteManager?.phone ?? "",
    },
    subTotalCents: toCents(order.subTotal),
    supplierName: order.supplier.name,
    supplierReference: order.supplierReference,
    taxCents: order.totalTax === null ? null : toCents(order.totalTax),
  });
  return { html, subject, to };
}

/**
 * Turn a draft into the commitment that owns its cost, and mark its
 * materials ordered. One transaction; refuses a draft changed since the
 * caller read it.
 */
async function placeDraft(
  principal: DomainPrincipal,
  input: {
    readonly projectId: string;
    readonly orderId: string;
    readonly version: number;
    readonly how: "SENT" | "PLACED";
    readonly sentTo?: string | null;
  },
  tx: DomainDb,
): Promise<{ readonly commitmentId: string }> {
  const order = await orderOnProject(input, tx);
  assertDraft(order);
  assertVersion(order, input.version);
  const lines = supplierOrderLines(order.lines);
  const materials = await checkMaterials(input.projectId, lines, tx);
  const now = new Date();
  const actor = attributionUserId(principal);

  const commitment = await tx.projectCommitment.create({
    data: {
      baseAmount: order.subTotal,
      baseTax: order.totalTax,
      createdById: actor,
      description: order.description,
      kind: CommitmentKind.SUPPLIER,
      projectId: input.projectId,
      source: CommitmentSource.SUPPLIER_ORDER,
      supplierEmail: order.supplier.email,
      supplierId: order.supplier.id,
      supplierName: order.supplier.name,
      supplyMode: SupplyMode.SUPPLY_ONLY,
      terms: order.supplier.terms,
    },
  });
  if (order.expectedPaymentDate) {
    await tx.plannedPayment.create({
      data: {
        amount: order.subTotal,
        commitmentId: commitment.id,
        createdById: actor,
        description: `Order ${order.reference}`,
        expectedDate: order.expectedPaymentDate,
        projectId: input.projectId,
      },
    });
  }

  const status =
    input.how === "SENT"
      ? SupplierOrderStatus.SENT
      : SupplierOrderStatus.PLACED;
  const placed = await tx.supplierOrder.updateMany({
    data: {
      commitmentId: commitment.id,
      placedAt: now,
      placedById: actor,
      status,
      version: { increment: 1 },
      ...(input.how === "SENT"
        ? { sentAt: now, sentTo: input.sentTo ?? null }
        : {}),
    },
    where: {
      id: order.id,
      status: SupplierOrderStatus.DRAFT,
      version: order.version,
    },
  });
  if (placed.count !== 1) throw new DomainStaleVersionError();

  for (const material of materials) {
    const linked = await tx.material.updateMany({
      data: {
        commitmentId: commitment.id,
        expectedDeliveryDate: order.deliveryDate ?? undefined,
        version: { increment: 1 },
        ...(material.status === MaterialStatus.PENDING
          ? { orderedAt: now, status: MaterialStatus.ORDERED }
          : {}),
      },
      where: { commitmentId: null, id: material.id, version: material.version },
    });
    if (linked.count !== 1) {
      throw new DomainStaleVersionError(
        `${material.name} changed while the order was being placed. Reload and try again.`,
      );
    }
    await recordFinancialAudit(
      principal,
      {
        action: "material.ordered",
        after: {
          commitmentId: commitment.id,
          order: order.reference,
          status:
            material.status === MaterialStatus.PENDING ? "Ordered" : undefined,
        },
        before: { commitmentId: null, status: material.status },
        projectId: input.projectId,
        recordId: material.id,
        recordType: "MATERIAL",
      },
      tx,
    );
  }

  await recordFinancialAudit(
    principal,
    {
      action: "commitment.created",
      after: {
        baseAmount: order.subTotal,
        baseTax: order.totalTax,
        order: order.reference,
        source: CommitmentSource.SUPPLIER_ORDER,
        supplier: order.supplier.name,
      },
      projectId: input.projectId,
      recordId: commitment.id,
      recordType: "COMMITMENT",
    },
    tx,
  );
  await recordFinancialAudit(
    principal,
    {
      action:
        input.how === "SENT" ? "supplier-order.sent" : "supplier-order.placed",
      after: {
        commitmentId: commitment.id,
        sentTo: input.sentTo ?? undefined,
        status,
      },
      before: { status: order.status },
      projectId: input.projectId,
      recordId: order.id,
      recordType: "SUPPLIER_ORDER",
    },
    tx,
  );
  return { commitmentId: commitment.id };
}

/** Mark a draft placed when it went by phone, at the counter or on a portal. */
export async function placeSupplierOrder(
  principal: DomainPrincipal,
  input: {
    readonly projectId: string;
    readonly orderId: string;
    readonly version: number;
  },
  db: TransactionalDomainDb,
): Promise<SupplierOrderOutcome> {
  await authorizeProjectFinancials(principal, input.projectId, db);
  await db.$transaction((tx) =>
    placeDraft(principal, { ...input, how: "PLACED" }, tx),
  );
  return { orderId: input.orderId, projectId: input.projectId };
}

export type SupplierOrderEmailPort = (input: {
  readonly to: string;
  readonly subject: string;
  readonly body: string;
}) => Promise<void>;

/**
 * Email the order after the office has read it, then place it.
 *
 * The email is one outbox effect keyed on the attempt, so a retry of the same
 * attempt never sends the supplier a second order. Placing runs after the
 * email, in its own transaction: if it fails the email has still gone, the
 * order stays a draft, and the same attempt retried replays the send (nothing
 * goes again) and places it. A failed send is recorded and nothing is placed.
 */
export async function sendSupplierOrder(
  principal: DomainPrincipal,
  input: {
    readonly projectId: string;
    readonly orderId: string;
    readonly version: number;
    readonly attemptKey: string;
  },
  db: TransactionalDomainDb,
  send: SupplierOrderEmailPort,
): Promise<
  SupplierOrderOutcome & { readonly to: string; readonly replayed: boolean }
> {
  const attemptKey = requireText(
    input.attemptKey,
    "Missing request key; close the dialog and open it again.",
    "attemptKey",
  );
  const email = await prepareSupplierOrderEmail(principal, input, db);
  const current = await orderOnProject(input, db);
  assertVersion(current, input.version);

  let replayed: boolean;
  try {
    const outcome = await runOutboxEffectWithOutcome(
      db,
      {
        key: `supplier-order:${input.orderId}:${attemptKey}`,
        kind: OutboxEventKind.SUPPLIER_ORDER_SEND,
        payload: {
          orderId: input.orderId,
          subject: email.subject,
          to: email.to,
        },
      },
      async () => {
        await send({ body: email.html, subject: email.subject, to: email.to });
        return { to: email.to };
      },
    );
    replayed = outcome.replayed;
  } catch (error) {
    await recordFinancialAudit(
      principal,
      {
        action: "supplier-order.email-failed",
        after: { subject: email.subject, to: email.to },
        projectId: input.projectId,
        reason:
          error instanceof Error ? error.message.slice(0, 300) : "Send failed",
        recordId: input.orderId,
        recordType: "SUPPLIER_ORDER",
      },
      db,
    ).catch((auditError) =>
      console.error(
        "[project-finance] Could not record a failed supplier order email",
        auditError,
      ),
    );
    throw error;
  }

  await db.$transaction((tx) =>
    placeDraft(principal, { ...input, how: "SENT", sentTo: email.to }, tx),
  );
  return {
    orderId: input.orderId,
    projectId: input.projectId,
    replayed,
    to: email.to,
  };
}

/**
 * Cancel an order. A draft simply stops. One already placed withdraws its
 * commitment and puts its ordered-but-undelivered materials back to selected
 * -- refused once a bill is recorded against it, because then money is owed
 * and the bill has to be voided first. Nothing is sent to the supplier.
 */
export async function cancelSupplierOrder(
  principal: DomainPrincipal,
  input: {
    readonly projectId: string;
    readonly orderId: string;
    readonly version: number;
    readonly reason: string;
  },
  db: TransactionalDomainDb,
): Promise<SupplierOrderOutcome> {
  await authorizeProjectFinancials(principal, input.projectId, db);
  const reason = requireText(
    input.reason,
    "Say why it is cancelled.",
    "reason",
  );
  await db.$transaction(async (tx) => {
    const order = await orderOnProject(input, tx);
    assertVersion(order, input.version);
    if (order.status === SupplierOrderStatus.CANCELLED) {
      throw new DomainTransitionError(
        "This order is already cancelled.",
        order.status,
        SupplierOrderStatus.CANCELLED,
      );
    }
    if (order.commitmentId) {
      const bills = await tx.commitmentBill.count({
        where: {
          commitmentId: order.commitmentId,
          status: CommitmentBillStatus.APPROVED,
        },
      });
      if (bills > 0) {
        throw new DomainTransitionError(
          "A bill is recorded against this order. Void the bill first, or keep the order and record a change.",
          order.status,
          SupplierOrderStatus.CANCELLED,
        );
      }
      await tx.projectCommitment.update({
        data: { cancelledAt: new Date(), version: { increment: 1 } },
        where: { id: order.commitmentId },
      });
      const ordered = await tx.material.findMany({
        select: { id: true, status: true },
        where: { commitmentId: order.commitmentId },
      });
      for (const material of ordered) {
        await tx.material.update({
          data: {
            commitmentId: null,
            version: { increment: 1 },
            ...(material.status === MaterialStatus.ORDERED
              ? { orderedAt: null, status: MaterialStatus.PENDING }
              : {}),
          },
          where: { id: material.id },
        });
        await recordFinancialAudit(
          principal,
          {
            action: "material.order-cancelled",
            after: {
              commitmentId: null,
              status:
                material.status === MaterialStatus.ORDERED
                  ? "Selected"
                  : undefined,
            },
            before: {
              commitmentId: order.commitmentId,
              status: material.status,
            },
            projectId: input.projectId,
            reason,
            recordId: material.id,
            recordType: "MATERIAL",
          },
          tx,
        );
      }
      await recordFinancialAudit(
        principal,
        {
          action: "commitment.withdrawn",
          before: { order: order.reference },
          projectId: input.projectId,
          reason,
          recordId: order.commitmentId,
          recordType: "COMMITMENT",
        },
        tx,
      );
    }
    const cancelled = await tx.supplierOrder.updateMany({
      data: {
        cancelReason: reason,
        cancelledAt: new Date(),
        status: SupplierOrderStatus.CANCELLED,
        version: { increment: 1 },
      },
      where: { id: order.id, version: order.version },
    });
    if (cancelled.count !== 1) throw new DomainStaleVersionError();
    await recordFinancialAudit(
      principal,
      {
        action: "supplier-order.cancelled",
        after: { status: SupplierOrderStatus.CANCELLED },
        before: { status: order.status },
        projectId: input.projectId,
        reason,
        recordId: order.id,
        recordType: "SUPPLIER_ORDER",
      },
      tx,
    );
  });
  return { orderId: input.orderId, projectId: input.projectId };
}
