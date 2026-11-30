import {
  CommitmentKind,
  MaterialStatus,
  type AllowanceType,
  type TaxBasis,
} from "@prisma/client";

import { generateAllowanceCheckEmail } from "../../../utils/generate-email";
import type { DomainDb } from "../db";
import { authorizeProjectFinancials } from "../access/projects";
import {
  DomainNotFoundError,
  DomainStaleVersionError,
  DomainTransitionError,
  DomainValidationError,
} from "../errors";
import { attributionUserId, type DomainPrincipal } from "../principal";
import { addMaterialToProject } from "../projects/resources";
import { isCommittedBooking, toCents } from "../tradies/billing-rules";
import {
  sendTradieScheduleReminder,
  type TradieReminderEmailPort,
} from "../tradies/reminders";
import { bookingTrade } from "../tradies/request-rules";
import { recordFinancialAudit } from "./audit";
import { parseTradeCommitmentKey, tradeKeyOf } from "./keys";
import {
  commitmentRow,
  dayDate,
  decimal,
  requireCents,
  requireText,
} from "./shared";

// Materials: selected, ordered, delivered, installed (MAT-01..MAT-07).
//
// A material's cost belongs to one commitment. Linked to a supplier order, the
// order's bills and planned payments are its cash; linked to a trade package,
// it is inside the tradie's price and makes no cash line at all (MAT-03). The
// status never moves a cash date: delivery is what the goods are worth, not
// when they are paid for (MAT-07).
//
// Status moves one step forward at a time, on purpose. Going back is a
// correction, with a reason, and clears the dates it undoes. Nothing cycles.

const LADDER: readonly MaterialStatus[] = [
  MaterialStatus.PENDING,
  MaterialStatus.ORDERED,
  MaterialStatus.DELIVERED,
  MaterialStatus.INSTALLED,
];

const STATUS_LABEL: Record<MaterialStatus, string> = {
  DELIVERED: "Delivered",
  INSTALLED: "Installed",
  ORDERED: "Ordered",
  PENDING: "Selected",
};

const STAMP: Partial<
  Record<MaterialStatus, "orderedAt" | "deliveredAt" | "installedAt">
> = {
  DELIVERED: "deliveredAt",
  INSTALLED: "installedAt",
  ORDERED: "orderedAt",
};

export type MaterialFields = {
  readonly name: string;
  readonly category: string;
  readonly quantity: number;
  /** Ex GST: the item's own cost. */
  readonly totalCents: number;
  readonly milestoneId: string | null;
  /** A supplier order or trade package the cost belongs to. */
  readonly commitmentKey: string | null;
  readonly expectedDeliveryDay: string | null;
  readonly allowance: {
    readonly type: AllowanceType;
    readonly cents: number;
    readonly taxBasis: TaxBasis;
  } | null;
};

type Outcome = { readonly projectId: string; readonly materialId: string };

async function checkFields(
  principal: DomainPrincipal,
  projectId: string,
  fields: MaterialFields,
  db: DomainDb,
) {
  const name = requireText(fields.name, "Name the item.", "name");
  const category = fields.category.trim() || "Materials";
  if (!Number.isInteger(fields.quantity) || fields.quantity <= 0) {
    throw new DomainValidationError(
      "Quantity must be a whole number above 0.",
      "quantity",
    );
  }
  const totalCents = requireCents(fields.totalCents, "totalCost", {
    allowZero: true,
  });
  if (fields.milestoneId) {
    const milestone = await db.milestone.findUnique({
      select: { projectId: true },
      where: { id: fields.milestoneId },
    });
    if (!milestone || milestone.projectId !== projectId) {
      throw new DomainNotFoundError("That activity is not on this project.");
    }
  }
  const commitment = fields.commitmentKey
    ? await commitmentRow(
        principal,
        { key: fields.commitmentKey, projectId },
        db,
        { create: true },
      )
    : null;
  if (commitment && commitment.kind === CommitmentKind.PROJECT_COST) {
    throw new DomainValidationError(
      "A material belongs to a supplier order or a trade package.",
      "commitment",
    );
  }
  if (commitment?.cancelledAt) {
    throw new DomainTransitionError("That commitment was withdrawn.");
  }
  if (fields.allowance) {
    requireCents(fields.allowance.cents, "allowanceAmount", {
      allowZero: true,
    });
  }
  return {
    category,
    commitmentId: commitment?.id ?? null,
    expectedDeliveryDate: fields.expectedDeliveryDay
      ? dayDate(fields.expectedDeliveryDay, "expectedDeliveryDate")
      : null,
    name,
    totalCents,
  };
}

export async function createProjectMaterial(
  principal: DomainPrincipal,
  input: MaterialFields & { readonly projectId: string },
  db: DomainDb,
): Promise<Outcome> {
  await authorizeProjectFinancials(principal, input.projectId, db);
  const checked = await checkFields(principal, input.projectId, input, db);
  const material = await addMaterialToProject(
    principal,
    {
      allowanceAmount: input.allowance ? input.allowance.cents / 100 : null,
      allowanceTaxBasis: input.allowance?.taxBasis ?? null,
      allowanceType: input.allowance?.type ?? null,
      category: checked.category,
      commitmentId: checked.commitmentId,
      expectedDeliveryDate: checked.expectedDeliveryDate,
      milestoneId: input.milestoneId,
      name: checked.name,
      projectId: input.projectId,
      quantity: input.quantity,
      totalCost: checked.totalCents / 100,
      unitCost: checked.totalCents / 100 / input.quantity,
    },
    db,
  );
  await recordFinancialAudit(
    principal,
    {
      action: "material.created",
      after: { ...input, status: STATUS_LABEL.PENDING },
      projectId: input.projectId,
      recordId: material.id,
      recordType: "MATERIAL",
    },
    db,
  );
  return { materialId: material.id, projectId: input.projectId };
}

async function materialOnProject(
  input: { readonly projectId: string; readonly materialId: string },
  db: DomainDb,
) {
  const material = await db.material.findUnique({
    where: { id: input.materialId },
  });
  if (!material || material.projectId !== input.projectId) {
    throw new DomainNotFoundError("That material is not on this project.");
  }
  return material;
}

type MaterialRow = Awaited<ReturnType<typeof materialOnProject>>;

function snapshot(material: MaterialRow) {
  return {
    allowanceAmount: material.allowanceAmount,
    allowanceTaxBasis: material.allowanceTaxBasis,
    allowanceType: material.allowanceType,
    commitmentId: material.commitmentId,
    expectedDeliveryDate: material.expectedDeliveryDate,
    milestoneId: material.milestoneId,
    name: material.name,
    quantity: material.quantity,
    status: STATUS_LABEL[material.status],
    totalCost: material.totalCost,
  };
}

export async function updateProjectMaterial(
  principal: DomainPrincipal,
  input: MaterialFields & {
    readonly projectId: string;
    readonly materialId: string;
    readonly version: number;
  },
  db: DomainDb,
): Promise<Outcome> {
  await authorizeProjectFinancials(principal, input.projectId, db);
  const before = await materialOnProject(input, db);
  const checked = await checkFields(principal, input.projectId, input, db);
  const updated = await db.material.updateMany({
    data: {
      allowanceAmount: input.allowance ? decimal(input.allowance.cents) : null,
      allowanceTaxBasis: input.allowance?.taxBasis ?? null,
      allowanceType: input.allowance?.type ?? null,
      category: checked.category,
      commitmentId: checked.commitmentId,
      expectedDeliveryDate: checked.expectedDeliveryDate,
      milestoneId: input.milestoneId,
      name: checked.name,
      // A new owner of its cost, or a new activity (and so a different trade
      // package), has not been checked against the trade price; the
      // double-count confirmation is asked again.
      ...(checked.commitmentId !== before.commitmentId
      || (input.milestoneId ?? null) !== before.milestoneId
        ? { ownershipConfirmedAt: null, ownershipConfirmedBy: null }
        : {}),
      quantity: input.quantity,
      totalCost: decimal(checked.totalCents),
      unitCost: decimal(Math.round(checked.totalCents / input.quantity)),
      version: { increment: 1 },
    },
    where: { id: before.id, version: input.version },
  });
  if (updated.count !== 1) throw new DomainStaleVersionError();
  const after = await materialOnProject(input, db);
  await recordFinancialAudit(
    principal,
    {
      action: "material.updated",
      after: snapshot(after),
      before: snapshot(before),
      projectId: input.projectId,
      recordId: before.id,
      recordType: "MATERIAL",
    },
    db,
  );
  return { materialId: before.id, projectId: input.projectId };
}

/** Move a material one step along Selected, Ordered, Delivered, Installed. */
export async function advanceMaterialStatus(
  principal: DomainPrincipal,
  input: {
    readonly projectId: string;
    readonly materialId: string;
    readonly version: number;
    readonly to: MaterialStatus;
    /** The day it happened; today when not given. */
    readonly day?: string | null;
  },
  db: DomainDb,
): Promise<Outcome> {
  await authorizeProjectFinancials(principal, input.projectId, db);
  const material = await materialOnProject(input, db);
  const from = LADDER.indexOf(material.status);
  const to = LADDER.indexOf(input.to);
  if (to !== from + 1) {
    throw new DomainTransitionError(
      to <= from
        ? `This item is already ${STATUS_LABEL[material.status].toLowerCase()}. Use Correct status to move it back.`
        : `Mark it ${STATUS_LABEL[LADDER[from + 1]].toLowerCase()} first.`,
      material.status,
      input.to,
    );
  }
  if (input.to === MaterialStatus.ORDERED && !material.commitmentId) {
    throw new DomainValidationError(
      "Link the supplier order or trade package it is bought under before marking it ordered.",
      "commitment",
    );
  }
  const at = input.day ? dayDate(input.day, "day") : new Date();
  const stamp = STAMP[input.to]!;
  const updated = await db.material.updateMany({
    data: { [stamp]: at, status: input.to, version: { increment: 1 } },
    where: { id: material.id, status: material.status, version: input.version },
  });
  if (updated.count !== 1) throw new DomainStaleVersionError();
  await recordFinancialAudit(
    principal,
    {
      action: "material.status",
      after: { at, status: STATUS_LABEL[input.to] },
      before: { status: STATUS_LABEL[material.status] },
      projectId: input.projectId,
      recordId: material.id,
      recordType: "MATERIAL",
    },
    db,
  );
  return { materialId: material.id, projectId: input.projectId };
}

/** Move a material back to an earlier status, deliberately, with a reason. */
export async function correctMaterialStatus(
  principal: DomainPrincipal,
  input: {
    readonly projectId: string;
    readonly materialId: string;
    readonly version: number;
    readonly to: MaterialStatus;
    readonly reason: string;
  },
  db: DomainDb,
): Promise<Outcome> {
  await authorizeProjectFinancials(principal, input.projectId, db);
  const reason = requireText(
    input.reason,
    "Say why the status is being corrected.",
    "reason",
  );
  const material = await materialOnProject(input, db);
  const from = LADDER.indexOf(material.status);
  const to = LADDER.indexOf(input.to);
  if (to >= from) {
    throw new DomainTransitionError(
      "A correction moves an item back. To move it forward, advance it.",
      material.status,
      input.to,
    );
  }
  const cleared = Object.fromEntries(
    LADDER.slice(to + 1)
      .map((status) => STAMP[status])
      .filter(Boolean)
      .map((field) => [field!, null]),
  );
  const updated = await db.material.updateMany({
    data: { ...cleared, status: input.to, version: { increment: 1 } },
    where: { id: material.id, status: material.status, version: input.version },
  });
  if (updated.count !== 1) throw new DomainStaleVersionError();
  await recordFinancialAudit(
    principal,
    {
      action: "material.status-corrected",
      after: { status: STATUS_LABEL[input.to] },
      before: {
        deliveredAt: material.deliveredAt,
        installedAt: material.installedAt,
        orderedAt: material.orderedAt,
        status: STATUS_LABEL[material.status],
      },
      projectId: input.projectId,
      reason,
      recordId: material.id,
      recordType: "MATERIAL",
    },
    db,
  );
  return { materialId: material.id, projectId: input.projectId };
}

/**
 * Resolve the double-count check (COM-07): a person confirms that the supplier
 * order for this item is not also inside the trade price of its activity.
 */
export async function confirmMaterialOwnership(
  principal: DomainPrincipal,
  input: {
    readonly projectId: string;
    readonly materialId: string;
    readonly version: number;
    readonly note: string;
  },
  db: DomainDb,
): Promise<Outcome> {
  await authorizeProjectFinancials(principal, input.projectId, db);
  const note = requireText(
    input.note,
    "Say how you checked it is not in the trade price.",
    "note",
  );
  const material = await materialOnProject(input, db);
  const updated = await db.material.updateMany({
    data: {
      ownershipConfirmedAt: new Date(),
      ownershipConfirmedBy: attributionUserId(principal),
      version: { increment: 1 },
    },
    where: { id: material.id, version: input.version },
  });
  if (updated.count !== 1) throw new DomainStaleVersionError();
  await recordFinancialAudit(
    principal,
    {
      action: "material.ownership-confirmed",
      after: { commitmentId: material.commitmentId },
      projectId: input.projectId,
      reason: note,
      recordId: material.id,
      recordType: "MATERIAL",
    },
    db,
  );
  return { materialId: material.id, projectId: input.projectId };
}

// ---------------------------------------------------------------------------
// Allowance follow-up (MAT-05, MAT-05a). Nothing happens on its own when a
// variance is found: the office picks one of two actions, and the choice is
// recorded either way.
// ---------------------------------------------------------------------------

async function allowanceOf(
  input: { readonly projectId: string; readonly materialId: string },
  db: DomainDb,
) {
  const material = await materialOnProject(input, db);
  if (!material.allowanceType || material.allowanceAmount === null) {
    throw new DomainTransitionError("This item has no PC or PS allowance.");
  }
  // The item's cost is recorded ex GST and states no tax of its own, so only
  // an ex GST allowance can be set against it. No rate is assumed to bring an
  // inc GST allowance onto the same basis.
  if (material.allowanceTaxBasis === "INC_GST") {
    throw new DomainTransitionError(
      "This allowance is stated inc GST and the item's cost ex GST, with no tax recorded to compare them. Check the difference by hand.",
    );
  }
  const allowanceCents = toCents(material.allowanceAmount);
  const actualCents = toCents(material.totalCost);
  if (allowanceCents === actualCents) {
    throw new DomainTransitionError("This item matches its allowance.");
  }
  return { actualCents, allowanceCents, material };
}

/**
 * The office chose to raise a variation for an allowance difference. Recorded
 * here; the variation itself is raised by hand in the existing variation
 * workflow, prefilled with what this returns.
 */
export async function recordAllowanceVariationChoice(
  principal: DomainPrincipal,
  input: { readonly projectId: string; readonly materialId: string },
  db: DomainDb,
): Promise<{
  readonly projectId: string;
  readonly milestoneId: string | null;
  readonly description: string;
  readonly differenceCents: number;
}> {
  await authorizeProjectFinancials(principal, input.projectId, db);
  const { actualCents, allowanceCents, material } = await allowanceOf(
    input,
    db,
  );
  const differenceCents = actualCents - allowanceCents;
  const description = `${material.allowanceType === "PC" ? "Prime cost" : "Provisional sum"} adjustment: ${material.name}`;
  await recordFinancialAudit(
    principal,
    {
      action: "allowance.follow-up.variation",
      after: { actualCents, allowanceCents, differenceCents },
      projectId: input.projectId,
      recordId: material.id,
      recordType: "MATERIAL",
    },
    db,
  );
  return {
    description,
    differenceCents,
    milestoneId: material.milestoneId,
    projectId: input.projectId,
  };
}

export type AllowanceCheckEmail = {
  readonly to: string;
  readonly subject: string;
  readonly html: string;
  readonly scheduleId: string;
  /** The material's version the email was written from. */
  readonly materialVersion: number;
};

/**
 * The email asking the tradie to confirm an amount, exactly as it would go.
 * Only for an item supplied under a trade package: a supplier order has no
 * tradie to ask.
 */
export async function prepareAllowanceCheckEmail(
  principal: DomainPrincipal,
  input: { readonly projectId: string; readonly materialId: string },
  db: DomainDb,
): Promise<AllowanceCheckEmail> {
  const project = await authorizeProjectFinancials(
    principal,
    input.projectId,
    db,
  );
  const { actualCents, allowanceCents, material } = await allowanceOf(
    input,
    db,
  );
  const commitment = material.commitmentId
    ? await db.projectCommitment.findUnique({
        select: { kind: true, sourceKey: true, trade: true, tradieId: true },
        where: { id: material.commitmentId },
      })
    : null;
  const tradeKey = commitment?.sourceKey
    ? parseTradeCommitmentKey(commitment.sourceKey)?.tradeKey
    : undefined;
  if (
    !commitment
    || commitment.kind !== CommitmentKind.TRADE
    || !commitment.tradieId
    || !tradeKey
  ) {
    throw new DomainTransitionError(
      "Only an item supplied under a tradie's package can be checked with the tradie. Raise a variation, or contact the supplier directly.",
    );
  }
  // Only the package's own bookings: the same tradie in another trade on
  // this job is a different package and a different reference.
  const bookings = (
    await db.tradieSchedule.findMany({
      orderBy: { scheduledDate: "asc" },
      select: {
        id: true,
        refToken: true,
        status: true,
        trade: true,
        tradie: { select: { email: true, name: true, trade: true } },
      },
      where: { projectId: input.projectId, tradieId: commitment.tradieId },
    })
  ).filter((b) => tradeKeyOf(bookingTrade(b)) === tradeKey);
  const booking =
    bookings.find((b) => isCommittedBooking(b.status)) ?? bookings[0];
  if (!booking) {
    throw new DomainTransitionError(
      "That tradie has no booking in this package on this project.",
    );
  }
  const to = booking.tradie.email.trim();
  if (!to) throw new DomainTransitionError("This tradie has no email address.");
  const site = await db.project.findUniqueOrThrow({
    select: {
      siteManager: { select: { email: true, name: true, phone: true } },
    },
    where: { id: project.id },
  });
  const { subject, html } = generateAllowanceCheckEmail({
    actualCents,
    allowanceCents,
    allowanceLabel:
      material.allowanceType === "PC"
        ? "prime cost allowance"
        : "provisional sum",
    itemName: material.name,
    projectName: project.name,
    reference: booking.refToken,
    siteManager: {
      email: site.siteManager?.email ?? "",
      name: site.siteManager?.name ?? "Unassigned",
      phone: site.siteManager?.phone ?? "",
    },
    taxBasisLabel:
      material.allowanceTaxBasis === "INC_GST" ? "inc GST" : "ex GST",
    trade: commitment.trade ?? "your trade",
    tradieName: booking.tradie.name,
  });
  return {
    html,
    materialVersion: material.version,
    scheduleId: booking.id,
    subject,
    to,
  };
}

/**
 * Send the allowance check after the office has read it. `attemptKey` belongs
 * to the attempt: a retry of the same attempt is the same email. The send and
 * its outcome -- the address it went to, or why it failed -- are recorded.
 */
export async function sendAllowanceCheckEmail(
  principal: DomainPrincipal,
  input: {
    readonly projectId: string;
    readonly materialId: string;
    readonly attemptKey: string;
    /** The material's version the office previewed the email from. */
    readonly materialVersion: number;
  },
  db: DomainDb,
  send: TradieReminderEmailPort,
): Promise<{ readonly to: string; readonly alreadySent: boolean }> {
  const attemptKey = requireText(
    input.attemptKey,
    "Missing request key; close the dialog and open it again.",
    "attemptKey",
  );
  const email = await prepareAllowanceCheckEmail(principal, input, db);
  // The office reads the email before sending it: an item changed since then
  // would send amounts nobody saw.
  if (email.materialVersion !== input.materialVersion) {
    throw new DomainStaleVersionError(
      "This item changed after the email was previewed. Preview it again before sending.",
      input.materialVersion,
      email.materialVersion,
    );
  }
  let sent: Awaited<ReturnType<typeof sendTradieScheduleReminder>>;
  try {
    sent = await sendTradieScheduleReminder(
      principal,
      {
        body: email.html,
        idempotencyKey: `allowance-check:${input.materialId}:${attemptKey}`,
        scheduleId: email.scheduleId,
        subject: email.subject,
      },
      db,
      send,
    );
  } catch (error) {
    await recordFinancialAudit(
      principal,
      {
        action: "allowance.follow-up.email-failed",
        after: { subject: email.subject, to: email.to },
        projectId: input.projectId,
        reason:
          error instanceof Error ? error.message.slice(0, 300) : "Send failed",
        recordId: input.materialId,
        recordType: "MATERIAL",
      },
      db,
    ).catch((auditError) =>
      console.error(
        "[project-finance] Could not record a failed allowance email",
        auditError,
      ),
    );
    throw error;
  }
  // The email went. A failure to record that is not a failed send: it is
  // reported, and the office is told it went, so nobody sends it again.
  try {
    await recordFinancialAudit(
      principal,
      {
        action: sent.alreadySent
          ? "allowance.follow-up.email-replayed"
          : "allowance.follow-up.email-sent",
        after: { subject: email.subject, to: sent.to },
        projectId: input.projectId,
        recordId: input.materialId,
        recordType: "MATERIAL",
      },
      db,
    );
  } catch (auditError) {
    console.error(
      `[project-finance] The allowance email for material ${input.materialId} went, but its audit row could not be written`,
      auditError,
    );
  }
  return sent;
}
