"use server";

import { revalidateTag } from "next/cache";
import type { z } from "zod";

import { auth } from "@clerk/nextjs/server";
import { sendEmail } from "@/lib/azureClient";
import { blobStoreIdFromToken } from "@/lib/blob-url";
import {
  DomainAuthorizationError,
  DomainValidationError,
} from "@/lib/domain/errors";
import { userPrincipal, type DomainPrincipal } from "@/lib/domain/principal";
import {
  approveInboxBill,
  correctInboxBill,
  holdInboxBill,
  matchUnplacedBill,
  recordPackageBill,
  rejectInboxBill,
  setBillWithheld,
  voidPackageBill,
} from "@/lib/domain/project-finance/bills";
import {
  cancelSupplierOrder,
  placeSupplierOrder,
  prepareSupplierOrderEmail,
  saveSupplierOrderDraft,
  sendSupplierOrder,
  type SupplierOrderEmail,
} from "@/lib/domain/project-finance/supplier-orders";
import {
  addCommitmentChange,
  addPlannedPayment,
  cancelCommitment,
  cancelPlannedPayment,
  correctEarnedValue,
  createCommitment,
  createTradieCommitment,
  decideCommitmentChange,
  recordBillPayment,
  recordCommitmentBill,
  setCommitmentAllocations,
  updateCommitment,
  updatePlannedPayment,
  voidCommitmentBill,
} from "@/lib/domain/project-finance/commitments";
import {
  advanceMaterialStatus,
  confirmMaterialOwnership,
  correctMaterialStatus,
  createProjectMaterial,
  prepareAllowanceCheckEmail,
  recordAllowanceVariationChoice,
  sendAllowanceCheckEmail,
  updateProjectMaterial,
  type AllowanceCheckEmail,
} from "@/lib/domain/project-finance/materials";
import {
  getProjectFinanceOverview,
  type ProjectFinanceOverview,
} from "@/lib/domain/project-finance/overview";
import {
  recordClientReceipt,
  updateClientReceipt,
  updateFinancialSettings,
  voidClientReceipt,
} from "@/lib/domain/project-finance/receipts";
import {
  prepareTradieInvoiceRecheck,
  requestTradieInvoiceRecheck,
  type TradieInvoiceRecheck,
} from "@/lib/domain/tradies/invoice-recheck";
import {
  readTradieInvoiceDocument,
  type TradieInvoiceDocumentFields,
} from "@/lib/domain/tradies/invoice-document";
import {
  domainActionFailure,
  type DomainActionFailure,
} from "@/lib/http/domain-response";
import prisma from "@/lib/prisma";
import { CACHE_PROFILES } from "@/types/cache";
import {
  readTradieInvoiceDocumentSchema,
  previewInvoiceRecheckSchema,
  sendInvoiceRecheckSchema,
} from "@/utils/validators/tradie-invoices";
import {
  addChangeSchema,
  addPlanSchema,
  advanceMaterialSchema,
  allocationsSchema,
  approveInboxSchema,
  billPaymentSchema,
  cancelCommitmentSchema,
  cancelPlanSchema,
  commitmentBillSchema,
  confirmOwnershipSchema,
  correctEarnedSchema,
  correctInboxSchema,
  correctMaterialSchema,
  createCommitmentSchema,
  createMaterialSchema,
  createTradieCommitmentSchema,
  decideChangeSchema,
  decideInboxSchema,
  matchBillSchema,
  materialRefSchema,
  packageBillSchema,
  receiptSchema,
  sendAllowanceSchema,
  settingsSchema,
  updateCommitmentSchema,
  updateMaterialSchema,
  updatePlanSchema,
  updateReceiptSchema,
  voidBillSchema,
  voidReceiptSchema,
  withholdBillSchema,
  saveSupplierOrderSchema,
  supplierOrderRefSchema,
  placeSupplierOrderSchema,
  sendSupplierOrderSchema,
  cancelSupplierOrderSchema,
} from "@/utils/validators/project-finance";

import { getUserByClerkIdCached } from "./user";

// The Financials section's door (Cash flow, Commitments, Bills inbox,
// Materials). Every export is a Server Action -- a POST anyone signed in can
// send with arguments of their choosing -- so each resolves its caller here
// and hands the domain a principal; every command refuses anyone who may not
// see the project's money before it reads a figure (SEC-01).
//
// A write answers with the whole overview read again after it committed, so
// every figure on screen -- the summary band, the cash grid, the integrity
// checks -- refreshes from the same canonical records (BILL-10, SUM-06). A
// refusal answers with the domain's own sentence; nothing here reports a
// success the write did not have (INT-05).

export type ProjectFinanceResult =
  | { readonly ok: true; readonly overview: ProjectFinanceOverview }
  /**
   * The write committed, but the overview could not be read back. The
   * client reads it again; it must not repeat the write.
   */
  | { readonly ok: true; readonly overview: null }
  | DomainActionFailure;

/**
 * The signed-in caller. No session is refused outright rather than mapped to
 * the system principal `currentPrincipal` gives a request without one: that
 * is right for a cron, and would be full access here.
 */
async function caller(): Promise<DomainPrincipal> {
  const { userId } = await auth();
  if (!userId) throw new DomainAuthorizationError("Sign in to continue.");
  const user = await getUserByClerkIdCached(userId);
  if (!user) throw new DomainAuthorizationError("Sign in to continue.");
  return userPrincipal(user);
}

function parse<S extends z.ZodType>(schema: S, raw: unknown): z.output<S> {
  const result = schema.safeParse(raw);
  if (!result.success) {
    throw new DomainValidationError(
      result.error.issues[0]?.message ?? "Some details are missing.",
    );
  }
  return result.data;
}

/** The project page reads milestone spend, materials and bills from its cache. */
function expireProject(projectId: string) {
  revalidateTag("projects", CACHE_PROFILES.MEDIUM);
  revalidateTag(`project-${projectId}`, CACHE_PROFILES.MEDIUM);
}

async function answer(
  run: (principal: DomainPrincipal) => Promise<{ projectId: string }>,
): Promise<ProjectFinanceResult> {
  try {
    const principal = await caller();
    const { projectId } = await run(principal);
    expireProject(projectId);
    // The write has committed. A failure to read the figures back is not a
    // failed write: saying so would have the office save it a second time.
    try {
      return {
        ok: true,
        overview: await getProjectFinanceOverview(
          principal,
          { projectId },
          prisma,
        ),
      };
    } catch (readError) {
      console.error(
        `[project-finance] Saved on project ${projectId}, but the overview could not be read back`,
        readError,
      );
      return { ok: true, overview: null };
    }
  } catch (error) {
    const failure = domainActionFailure(error);
    if (failure) return failure;
    throw error;
  }
}

const storeId = () => blobStoreIdFromToken(process.env.BLOB_READ_WRITE_TOKEN);

export async function fetchProjectFinanceOverview(
  projectId: string,
): Promise<
  | { readonly ok: true; readonly overview: ProjectFinanceOverview }
  | DomainActionFailure
> {
  try {
    const principal = await caller();
    return {
      ok: true,
      overview: await getProjectFinanceOverview(
        principal,
        { projectId },
        prisma,
      ),
    };
  } catch (error) {
    const failure = domainActionFailure(error);
    if (failure) return failure;
    throw error;
  }
}

// ---- commitments -----------------------------------------------------------

export async function createCommitmentAction(raw: unknown) {
  return answer(async (principal) => {
    const input = parse(createCommitmentSchema, raw);
    return prisma.$transaction((tx) => createCommitment(principal, input, tx));
  });
}

export async function createTradieCommitmentAction(raw: unknown) {
  return answer(async (principal) => {
    const input = parse(createTradieCommitmentSchema, raw);
    return prisma.$transaction((tx) =>
      createTradieCommitment(principal, input, tx),
    );
  });
}

export async function updateCommitmentAction(raw: unknown) {
  return answer(async (principal) => {
    const input = parse(updateCommitmentSchema, raw);
    return prisma.$transaction((tx) => updateCommitment(principal, input, tx));
  });
}

export async function cancelCommitmentAction(raw: unknown) {
  return answer(async (principal) => {
    const input = parse(cancelCommitmentSchema, raw);
    return prisma.$transaction((tx) => cancelCommitment(principal, input, tx));
  });
}

export async function addCommitmentChangeAction(raw: unknown) {
  return answer(async (principal) => {
    const input = parse(addChangeSchema, raw);
    return prisma.$transaction((tx) =>
      addCommitmentChange(principal, input, tx),
    );
  });
}

export async function decideCommitmentChangeAction(raw: unknown) {
  return answer(async (principal) => {
    const input = parse(decideChangeSchema, raw);
    return prisma.$transaction((tx) =>
      decideCommitmentChange(principal, input, tx),
    );
  });
}

export async function addPlannedPaymentAction(raw: unknown) {
  return answer(async (principal) => {
    const input = parse(addPlanSchema, raw);
    return prisma.$transaction((tx) => addPlannedPayment(principal, input, tx));
  });
}

export async function updatePlannedPaymentAction(raw: unknown) {
  return answer(async (principal) => {
    const input = parse(updatePlanSchema, raw);
    return prisma.$transaction((tx) =>
      updatePlannedPayment(principal, input, tx),
    );
  });
}

export async function cancelPlannedPaymentAction(raw: unknown) {
  return answer(async (principal) => {
    const input = parse(cancelPlanSchema, raw);
    return prisma.$transaction((tx) =>
      cancelPlannedPayment(principal, input, tx),
    );
  });
}

export async function correctEarnedValueAction(raw: unknown) {
  return answer(async (principal) => {
    const input = parse(correctEarnedSchema, raw);
    return prisma.$transaction((tx) =>
      correctEarnedValue(principal, input, tx),
    );
  });
}

export async function setCommitmentAllocationsAction(raw: unknown) {
  return answer(async (principal) => {
    const input = parse(allocationsSchema, raw);
    return prisma.$transaction((tx) =>
      setCommitmentAllocations(principal, input, tx),
    );
  });
}

// ---- bills -----------------------------------------------------------------

export async function recordCommitmentBillAction(raw: unknown) {
  return answer(async (principal) => {
    const input = parse(commitmentBillSchema, raw);
    return prisma.$transaction((tx) =>
      recordCommitmentBill(
        principal,
        { ...input, documentStoreId: storeId() },
        tx,
      ),
    );
  });
}

export async function recordPackageBillAction(raw: unknown) {
  return answer(async (principal) => {
    const input = parse(packageBillSchema, raw);
    return prisma.$transaction((tx) =>
      recordPackageBill(principal, input, tx, { documentStoreId: storeId() }),
    );
  });
}

export async function voidBillAction(raw: unknown) {
  return answer(async (principal) => {
    const input = parse(voidBillSchema, raw);
    return prisma.$transaction((tx) =>
      input.type === "TRADIE_INVOICE"
        ? voidPackageBill(
            principal,
            {
              invoiceId: input.billId,
              projectId: input.projectId,
              reason: input.reason,
            },
            tx,
          )
        : voidCommitmentBill(principal, input, tx),
    );
  });
}

export async function recordBillPaymentAction(raw: unknown) {
  return answer(async (principal) => {
    const input = parse(billPaymentSchema, raw);
    return prisma.$transaction((tx) => recordBillPayment(principal, input, tx));
  });
}

export async function approveInboxBillAction(raw: unknown) {
  return answer(async (principal) => {
    const input = parse(approveInboxSchema, raw);
    return approveInboxBill(principal, input, prisma, {
      documentStoreId: storeId(),
    });
  });
}

/** Withhold part of a recorded bill, change it, or release it (amount 0). */
export async function setBillWithheldAction(raw: unknown) {
  return answer(async (principal) => {
    const input = parse(withholdBillSchema, raw);
    return prisma.$transaction((tx) => setBillWithheld(principal, input, tx));
  });
}

export async function correctInboxBillAction(raw: unknown) {
  return answer(async (principal) => {
    const input = parse(correctInboxSchema, raw);
    return prisma.$transaction((tx) => correctInboxBill(principal, input, tx));
  });
}

export async function holdInboxBillAction(raw: unknown) {
  return answer(async (principal) => {
    const input = parse(decideInboxSchema, raw);
    return prisma.$transaction((tx) => holdInboxBill(principal, input, tx));
  });
}

export async function rejectInboxBillAction(raw: unknown) {
  return answer(async (principal) => {
    const input = parse(decideInboxSchema, raw);
    return prisma.$transaction((tx) => rejectInboxBill(principal, input, tx));
  });
}

export async function matchUnplacedBillAction(raw: unknown) {
  return answer(async (principal) => {
    const input = parse(matchBillSchema, raw);
    return prisma.$transaction((tx) => matchUnplacedBill(principal, input, tx));
  });
}

export type TradieInvoiceDocumentResult =
  | { readonly ok: true; readonly fields: TradieInvoiceDocumentFields }
  | DomainActionFailure;

/**
 * Read an uploaded bill to fill in the Record bill form. Writes nothing: the
 * document is attached when the bill is recorded.
 */
export async function readBillDocumentAction(raw: {
  projectId: string;
  name: string;
  url: string;
  contentType: string;
}): Promise<TradieInvoiceDocumentResult> {
  try {
    const principal = await caller();
    const parsed = readTradieInvoiceDocumentSchema.safeParse(raw);
    if (!parsed.success) {
      throw new DomainValidationError(
        parsed.error.issues[0]?.message ?? "Some details are missing.",
      );
    }
    const input = parsed.data;
    // Loaded here, not at the top: the model module throws on import without
    // its gateway key, and that must not take every other action down too.
    const { readTradieInvoiceWithAi } =
      await import("@/lib/agent/tradieInvoiceExtractionAgent");
    const fields = await readTradieInvoiceDocument(
      principal,
      {
        contentType: input.contentType,
        document: { name: input.name, url: input.url },
        projectId: input.projectId,
        storeId: storeId(),
      },
      prisma,
      readTradieInvoiceWithAi,
    );
    return { fields, ok: true };
  } catch (error) {
    const failure = domainActionFailure(error);
    if (failure) return failure;
    throw error;
  }
}

// ---- over-billed booking recheck ----------------------------------------------

export type InvoiceRecheckPreviewResult =
  | { readonly ok: true; readonly recheck: TradieInvoiceRecheck }
  | DomainActionFailure;

/** The recheck email exactly as it would go, for the dialog to show first. */
export async function previewInvoiceRecheckAction(raw: {
  projectId: string;
  scheduleId: string;
}): Promise<InvoiceRecheckPreviewResult> {
  try {
    const principal = await caller();
    const input = parse(previewInvoiceRecheckSchema, raw);
    const recheck = await prepareTradieInvoiceRecheck(principal, input, prisma);
    return { ok: true, recheck };
  } catch (error) {
    const failure = domainActionFailure(error);
    if (failure) return failure;
    throw error;
  }
}

export type EmailSendResult =
  | {
      readonly ok: true;
      readonly to: string;
      /** This attempt had already gone out; nothing was sent again. */
      readonly alreadySent: boolean;
    }
  | DomainActionFailure;

/**
 * Email the tradie the recheck. The dialog holds `attemptKey` until a send
 * succeeds (`useIdempotencyKey`), so a retry is the same email, not a second.
 */
export async function sendInvoiceRecheckAction(raw: {
  projectId: string;
  scheduleId: string;
  attemptKey: string;
}): Promise<EmailSendResult> {
  try {
    const principal = await caller();
    const input = parse(sendInvoiceRecheckSchema, raw);
    const sent = await requestTradieInvoiceRecheck(
      principal,
      input,
      prisma,
      (message) => sendEmail(message),
    );
    revalidateTag(`project-${input.projectId}`, CACHE_PROFILES.MEDIUM);
    return { alreadySent: sent.alreadySent, ok: true, to: sent.to };
  } catch (error) {
    const failure = domainActionFailure(error);
    if (failure) return failure;
    throw error;
  }
}

// ---- materials ---------------------------------------------------------------

export async function createMaterialAction(raw: unknown) {
  return answer(async (principal) => {
    const input = parse(createMaterialSchema, raw);
    return prisma.$transaction((tx) =>
      createProjectMaterial(principal, input, tx),
    );
  });
}

export async function updateMaterialAction(raw: unknown) {
  return answer(async (principal) => {
    const input = parse(updateMaterialSchema, raw);
    return prisma.$transaction((tx) =>
      updateProjectMaterial(principal, input, tx),
    );
  });
}

export async function advanceMaterialAction(raw: unknown) {
  return answer(async (principal) => {
    const input = parse(advanceMaterialSchema, raw);
    return prisma.$transaction((tx) =>
      advanceMaterialStatus(principal, input, tx),
    );
  });
}

export async function correctMaterialAction(raw: unknown) {
  return answer(async (principal) => {
    const input = parse(correctMaterialSchema, raw);
    return prisma.$transaction((tx) =>
      correctMaterialStatus(principal, input, tx),
    );
  });
}

export async function confirmMaterialOwnershipAction(raw: unknown) {
  return answer(async (principal) => {
    const input = parse(confirmOwnershipSchema, raw);
    return prisma.$transaction((tx) =>
      confirmMaterialOwnership(principal, input, tx),
    );
  });
}

export type AllowanceVariationResult =
  | {
      readonly ok: true;
      readonly prefill: {
        readonly milestoneId: string | null;
        readonly description: string;
        readonly differenceCents: number;
      };
    }
  | DomainActionFailure;

/**
 * Record that the office chose to raise a variation for an allowance
 * difference, and hand back what the variation form opens with. No variation
 * is raised here: the office raises it in the variation workflow.
 */
export async function chooseAllowanceVariationAction(
  raw: unknown,
): Promise<AllowanceVariationResult> {
  try {
    const principal = await caller();
    const input = parse(materialRefSchema, raw);
    const choice = await prisma.$transaction((tx) =>
      recordAllowanceVariationChoice(principal, input, tx),
    );
    return {
      ok: true,
      prefill: {
        description: choice.description,
        differenceCents: choice.differenceCents,
        milestoneId: choice.milestoneId,
      },
    };
  } catch (error) {
    const failure = domainActionFailure(error);
    if (failure) return failure;
    throw error;
  }
}

export type AllowanceEmailPreviewResult =
  | { readonly ok: true; readonly email: AllowanceCheckEmail }
  | DomainActionFailure;

export async function previewAllowanceEmailAction(
  raw: unknown,
): Promise<AllowanceEmailPreviewResult> {
  try {
    const principal = await caller();
    const input = parse(materialRefSchema, raw);
    const email = await prepareAllowanceCheckEmail(principal, input, prisma);
    return { email, ok: true };
  } catch (error) {
    const failure = domainActionFailure(error);
    if (failure) return failure;
    throw error;
  }
}

export async function sendAllowanceEmailAction(
  raw: unknown,
): Promise<EmailSendResult> {
  try {
    const principal = await caller();
    const input = parse(sendAllowanceSchema, raw);
    const sent = await sendAllowanceCheckEmail(
      principal,
      input,
      prisma,
      (message) => sendEmail(message),
    );
    return { alreadySent: sent.alreadySent, ok: true, to: sent.to };
  } catch (error) {
    const failure = domainActionFailure(error);
    if (failure) return failure;
    throw error;
  }
}

// ---- client receipts and settings ------------------------------------------------

export async function recordClientReceiptAction(raw: unknown) {
  return answer(async (principal) => {
    const input = parse(receiptSchema, raw);
    return prisma.$transaction((tx) =>
      recordClientReceipt(principal, input, tx),
    );
  });
}

export async function updateClientReceiptAction(raw: unknown) {
  return answer(async (principal) => {
    const input = parse(updateReceiptSchema, raw);
    return prisma.$transaction((tx) =>
      updateClientReceipt(principal, input, tx),
    );
  });
}

export async function voidClientReceiptAction(raw: unknown) {
  return answer(async (principal) => {
    const input = parse(voidReceiptSchema, raw);
    return prisma.$transaction((tx) => voidClientReceipt(principal, input, tx));
  });
}

export async function updateFinancialSettingsAction(raw: unknown) {
  return answer(async (principal) => {
    const input = parse(settingsSchema, raw);
    return prisma.$transaction((tx) =>
      updateFinancialSettings(principal, input, tx),
    );
  });
}

// ---- supplier orders ---------------------------------------------------------------

export async function saveSupplierOrderAction(raw: unknown) {
  return answer(async (principal) => {
    const input = parse(saveSupplierOrderSchema, raw);
    return prisma.$transaction((tx) =>
      saveSupplierOrderDraft(principal, input, tx),
    );
  });
}

export async function placeSupplierOrderAction(raw: unknown) {
  return answer(async (principal) => {
    const input = parse(placeSupplierOrderSchema, raw);
    return placeSupplierOrder(principal, input, prisma);
  });
}

export async function cancelSupplierOrderAction(raw: unknown) {
  return answer(async (principal) => {
    const input = parse(cancelSupplierOrderSchema, raw);
    return cancelSupplierOrder(principal, input, prisma);
  });
}

export type SupplierOrderEmailPreviewResult =
  | { readonly ok: true; readonly email: SupplierOrderEmail }
  | DomainActionFailure;

/** The order email exactly as it would go, for the dialog to show first. */
export async function previewSupplierOrderEmailAction(
  raw: unknown,
): Promise<SupplierOrderEmailPreviewResult> {
  try {
    const principal = await caller();
    const input = parse(supplierOrderRefSchema, raw);
    const email = await prepareSupplierOrderEmail(principal, input, prisma);
    return { email, ok: true };
  } catch (error) {
    const failure = domainActionFailure(error);
    if (failure) return failure;
    throw error;
  }
}

export type SupplierOrderSendResult =
  | {
      readonly ok: true;
      readonly to: string;
      /** This attempt had already gone out; nothing was sent again. */
      readonly alreadySent: boolean;
      readonly overview: ProjectFinanceOverview;
    }
  | DomainActionFailure;

/**
 * Email the order and place it. The dialog keeps `attemptKey` until a send
 * succeeds, so a retry after no answer is the same email, not a second order.
 */
export async function sendSupplierOrderAction(
  raw: unknown,
): Promise<SupplierOrderSendResult> {
  try {
    const principal = await caller();
    const input = parse(sendSupplierOrderSchema, raw);
    const sent = await sendSupplierOrder(principal, input, prisma, (message) =>
      sendEmail(message),
    );
    expireProject(input.projectId);
    return {
      alreadySent: sent.replayed,
      ok: true,
      overview: await getProjectFinanceOverview(
        principal,
        { projectId: input.projectId },
        prisma,
      ),
      to: sent.to,
    };
  } catch (error) {
    const failure = domainActionFailure(error);
    if (failure) return failure;
    throw error;
  }
}
