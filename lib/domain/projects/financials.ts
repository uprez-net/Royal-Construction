import { z } from "zod";

import { paymentStageSchema } from "@/lib/agent/projectExtraction-validators";

import type { DomainDb } from "../db";
import { authorizeProject } from "../access/projects";
import { requireAdminPrincipal, type DomainPrincipal } from "../principal";
import { bookingPrice, toCents } from "../tradies/billing-rules";
import {
  listPendingEmailedInvoices,
  type EmailedTradieInvoice,
} from "../tradies/invoice-inbox";
import { bookingTrade } from "../tradies/request-rules";

import {
  buildProjectFinancialReport,
  resolveStagePrices,
  type ProjectFinancialReport,
} from "./financial-report";

export type ProjectFinancials = ProjectFinancialReport & {
  readonly projectId: string;
  /**
   * Tradie invoices that arrived by email, read and waiting for the office to
   * confirm. Counted nowhere in the report until they are.
   */
  readonly emailedInvoices: readonly EmailedTradieInvoice[];
};

/**
 * The project's profit and loss, for the Financials tab.
 *
 * Admin only, like the Payments tab: it puts the tender beside what each
 * tradie is paid, which is the margin. Read fresh on every request rather than
 * cached — a booking's price, status and invoices change from the Tradies tab,
 * Eve, the email-reply webhook and the Xero webhook, and a stale margin is the
 * kind of wrong number nobody notices until it matters.
 */
export async function getProjectFinancials(
  principal: DomainPrincipal,
  input: { readonly projectId: string },
  db: DomainDb,
): Promise<ProjectFinancials> {
  requireAdminPrincipal(principal);
  const project = await authorizeProject(principal, input.projectId, db);

  const [contract, milestones, schedules, invoices, variations] =
    await Promise.all([
      db.project.findUniqueOrThrow({
        select: { requirements: true, totalBudget: true },
        where: { id: project.id },
      }),
      db.milestone.findMany({
        select: {
          budget: true,
          id: true,
          name: true,
          order: true,
          parentId: true,
          projectStage: true,
          status: true,
          tradieInvoicedOverride: true,
          tradieQuotedOverride: true,
        },
        where: { projectId: project.id },
      }),
      db.tradieSchedule.findMany({
        select: {
          durationDays: true,
          id: true,
          milestoneId: true,
          quote: { select: { gstTreatment: true } },
          quotedPrice: true,
          requiresQuote: true,
          scheduledDate: true,
          status: true,
          trade: true,
          tradie: {
            select: {
              id: true,
              lastQuotedPrice: true,
              lastQuotedPriceUnit: true,
              name: true,
              trade: true,
            },
          },
        },
        where: { projectId: project.id },
      }),
      db.tradieInvoice.findMany({
        select: {
          amountPaid: true,
          documentName: true,
          documentUrl: true,
          dueDate: true,
          id: true,
          invoiceNumber: true,
          issuedDate: true,
          notes: true,
          reference: true,
          scheduleId: true,
          source: true,
          status: true,
          subTotal: true,
          total: true,
          totalTax: true,
          tradie: { select: { id: true, name: true } },
        },
        where: { projectId: project.id },
      }),
      db.variation.findMany({
        select: { cost: true, kind: true, milestoneId: true, status: true },
        where: { projectId: project.id },
      }),
    ]);

  const commercials = stageCommercials(contract.requirements);

  const report = buildProjectFinancialReport({
    bookings: schedules.map((schedule) => ({
      id: schedule.id,
      milestoneId: schedule.milestoneId,
      price: bookingPrice({
        durationDays: schedule.durationDays,
        quoteGst: schedule.quote?.gstTreatment ?? null,
        quotedPrice: schedule.quotedPrice,
        requiresQuote: schedule.requiresQuote,
        status: schedule.status,
        tradie: {
          lastQuotedPrice: schedule.tradie.lastQuotedPrice?.toString() ?? null,
          lastQuotedPriceUnit: schedule.tradie.lastQuotedPriceUnit,
        },
      }),
      scheduledDate: schedule.scheduledDate.toISOString(),
      status: schedule.status,
      trade: bookingTrade(schedule),
      tradieId: schedule.tradie.id,
      tradieName: schedule.tradie.name,
    })),
    invoices: invoices.map((invoice) => ({
      amountPaidCents: toCents(invoice.amountPaid),
      documentName: invoice.documentName,
      documentUrl: invoice.documentUrl,
      dueDate: invoice.dueDate?.toISOString() ?? null,
      id: invoice.id,
      invoiceNumber: invoice.invoiceNumber,
      issuedDate: invoice.issuedDate.toISOString(),
      notes: invoice.notes,
      reference: invoice.reference,
      scheduleId: invoice.scheduleId,
      source: invoice.source,
      status: invoice.status,
      subTotalCents: toCents(invoice.subTotal),
      totalCents: toCents(invoice.total),
      totalTaxCents: toCents(invoice.totalTax),
      tradieId: invoice.tradie.id,
      tradieName: invoice.tradie.name,
    })),
    milestones: milestones.map((milestone) => ({
      budgetCents: toCents(milestone.budget),
      id: milestone.id,
      invoicedOverrideCents:
        milestone.tradieInvoicedOverride === null
          ? null
          : toCents(milestone.tradieInvoicedOverride),
      name: milestone.name,
      order: milestone.order,
      parentId: milestone.parentId,
      projectStage: milestone.projectStage,
      quotedOverrideCents:
        milestone.tradieQuotedOverride === null
          ? null
          : toCents(milestone.tradieQuotedOverride),
      status: milestone.status,
    })),
    // The stage prices the Milestones tab shows and the stage invoices bill.
    // Unreadable stages are left out, and the report falls back to summing
    // its activities, rather than the whole tab failing to load.
    ...(commercials.ok
      ? {
          stagePrices: resolveStagePrices({
            gstIncluded: commercials.value?.gstIncluded,
            paymentStages: commercials.value?.paymentStages,
            totalBudget: Number(contract.totalBudget),
          }),
        }
      : {}),
    variations: variations.map((variation) => ({
      costCents: toCents(variation.cost),
      kind: variation.kind,
      milestoneId: variation.milestoneId,
      status: variation.status,
    })),
  });

  return {
    ...report,
    emailedInvoices: await listPendingEmailedInvoices(project.id, db),
    projectId: project.id,
  };
}

// `Project.requirements` is JSON. Only the two fields stage prices need are
// read, and checked: a malformed `paymentStages` would otherwise throw while
// the Financials tab loads.
const stageCommercialsSchema = z.object({
  gstIncluded: z.boolean().nullable().optional(),
  paymentStages: z.array(paymentStageSchema).nullable().optional(),
});

export function stageCommercials(
  requirements: unknown,
):
  | { ok: true; value: z.infer<typeof stageCommercialsSchema> | null }
  | { ok: false } {
  const commercials =
    requirements && typeof requirements === "object"
      ? (requirements as { commercialsAndClaims?: unknown })
          .commercialsAndClaims
      : undefined;
  if (commercials === undefined || commercials === null) {
    return { ok: true, value: null };
  }
  const parsed = stageCommercialsSchema.safeParse(commercials);
  return parsed.success ? { ok: true, value: parsed.data } : { ok: false };
}
