import { z } from "zod";

// The shapes the Financials section posts. Shape only: whether a record is on
// the project, whether an amount is plausible, and whether a state change is
// allowed are the domain's to decide (lib/domain/project-finance).

const id = z.string().trim().min(1, "Missing a record id").max(200);
const projectId = z.string().trim().min(1, "Project ID is required").max(100);
const day = z.iso.date("Enter a date");
const optionalDay = z.iso.date().nullable();
/** Whole cents. */
const cents = z.number().int("Amounts are in whole cents").min(-1e11).max(1e11);
const text = (max: number) => z.string().trim().max(max);
const reason = z.string().trim().min(1, "Say why").max(1000);
const version = z.number().int().min(0);
const document = z
  .object({ name: z.string().trim().min(1).max(255), url: z.url() })
  .nullable()
  .optional();

const commitmentRef = {
  key: id,
  projectId,
  version: version.nullable(),
};

export const supplyModeSchema = z.enum([
  "LABOUR_ONLY",
  "SUPPLY_AND_INSTALL",
  "SUPPLY_ONLY",
  "PROJECT_COST",
]);

export const createCommitmentSchema = z.object({
  baseCents: cents,
  baseTaxCents: cents.nullable(),
  description: text(200).min(1, "Say what the commitment is for"),
  expectedPaymentDay: optionalDay,
  kind: z.enum(["SUPPLIER", "PROJECT_COST"]),
  projectId,
  supplierEmail: z.email("That email address is not valid").nullable(),
  supplierName: text(200).min(1, "Name who is paid"),
  supplyMode: supplyModeSchema,
  terms: text(200).nullable(),
});

export const updateCommitmentSchema = z.object({
  ...commitmentRef,
  base: z
    .object({
      cents,
      reason: text(1000).nullable(),
      taxCents: cents.nullable(),
    })
    .optional(),
  description: text(200).min(1).optional(),
  supplierEmail: z.email().nullable().optional(),
  supplierName: text(200).nullable().optional(),
  supplyMode: supplyModeSchema.nullable().optional(),
  terms: text(200).nullable().optional(),
});

export const cancelCommitmentSchema = z.object({ ...commitmentRef, reason });

export const addChangeSchema = z.object({
  ...commitmentRef,
  amountCents: cents,
  approve: z.boolean(),
  category: z.enum(["CHANGE", "PERMIT", "EXTRA"]),
  evidence: document,
  reason: text(1000).min(1, "Say what the change is for"),
  taxCents: cents,
});

export const decideChangeSchema = z.object({
  changeId: id,
  decision: z.enum(["APPROVE", "REJECT"]),
  projectId,
  reason: text(1000).nullable(),
  version,
});

export const addPlanSchema = z.object({
  ...commitmentRef,
  amountCents: cents,
  description: text(200).min(1, "Say what the payment is for"),
  expectedDay: day,
});

export const updatePlanSchema = z.object({
  amountCents: cents,
  description: text(200).min(1, "Say what the payment is for"),
  expectedDay: day,
  planId: id,
  projectId,
  version,
});

export const cancelPlanSchema = z.object({
  planId: id,
  projectId,
  reason,
  version,
});

export const correctEarnedSchema = z.object({
  ...commitmentRef,
  earnedCents: cents.nullable(),
  reason,
});

export const allocationsSchema = z.object({
  ...commitmentRef,
  allocations: z.array(z.object({ cents, milestoneId: id })).max(200),
});

export const commitmentBillSchema = z.object({
  document,
  dueDay: optionalDay,
  invoiceNumber: text(80).min(1, "Enter the invoice number"),
  issuedDay: day,
  key: id,
  notes: text(2000).nullable(),
  projectId,
  subTotalCents: cents,
  taxCents: cents,
});

export const packageBillSchema = z.object({
  commitmentKey: id,
  document,
  fields: z.object({
    dueDay: optionalDay,
    invoiceNumber: text(80).min(1, "Enter the invoice number"),
    issuedDay: day,
    notes: text(2000).nullable(),
    subTotalCents: cents,
    taxCents: cents,
  }),
  projectId,
  scheduleId: id,
});

export const voidBillSchema = z.object({
  billId: id,
  projectId,
  reason,
  type: z.enum(["TRADIE_INVOICE", "COMMITMENT_BILL"]),
});

export const billPaymentSchema = z.object({
  amountPaidCents: cents,
  bill: z.object({ id, type: z.enum(["TRADIE_INVOICE", "COMMITMENT_BILL"]) }),
  paidDay: day,
  projectId,
  reference: text(120).nullable(),
});

export const approveInboxSchema = z.object({
  acknowledged: z.object({
    lowConfidence: z.boolean().optional(),
    overCommitment: z.boolean().optional(),
    possibleDuplicate: z.boolean().optional(),
  }),
  commitmentKey: id,
  fields: z.object({
    dueDay: optionalDay,
    invoiceNumber: text(80).min(1, "Enter the invoice number"),
    issuedDay: day,
    notes: text(2000).nullable(),
    subTotalCents: cents,
    taxCents: cents,
  }),
  inboxId: id,
  lines: z
    .array(
      z.object({
        amountCents: cents,
        description: text(300),
        kind: z.enum(["CONTRACT", "EXTRA"]),
        taxCents: cents.nullable(),
      }),
    )
    .max(60),
  projectId,
  raiseExtraAsChange: z.boolean(),
  scheduleId: id,
  version,
});

export const correctInboxSchema = z.object({
  fields: z.object({
    dueDay: optionalDay,
    invoiceNumber: text(80).nullable(),
    issuedDay: optionalDay,
    subTotalCents: cents.nullable(),
    taxCents: cents.nullable(),
  }),
  inboxId: id,
  lines: z
    .array(
      z.object({
        amountCents: cents.nullable(),
        description: text(300),
        taxCents: cents.nullable(),
      }),
    )
    .max(60)
    .optional(),
  projectId,
  version,
});

export const decideInboxSchema = z.object({
  inboxId: id,
  projectId,
  reason,
  version,
});

export const matchBillSchema = z.object({
  commitmentKey: id,
  invoiceId: id,
  projectId,
  scheduleId: id,
});

const allowance = z
  .object({
    cents,
    taxBasis: z.enum(["EX_GST", "INC_GST"]),
    type: z.enum(["PC", "PS"]),
  })
  .nullable();

const materialFields = {
  allowance,
  category: text(80),
  commitmentKey: id.nullable(),
  expectedDeliveryDay: optionalDay,
  milestoneId: id.nullable(),
  name: text(200).min(1, "Name the item"),
  quantity: z
    .number()
    .int()
    .min(1, "Quantity must be at least 1")
    .max(1_000_000),
  totalCents: cents,
};

export const createMaterialSchema = z.object({ ...materialFields, projectId });
export const updateMaterialSchema = z.object({
  ...materialFields,
  materialId: id,
  projectId,
  version,
});

const materialStatus = z.enum(["PENDING", "ORDERED", "DELIVERED", "INSTALLED"]);

export const advanceMaterialSchema = z.object({
  day: optionalDay.optional(),
  materialId: id,
  projectId,
  to: materialStatus,
  version,
});

export const correctMaterialSchema = z.object({
  materialId: id,
  projectId,
  reason,
  to: materialStatus,
  version,
});

export const confirmOwnershipSchema = z.object({
  materialId: id,
  note: reason,
  projectId,
  version,
});

export const materialRefSchema = z.object({ materialId: id, projectId });

export const sendAllowanceSchema = z.object({
  attemptKey: text(200).min(1),
  materialId: id,
  projectId,
});

export const receiptSchema = z.object({
  amountCents: cents,
  projectId,
  receivedDay: day,
  reference: text(120).nullable(),
  stage: z.enum([
    "Deposit",
    "Slab",
    "Frame",
    "Lockup",
    "Interior_Fit_Out",
    "Final",
  ]),
});

export const voidReceiptSchema = z.object({ projectId, reason, receiptId: id });

export const settingsSchema = z.object({
  horizonWeeks: z.number().int(),
  opening: z
    .object({ cents, day, source: text(200).min(1, "Say where it comes from") })
    .nullable(),
  period: z.enum(["WEEKLY", "MONTHLY"]),
  projectId,
  version,
});
