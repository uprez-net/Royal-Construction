import {
  CommitmentBillStatus,
  CommitmentKind,
  CommitmentSource,
  FinancialPeriod,
  InvoiceStatus,
  MaterialStatus,
  MilestoneStatus,
  PlannedPaymentStatus,
  ProjectStage,
  SupplierOrderStatus,
  TradieInvoiceInboxStatus,
  TradieScheduleStatus,
  VariationKind,
  VariationStatus,
  type AllowanceType,
  type CommitmentChangeCategory,
  type CommitmentChangeStatus,
  type SupplyMode,
  type TaxBasis,
} from "@prisma/client";

import { matchPaymentStagesToProjectStages } from "@/lib/projects/payment-stages";
import { PROJECT_STAGE_LABELS } from "@/types/project";

import type { DomainDb } from "../db";
import { authorizeProjectFinancials } from "../access/projects";
import { readHbcfClaimDocuments } from "../insurance/hbcf-claims";
import { CLIENT_PAYMENT_TERMS_DAYS } from "../invoices/stage-creation";
import type { DomainPrincipal } from "../principal";
import {
  bookingPrice,
  isCommittedBooking,
  isCountedInvoice,
  toCents,
  type Cents,
} from "../tradies/billing-rules";
import { bookingTrade, tradieTrades } from "../tradies/request-rules";
import { BAS_ROW_KEY, basEvents, type BasSettings } from "./bas";
import { addDays, dayKey, type DayKey } from "./calendar";
import { expectedCreditDays } from "./cash-in-schedule";
import { loadCompanyFinanceForOverview } from "./company-finance";
import {
  billEvents,
  buildCashGrid,
  cashToday,
  clientEvents,
  commitmentEvents,
  expectedRule,
  lowestPoint,
  type CashEvent,
  type CashGrid,
  type CashPosition,
  type CashRow,
  type LowestPoint,
  type StageClaimInput,
  type VariationReceiptInput,
} from "./cash-model";
import {
  commitmentFigures,
  type CommitmentBillInput,
  type CommitmentBookingInput,
  type CommitmentFigures,
  type CommitmentInput,
} from "./commitment-rules";
import {
  forecastStages,
  STAGE_ORDER,
  type StageForecast,
} from "./forecast-dates";
import { HBCF_COMMITMENT_KEY, tradeCommitmentKey } from "./keys";
import {
  OVERHEAD_ROW_KEY,
  overheadEvents,
  overheadMonths,
  type OverheadMonth,
} from "./overheads";
import { supplierOrderLines, type SupplierOrderLine } from "./supplier-orders";
import { resolveStagePrices, stageCommercials } from "./stage-prices";

// The Financials section's one read. Everything the four views, the summary
// band and the integrity checks show comes from the event set built here, in
// one pass, on one as-of day -- which is what lets each summary figure be
// traced to rows in a view (SUM-06, CALC-01, CALC-02).
//
// Read fresh, never cached: bills arrive from the Xero webhook and the mail
// workflow, bookings change from the Tradies tab and Eve, and a stale cash
// figure is the kind of wrong number nobody notices until it matters.

const DEFAULT_TIME_ZONE = "Australia/Sydney";
/** The cash row for recorded tradie bills not yet matched to a package. */
const UNALLOCATED_ROW_KEY = "unallocated-bills";
const cents = (value: { toString(): string } | null | undefined) =>
  value === null || value === undefined ? null : toCents(value);

export type FinanceCommitment = Omit<CommitmentInput, "bookings"> & {
  readonly label: string;
  readonly bookings: readonly (CommitmentBookingInput & {
    readonly label: string;
  })[];
  readonly figures: CommitmentFigures;
  /** Activities it touches, for search and the register's activity column. */
  readonly activities: readonly string[];
  readonly materialIds: readonly string[];
  /** The supplier in the directory it is with, when it is. */
  readonly supplierId: string | null;
  /** The supplier order it came from, when it did. */
  readonly order: {
    readonly id: string;
    readonly reference: string;
    readonly status: SupplierOrderStatus;
  } | null;
  /** The activity a tradie entered by hand is for. */
  readonly milestoneId: string | null;
  /**
   * Ex GST: what the offer's cost schedule expected it to cost. TYPED when
   * entered against the commitment; COST_SCHEDULE when read from the budgets
   * the cost schedule gave the activities it is on, each shared evenly
   * between the commitments on it. Null when it is on no activity.
   */
  readonly estimate: {
    readonly cents: Cents;
    readonly source: "TYPED" | "COST_SCHEDULE";
    /** Activities whose budget is shared with other commitments. */
    readonly sharedActivities: number;
  } | null;
  /** The day the last payment on it was made, if any has been. */
  readonly lastPaidDay: DayKey | null;
};

export type FinanceStage = {
  readonly stage: ProjectStage;
  readonly label: string;
  readonly percentage: number | null;
  readonly fromContract: boolean;
  readonly exCents: Cents | null;
  readonly taxCents: Cents | null;
  readonly forecast: StageForecast;
  /** When the stage's money is expected, on the office's credit schedule. */
  readonly expected: {
    readonly day: DayKey;
    /** "2 months after Slab". */
    readonly rule: string;
  };
  readonly claim: StageClaimInput["claim"];
  readonly receipts: readonly (StageClaimInput["receipts"][number] & {
    readonly superseded: boolean;
    /** Its day is still to come: expected, not yet in the bank. */
    readonly upcoming: boolean;
  })[];
  /** Credited to date, inc GST: what has reached the bank. */
  readonly receivedCents: Cents;
  /** Inc GST: credits entered by hand with a day still to come. */
  readonly upcomingCents: Cents;
};

export type InboxConfidence = {
  readonly level: "HIGH" | "MEDIUM" | "LOW";
  readonly reasons: readonly string[];
};

export type InboxFields = {
  readonly invoiceNumber: string | null;
  readonly issuedDate: DayKey | null;
  readonly dueDate: DayKey | null;
  readonly subTotalCents: Cents | null;
  readonly totalTaxCents: Cents | null;
  readonly totalCents: Cents | null;
};

export type InboxLine = {
  readonly description: string;
  readonly amountCents: Cents | null;
  readonly taxCents: Cents | null;
};

export type FinanceInboxItem = {
  readonly id: string;
  readonly status: "PENDING" | "HELD";
  readonly version: number;
  /** Who sent it: a tradie, or a supplier in the directory. */
  readonly sender: "TRADIE" | "SUPPLIER";
  readonly tradieId: string | null;
  readonly supplierId: string | null;
  readonly fromName: string;
  /** The supplier order it quotes, or the supplier's only open one. */
  readonly order: { readonly id: string; readonly reference: string } | null;
  readonly fromAddress: string;
  readonly subject: string;
  readonly mailbox: string;
  readonly receivedAt: string;
  readonly documentUrl: string;
  readonly documentName: string;
  readonly fields: InboxFields;
  /** As first read, once a field has been corrected. */
  readonly original: InboxFields | null;
  readonly correctedAt: string | null;
  readonly lines: readonly InboxLine[];
  readonly confidence: InboxConfidence;
  readonly suggestion: {
    readonly commitmentKey: string;
    readonly scheduleId: string | null;
    readonly basis: string;
    readonly level: "HIGH" | "MEDIUM" | "LOW";
  } | null;
  /**
   * What it could be attached to here: the tradie's packages, or for a
   * supplier, its orders first and then any other supplier order or cost.
   */
  readonly candidateKeys: readonly string[];
  readonly duplicates: readonly {
    readonly blocking: boolean;
    readonly label: string;
  }[];
  readonly reason: string | null;
};

export type FinanceUnallocatedBill = {
  readonly id: string;
  readonly tradieId: string;
  readonly tradieName: string;
  readonly invoiceNumber: string | null;
  readonly source: "MANUAL" | "XERO";
  readonly issuedDay: DayKey;
  readonly dueDay: DayKey | null;
  readonly subTotalCents: Cents;
  readonly totalCents: Cents;
  readonly candidateKeys: readonly string[];
};

export type FinanceMaterial = {
  readonly id: string;
  readonly version: number;
  readonly name: string;
  readonly category: string;
  readonly quantity: number;
  readonly totalCents: Cents;
  readonly status: MaterialStatus;
  readonly milestoneId: string | null;
  readonly milestoneName: string | null;
  readonly commitmentKey: string | null;
  readonly commitmentLabel: string | null;
  readonly commitmentKind: CommitmentKind | null;
  readonly supplyMode: SupplyMode | null;
  /** Its cost is inside a trade package's price: no cash line of its own. */
  readonly insideTradePrice: boolean;
  readonly expectedDeliveryDay: DayKey | null;
  readonly orderedAt: string | null;
  readonly deliveredAt: string | null;
  readonly installedAt: string | null;
  readonly terms: string | null;
  /** The commitment's next unpaid bill, and its last payment. */
  readonly invoiceDueDay: DayKey | null;
  readonly paidDay: DayKey | null;
  readonly allowance: {
    readonly type: AllowanceType;
    readonly cents: Cents;
    readonly taxBasis: TaxBasis;
    /** The actual in the allowance's own tax basis, or null if not knowable. */
    readonly actualCents: Cents | null;
    readonly varianceCents: Cents | null;
  } | null;
  /** A supplier order for it may duplicate a supply-and-install trade price. */
  readonly duplicateRisk: boolean;
  readonly ownershipConfirmedAt: string | null;
  readonly variationId: string | null;
  readonly nextAction: string;
};

export type IntegrityCheck = {
  readonly code: string;
  readonly ok: boolean;
  readonly tone: "danger" | "warning" | "info" | "success";
  readonly label: string;
  readonly detail: string;
  readonly cents: Cents | null;
  readonly count: number;
  readonly targets: readonly {
    readonly view: "commitments" | "bills" | "cash" | "materials";
    readonly key: string | null;
    readonly label: string;
  }[];
};

export type FinanceSupplierOrder = {
  readonly id: string;
  readonly version: number;
  readonly reference: string;
  readonly status: SupplierOrderStatus;
  readonly supplierId: string;
  readonly supplierName: string;
  readonly supplierEmail: string | null;
  readonly description: string;
  readonly lines: readonly SupplierOrderLine[];
  readonly subTotalCents: Cents;
  readonly taxCents: Cents | null;
  readonly deliveryDay: DayKey | null;
  readonly deliveryAddress: string | null;
  readonly expectedPaymentDay: DayKey | null;
  readonly supplierReference: string | null;
  readonly notes: string | null;
  readonly commitmentKey: string | null;
  readonly sentTo: string | null;
  readonly placedAt: string | null;
  readonly cancelReason: string | null;
};

export type FinanceAuditEntry = {
  readonly id: string;
  readonly at: string;
  readonly actor: string;
  readonly channel: string;
  readonly recordType: string;
  readonly recordId: string;
  readonly action: string;
  readonly reason: string | null;
  readonly before: unknown;
  readonly after: unknown;
};

export type ProjectFinanceOverview = {
  readonly projectId: string;
  readonly projectName: string;
  readonly currencyCode: string;
  readonly timeZone: string;
  readonly asOf: DayKey;
  readonly generatedAt: string;
  readonly settings: {
    readonly openingBalanceCents: Cents | null;
    readonly openingDay: DayKey | null;
    readonly openingSource: string | null;
    readonly horizonWeeks: number;
    readonly period: FinancialPeriod;
    readonly version: number;
  };
  readonly contract: {
    readonly stages: readonly FinanceStage[];
    readonly variations: readonly VariationReceiptInput[];
    readonly gstIncluded: boolean;
    /** False when the contract's claim schedule could not be read. */
    readonly readable: boolean;
    /** The day the customer was onboarded: the credit schedule starts here. */
    readonly onboardedDay: DayKey;
  };
  readonly kpis: {
    readonly contract: {
      readonly exCents: Cents;
      readonly incCents: Cents | null;
      readonly stagesExCents: Cents;
      readonly variationsExCents: Cents;
      readonly variationCount: number;
      /**
       * What the client still owes on approved chargeable variations, inc GST
       * where each states its tax, less what has been paid.
       */
      readonly variationsOutstanding: {
        readonly cents: Cents;
        /** Some of it states no tax and is counted ex GST. */
        readonly taxUnknown: boolean;
      };
      readonly stagesFromContract: number;
    };
    readonly committed: {
      readonly agreedCents: Cents;
      readonly count: number;
      readonly pendingChangesCents: Cents;
      readonly amountMissingCount: number;
    };
    readonly profit: {
      readonly revenueExCents: Cents;
      readonly costExCents: Cents;
      readonly profitCents: Cents;
      readonly percent: number | null;
      /** Over the project's whole build; null with no overhead pool. */
      readonly overheadCents: Cents | null;
      readonly afterOverheadsCents: Cents | null;
      readonly afterOverheadsPercent: number | null;
    };
    readonly cashToday: CashPosition;
    readonly lowest: {
      readonly ex: LowestPoint | null;
      readonly inc: LowestPoint | null;
    };
  };
  readonly cash: {
    readonly grid: CashGrid;
    readonly events: readonly CashEvent[];
    /**
     * The same forecast with company overheads shared in, for the overheads
     * switch. Null until Finance has entered the overhead pool.
     */
    readonly withOverheads: {
      readonly grid: CashGrid;
      /** The overhead events only; the rest are `events`. */
      readonly events: readonly CashEvent[];
      readonly lowest: {
        readonly ex: LowestPoint | null;
        readonly inc: LowestPoint | null;
      };
    } | null;
  };
  readonly commitments: readonly FinanceCommitment[];
  readonly bills: {
    readonly inbox: readonly FinanceInboxItem[];
    readonly unallocated: readonly FinanceUnallocatedBill[];
    readonly pendingCount: number;
    readonly pendingCents: Cents;
    readonly unknownAmountCount: number;
  };
  readonly materials: readonly FinanceMaterial[];
  readonly supplierOrders: readonly FinanceSupplierOrder[];
  /** The live suppliers, for the order and commitment pickers. */
  readonly suppliers: readonly {
    readonly id: string;
    readonly name: string;
    readonly email: string | null;
    readonly terms: string | null;
  }[];
  /** The site's address: where an order delivers to unless it says. */
  readonly siteAddress: string | null;
  readonly company: {
    /** Null until Finance turns BAS timing on under Admin. */
    readonly bas: BasSettings | null;
    readonly overheads: {
      /** False until Finance enters a monthly figure under Admin. */
      readonly configured: boolean;
      readonly months: readonly OverheadMonth[];
      readonly totalCents: Cents;
    };
  };
  readonly materialSummary: {
    readonly deliveredCents: Cents;
    readonly orderedCents: Cents;
    readonly selectedCents: Cents;
    readonly netVarianceCents: Cents;
  };
  readonly integrity: readonly IntegrityCheck[];
  readonly audit: readonly FinanceAuditEntry[];
  readonly milestones: readonly {
    readonly id: string;
    readonly name: string;
    readonly stage: ProjectStage;
    /** Ex GST: the budget the offer's cost schedule gave it, its own part. */
    readonly budgetCents: Cents;
    /** The trades the build sequence says it needs; empty for any. */
    readonly trades: readonly string[];
  }[];
  /** The live tradies, for the Add tradie picker. */
  readonly tradies: readonly {
    readonly id: string;
    readonly name: string;
    readonly trades: readonly string[];
  }[];
  /** The live trade categories, for the Add tradie picker. */
  readonly tradeTypes: readonly string[];
};

/** Read off an emailed bill: how complete and self-consistent it is. */
export function inboxConfidence(fields: InboxFields): InboxConfidence {
  const reasons: string[] = [];
  let score = 0;
  if (!fields.invoiceNumber) reasons.push("No invoice number read");
  else score += 1;
  if (fields.subTotalCents === null) reasons.push("No amount ex GST read");
  else score += 1;
  if (!fields.issuedDate) reasons.push("No invoice date read");
  else score += 1;
  if (!fields.dueDate) reasons.push("No due date read");
  if (
    fields.subTotalCents !== null
    && fields.totalTaxCents !== null
    && fields.totalCents !== null
  ) {
    if (
      Math.abs(fields.subTotalCents + fields.totalTaxCents - fields.totalCents)
      > 2
    ) {
      reasons.push("Amount plus GST does not equal the total");
    } else {
      score += 1;
    }
  } else {
    reasons.push("GST or total not read");
  }
  const blocking =
    !fields.invoiceNumber
    || fields.subTotalCents === null
    || reasons.includes("Amount plus GST does not equal the total");
  return {
    level: blocking ? "LOW" : score === 4 && fields.dueDate ? "HIGH" : "MEDIUM",
    reasons,
  };
}

function inboxFieldsOf(value: unknown): InboxFields | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const text = (key: string) =>
    typeof record[key] === "string" && record[key]
      ? (record[key] as string)
      : null;
  const money = (key: string) =>
    typeof record[key] === "number" && Number.isFinite(record[key])
      ? (record[key] as number)
      : null;
  return {
    dueDate: text("dueDate"),
    invoiceNumber: text("invoiceNumber"),
    issuedDate: text("issuedDate"),
    subTotalCents: money("subTotalCents"),
    totalCents: money("totalCents"),
    totalTaxCents: money("totalTaxCents"),
  };
}

function inboxLinesOf(value: unknown): InboxLine[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter(
      (line): line is Record<string, unknown> =>
        Boolean(line) && typeof line === "object",
    )
    .map((line) => ({
      amountCents:
        typeof line.amount === "number" && Number.isFinite(line.amount)
          ? toCents(line.amount)
          : null,
      description: typeof line.description === "string" ? line.description : "",
      taxCents:
        typeof line.tax === "number" && Number.isFinite(line.tax)
          ? toCents(line.tax)
          : null,
    }))
    .filter((line) => line.description || line.amountCents !== null);
}

function allocationsOf(
  value: unknown,
): { milestoneId: string; cents: Cents }[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter(
      (entry): entry is { milestoneId: string; cents: number } =>
        Boolean(entry)
        && typeof entry === "object"
        && typeof (entry as { milestoneId?: unknown }).milestoneId === "string"
        && typeof (entry as { cents?: unknown }).cents === "number",
    )
    .map((entry) => ({ cents: entry.cents, milestoneId: entry.milestoneId }));
}

export async function getProjectFinanceOverview(
  principal: DomainPrincipal,
  input: {
    readonly projectId: string;
    readonly now?: Date;
    /** Read with this period instead of the project's own (the export). */
    readonly period?: FinancialPeriod;
  },
  db: DomainDb,
): Promise<ProjectFinanceOverview> {
  const authorized = await authorizeProjectFinancials(
    principal,
    input.projectId,
    db,
  );
  const projectId = authorized.id;
  const now = input.now ?? new Date();

  const [
    project,
    settings,
    milestones,
    schedules,
    tradieInvoices,
    inbox,
    claims,
    variations,
    stored,
    receipts,
    materials,
    auditRows,
    orders,
    supplierRows,
    tradieRows,
    tradeTypeRows,
  ] = await Promise.all([
    db.project.findUniqueOrThrow({
      select: {
        createdAt: true,
        id: true,
        location: true,
        name: true,
        requirements: true,
        startDate: true,
        totalBudget: true,
      },
      where: { id: projectId },
    }),
    db.projectFinancialSettings.findUnique({ where: { projectId } }),
    db.milestone.findMany({
      select: {
        actualDate: true,
        budget: true,
        estimatedDays: true,
        id: true,
        name: true,
        order: true,
        parentId: true,
        projectStage: true,
        requiredTradeTypes: { select: { label: true } },
        startDate: true,
        status: true,
        targetDate: true,
      },
      where: { projectId },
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
      where: { projectId },
    }),
    db.tradieInvoice.findMany({
      select: {
        amountPaid: true,
        createdAt: true,
        documentName: true,
        documentUrl: true,
        dueDate: true,
        id: true,
        invoiceNumber: true,
        issuedDate: true,
        paidAt: true,
        paymentReference: true,
        scheduleId: true,
        source: true,
        status: true,
        subTotal: true,
        total: true,
        totalTax: true,
        tradie: { select: { id: true, name: true } },
        withheldAmount: true,
        withheldReason: true,
        withheldTax: true,
      },
      where: { projectId },
    }),
    db.tradieInvoiceInbox.findMany({
      orderBy: { receivedAt: "asc" },
      select: {
        correctedAt: true,
        documentName: true,
        documentUrl: true,
        dueDate: true,
        extracted: true,
        fromAddress: true,
        id: true,
        invoiceNumber: true,
        issuedDate: true,
        lineItems: true,
        mailbox: true,
        reason: true,
        receivedAt: true,
        scheduleId: true,
        status: true,
        subTotal: true,
        subject: true,
        supplier: { select: { id: true, name: true } },
        supplierOrder: { select: { id: true, reference: true } },
        total: true,
        totalTax: true,
        tradie: { select: { id: true, name: true } },
        version: true,
      },
      where: {
        projectId,
        status: {
          in: [TradieInvoiceInboxStatus.PENDING, TradieInvoiceInboxStatus.HELD],
        },
      },
    }),
    db.invoice.findMany({
      select: {
        amountPaid: true,
        dueDate: true,
        fullyPaidOnDate: true,
        id: true,
        invoiceNumber: true,
        issuedDate: true,
        projectStage: true,
        status: true,
        subTotal: true,
        total: true,
        totalTax: true,
      },
      where: {
        projectId,
        status: { notIn: [InvoiceStatus.VOIDED, InvoiceStatus.DELETED] },
      },
    }),
    db.variation.findMany({
      select: {
        approvedDate: true,
        cost: true,
        description: true,
        id: true,
        invoiceAmountPaid: true,
        invoiceStatus: true,
        invoiceTax: true,
        invoiceTotal: true,
        kind: true,
        number: true,
        requestedDate: true,
        status: true,
        xeroInvoiceId: true,
      },
      where: { projectId },
    }),
    db.projectCommitment.findMany({
      include: {
        bills: true,
        changes: { orderBy: { createdAt: "asc" } },
        plannedPayments: {
          where: { status: PlannedPaymentStatus.PLANNED },
        },
        supplierOrder: {
          select: { id: true, reference: true, status: true },
        },
        tradie: { select: { name: true } },
      },
      where: { projectId },
    }),
    db.clientReceipt.findMany({
      orderBy: { receivedDate: "asc" },
      where: { projectId, voidedAt: null },
    }),
    db.material.findMany({
      orderBy: { createdAt: "asc" },
      where: { projectId },
    }),
    db.financialAuditEvent.findMany({
      orderBy: { createdAt: "desc" },
      take: 80,
      where: { projectId },
    }),
    db.supplierOrder.findMany({
      include: { supplier: { select: { email: true, name: true } } },
      orderBy: { createdAt: "desc" },
      where: { projectId },
    }),
    db.supplier.findMany({
      orderBy: { name: "asc" },
      select: { email: true, id: true, name: true, terms: true },
      where: { archivedAt: null },
    }),
    db.tradie.findMany({
      orderBy: { name: "asc" },
      select: { id: true, name: true, trade: true, trades: true },
      where: { archivedAt: null },
    }),
    db.tradeType.findMany({
      orderBy: { label: "asc" },
      select: { label: true },
      where: { archivedAt: null },
    }),
  ]);

  const timeZone = settings?.timeZone ?? DEFAULT_TIME_ZONE;
  const day = (value: Date | null | undefined) => dayKey(value, timeZone);
  const asOf = day(now)!;
  const projectStart = day(project.startDate)!;
  const milestoneById = new Map(milestones.map((m) => [m.id, m]));

  // ---- the six claim stages ------------------------------------------------
  const stageForecasts = forecastStages(
    milestones.map((m) => ({
      actualDay: day(m.actualDate),
      estimatedDays: m.estimatedDays,
      id: m.id,
      order: m.order,
      projectStage: m.projectStage,
      startDay: day(m.startDate),
      status: m.status,
      targetDay: day(m.targetDate)!,
    })),
    projectStart,
    asOf,
  );
  const commercials = stageCommercials(project.requirements);
  const paymentStages = commercials.ok
    ? commercials.value?.paymentStages
    : undefined;
  const gstIncluded = Boolean(
    commercials.ok ? commercials.value?.gstIncluded : commercials.gstIncluded,
  );
  const prices = resolveStagePrices({
    gstIncluded,
    paymentStages,
    totalBudget: Number(project.totalBudget),
  });
  const contractStages = matchPaymentStagesToProjectStages(paymentStages);
  const claimByStage = new Map(claims.map((c) => [c.projectStage, c]));
  // The customer is onboarded when the won offer becomes this project.
  const onboardedDay = day(project.createdAt)!;
  const expectedCredits = expectedCreditDays(onboardedDay);

  const stageInputs: StageClaimInput[] = STAGE_ORDER.map((stage) => {
    const price = prices[stage];
    const claim = claimByStage.get(stage);
    const stageReceipts = receipts.filter((r) => r.projectStage === stage);
    return {
      claim: claim
        ? {
            dueDay: day(claim.dueDate)!,
            id: claim.id,
            invoiceNumber: claim.invoiceNumber,
            issuedDay: day(claim.issuedDate)!,
            paidCents: toCents(claim.amountPaid),
            paidDay: day(claim.fullyPaidOnDate),
            status: claim.status,
            subTotalCents: toCents(claim.subTotal),
            taxCents: toCents(claim.totalTax),
            totalCents: toCents(claim.total),
          }
        : null,
      contractExCents: price?.exGstCents ?? null,
      // The contract states its schedule inc GST or ex GST. Only an inc GST
      // schedule says what tax its amounts carry; an ex GST one does not, and
      // no rate is assumed for it.
      contractTaxCents: price
        ? price.gstIncluded
          ? price.claimCents - price.exGstCents
          : null
        : null,
      expected: expectedCredits[stage],
      forecast: stageForecasts[stage],
      fromContract: Boolean(contractStages[stage]),
      label: `${PROJECT_STAGE_LABELS[stage]} claim`,
      percentage: price?.percentage ?? null,
      receipts: stageReceipts.map((r) => ({
        amountCents: toCents(r.amount),
        day: day(r.receivedDate)!,
        id: r.id,
        reference: r.reference,
      })),
      stage,
    };
  });

  const variationInputs: VariationReceiptInput[] = variations
    .filter(
      (v) =>
        v.status === VariationStatus.APPROVED
        && v.kind === VariationKind.CHARGEABLE
        && toCents(v.cost) > 0,
    )
    .map((v) => {
      const exCents = toCents(v.cost);
      const total = cents(v.invoiceTotal);
      const tax = cents(v.invoiceTax);
      const approvedDay = day(v.approvedDate ?? v.requestedDate)!;
      // Raised on Xero, and not since voided or deleted there. A PAID one
      // was raised.
      const claimed =
        Boolean(v.xeroInvoiceId)
        && v.invoiceStatus !== InvoiceStatus.VOIDED
        && v.invoiceStatus !== InvoiceStatus.DELETED;
      return {
        approvedDay,
        // Issued on Xero with the client terms every claim carries.
        dueDay: claimed
          ? addDays(approvedDay, CLIENT_PAYMENT_TERMS_DAYS)
          : null,
        exCents: total !== null && tax !== null ? total - tax : exCents,
        id: v.id,
        invoiced: claimed,
        label:
          `Variation ${v.number ? `V-${String(v.number).padStart(3, "0")}` : ""}`.trim(),
        paidCents: cents(v.invoiceAmountPaid) ?? 0,
        paidDay: null,
        taxCents: tax,
      };
    });

  // ---- commitments --------------------------------------------------------
  const storedByKey = new Map(
    stored.filter((row) => row.sourceKey).map((row) => [row.sourceKey!, row]),
  );
  const countedInvoices = tradieInvoices.filter((i) =>
    isCountedInvoice(i.status),
  );
  const invoicesBySchedule = new Map<string, typeof countedInvoices>();
  for (const invoice of countedInvoices) {
    if (!invoice.scheduleId) continue;
    const list = invoicesBySchedule.get(invoice.scheduleId) ?? [];
    list.push(invoice);
    invoicesBySchedule.set(invoice.scheduleId, list);
  }

  const tradieBill = (
    invoice: (typeof countedInvoices)[number],
  ): CommitmentBillInput => ({
    bookingId: invoice.scheduleId,
    documentName: invoice.documentName,
    documentUrl: invoice.documentUrl,
    dueDay: day(invoice.dueDate),
    id: invoice.id,
    invoiceNumber: invoice.invoiceNumber,
    issuedDay: day(invoice.issuedDate)!,
    paidCents: toCents(invoice.amountPaid),
    paidDay: day(invoice.paidAt),
    paymentReference: invoice.paymentReference,
    recordedAt: invoice.createdAt.toISOString(),
    source: invoice.source,
    type: "TRADIE_INVOICE",
    ...approvedPart(invoice),
  });

  type TradeGroup = {
    key: string;
    tradieId: string;
    tradieName: string;
    trade: string;
    bookings: (CommitmentBookingInput & { label: string })[];
    bills: CommitmentBillInput[];
  };
  const trades = new Map<string, TradeGroup>();
  for (const schedule of schedules) {
    const scheduleInvoices = invoicesBySchedule.get(schedule.id) ?? [];
    const committed = isCommittedBooking(schedule.status);
    if (!committed && scheduleInvoices.length === 0) continue;
    const trade = bookingTrade(schedule);
    const key = tradeCommitmentKey(schedule.tradie.id, trade);
    const group = trades.get(key) ?? {
      bills: [],
      bookings: [],
      key,
      trade,
      tradieId: schedule.tradie.id,
      tradieName: schedule.tradie.name,
    };
    const price = bookingPrice({
      durationDays: schedule.durationDays,
      quoteGst: schedule.quote?.gstTreatment ?? null,
      quotedPrice: schedule.quotedPrice,
      requiresQuote: schedule.requiresQuote,
      status: schedule.status,
      tradie: {
        lastQuotedPrice: schedule.tradie.lastQuotedPrice?.toString() ?? null,
        lastQuotedPriceUnit: schedule.tradie.lastQuotedPriceUnit,
      },
    });
    const milestone = schedule.milestoneId
      ? milestoneById.get(schedule.milestoneId)
      : undefined;
    const startDay = day(schedule.scheduledDate)!;
    const bills = scheduleInvoices.map(tradieBill);
    group.bookings.push({
      agreedCents: committed ? price.exGstCents : 0,
      completed:
        schedule.status === TradieScheduleStatus.COMPLETED
        || milestone?.status === MilestoneStatus.DONE,
      endDay: addDays(startDay, Math.max(1, schedule.durationDays)),
      gstCents: committed ? price.gstCents : 0,
      gstStated: price.gstStated,
      id: schedule.id,
      invoicedCents: bills.reduce((t, b) => t + b.subTotalCents, 0),
      label: milestone ? milestone.name : "General task",
      milestoneId: schedule.milestoneId,
      milestoneName: milestone?.name ?? null,
      priceBasis: committed ? price.basis : "QUOTE",
      startDay,
      status: schedule.status,
    });
    group.bills.push(...bills);
    trades.set(key, group);
  }

  const materialsByCommitment = new Map<string, typeof materials>();
  for (const material of materials) {
    if (!material.commitmentId) continue;
    const list = materialsByCommitment.get(material.commitmentId) ?? [];
    list.push(material);
    materialsByCommitment.set(material.commitmentId, list);
  }
  const deliveredValue = (rowId: string | null): Cents | null => {
    const linked = rowId ? materialsByCommitment.get(rowId) : undefined;
    if (!linked?.length) return null;
    return linked
      .filter(
        (m) =>
          m.status === MaterialStatus.DELIVERED
          || m.status === MaterialStatus.INSTALLED,
      )
      .reduce((t, m) => t + toCents(m.totalCost), 0);
  };

  type StoredRow = (typeof stored)[number];
  const storedParts = (row: StoredRow | undefined) => ({
    allocations: allocationsOf(row?.allocations),
    baseReason: row?.baseReason ?? null,
    changes: (row?.changes ?? []).map((change) => ({
      amountCents: toCents(change.amount),
      category: change.category as CommitmentChangeCategory,
      createdAt: change.createdAt.toISOString(),
      decidedAt: change.decidedAt?.toISOString() ?? null,
      evidenceName: change.evidenceName,
      evidenceUrl: change.evidenceUrl,
      id: change.id,
      reason: change.reason,
      status: change.status as CommitmentChangeStatus,
      taxCents: toCents(change.tax),
      variationId: change.variationId,
      version: change.version,
    })),
    earnedOverrideCents: cents(row?.earnedOverride),
    earnedOverrideReason: row?.earnedOverrideReason ?? null,
    plans: (row?.plannedPayments ?? []).map((plan) => ({
      amountCents: toCents(plan.amount),
      createdAt: plan.createdAt.toISOString(),
      description: plan.description,
      expectedDay: day(plan.expectedDate)!,
      id: plan.id,
      version: plan.version,
    })),
    rowId: row?.id ?? null,
    sourceFileId: row?.sourceFileId ?? null,
    terms: row?.terms ?? null,
    version: row?.version ?? null,
  });

  const commitmentInputs: (CommitmentInput & {
    label: string;
    bookings: (CommitmentBookingInput & { label: string })[];
    supplierId: string | null;
    order: FinanceCommitment["order"];
    milestoneId: string | null;
    typedEstimateCents: Cents | null;
  })[] = [];

  for (const group of trades.values()) {
    const row = storedByKey.get(group.key);
    const baseCents = group.bookings.reduce((t, b) => t + b.agreedCents, 0);
    commitmentInputs.push({
      ...storedParts(row),
      baseCents,
      baseKnown: true,
      baseTaxCents: group.bookings.reduce((t, b) => t + b.gstCents, 0),
      bills: group.bills,
      bookings: group.bookings,
      cancelled: Boolean(row?.cancelledAt),
      deliveredMaterialCents: null,
      description: row?.description ?? `${group.trade} package`,
      key: group.key,
      kind: CommitmentKind.TRADE,
      label: `${group.tradieName} · ${group.trade}`,
      source: CommitmentSource.BOOKINGS,
      sourceBaseCents: baseCents,
      supplierEmail: null,
      supplierId: null,
      supplierName: null,
      order: null,
      milestoneId: null,
      supplyMode: row?.supplyMode ?? null,
      trade: group.trade,
      tradieId: group.tradieId,
      tradieName: group.tradieName,
      typedEstimateCents: cents(row?.estimatedAmount),
    });
  }

  const legal =
    project.requirements && typeof project.requirements === "object"
      ? ((project.requirements as { legalAdministration?: unknown })
          .legalAdministration as Parameters<typeof readHbcfClaimDocuments>[0])
      : undefined;
  const hbcfDocuments = readHbcfClaimDocuments(legal);
  const hbcfRow = storedByKey.get(HBCF_COMMITMENT_KEY);
  if (hbcfDocuments.length > 0 || hbcfRow) {
    // The claim papers print the contract value insured, not the premium, so
    // the cost itself is the office's to enter against them.
    const base = cents(hbcfRow?.baseAmount);
    commitmentInputs.push({
      ...storedParts(hbcfRow),
      baseCents: base ?? 0,
      baseKnown: base !== null,
      baseTaxCents: cents(hbcfRow?.baseTax),
      bills: (hbcfRow?.bills ?? [])
        .filter((b) => b.status === CommitmentBillStatus.APPROVED)
        .map((b) => commitmentBill(b, day)),
      bookings: [],
      cancelled: Boolean(hbcfRow?.cancelledAt),
      deliveredMaterialCents: null,
      description: hbcfRow?.description ?? "HBCF insurance premium",
      key: HBCF_COMMITMENT_KEY,
      kind: CommitmentKind.PROJECT_COST,
      label: "HBCF insurance",
      source: CommitmentSource.HBCF,
      sourceBaseCents: null,
      sourceFileId: hbcfRow?.sourceFileId ?? hbcfDocuments[0]?.fileId ?? null,
      supplierEmail: hbcfRow?.supplierEmail ?? null,
      supplierId: hbcfRow?.supplierId ?? null,
      supplierName: hbcfRow?.supplierName ?? "icare HBCF",
      order: null,
      milestoneId: hbcfRow?.milestoneId ?? null,
      supplyMode: hbcfRow?.supplyMode ?? "PROJECT_COST",
      trade: null,
      tradieId: null,
      tradieName: null,
      typedEstimateCents: cents(hbcfRow?.estimatedAmount),
    });
  }

  for (const row of stored) {
    if (row.sourceKey) {
      // A stored trade row whose bookings have all gone still shows while it
      // carries something: a change, a plan, a correction.
      if (
        row.kind !== CommitmentKind.TRADE
        || trades.has(row.sourceKey)
        || (row.changes.length === 0 && row.plannedPayments.length === 0)
      ) {
        continue;
      }
    }
    const base = cents(row.baseAmount);
    commitmentInputs.push({
      ...storedParts(row),
      baseCents: base ?? 0,
      baseKnown: row.kind === CommitmentKind.TRADE || base !== null,
      baseTaxCents: cents(row.baseTax),
      bills: row.bills
        .filter((b) => b.status === CommitmentBillStatus.APPROVED)
        .map((b) => commitmentBill(b, day)),
      bookings: [],
      cancelled: Boolean(row.cancelledAt),
      deliveredMaterialCents: deliveredValue(row.id),
      description: row.description,
      key: row.sourceKey ?? row.id,
      kind: row.kind,
      label:
        // A tradie entered by hand reads as a booked package does.
        row.kind === CommitmentKind.TRADE && row.tradie
          ? `${row.tradie.name} · ${row.trade ?? row.description}`
          : (row.supplierOrder ? `${row.supplierOrder.reference} · ` : "")
            + (row.supplierName && row.supplierName !== row.description
              ? `${row.description} · ${row.supplierName}`
              : row.description),
      source: row.source,
      sourceBaseCents: null,
      supplierEmail: row.supplierEmail,
      supplierId: row.supplierId,
      supplierName: row.supplierName,
      order: row.supplierOrder,
      milestoneId: row.milestoneId,
      supplyMode: row.supplyMode,
      trade: row.trade,
      tradieId: row.tradieId,
      tradieName: row.tradie?.name ?? null,
      typedEstimateCents: cents(row.estimatedAmount),
    });
  }

  const live = commitmentInputs.filter((c) => !c.cancelled);

  // ---- estimates, from the offer's cost schedule ----------------------------
  // Each activity's budget is what the cost schedule gave it when the project
  // was created from the offer (createMilestonesFromTemplate). A parent's
  // budget is its children's added up, so only its own part is counted here,
  // and an activity shared by several commitments is split evenly between
  // them -- the same even split the cost schedule's own lines get -- so the
  // estimates never add up to more than the budgets.
  const childBudget = new Map<string, Cents>();
  for (const m of milestones) {
    if (!m.parentId) continue;
    childBudget.set(
      m.parentId,
      (childBudget.get(m.parentId) ?? 0) + toCents(m.budget),
    );
  }
  const ownBudget = (id: string): Cents => {
    const m = milestoneById.get(id);
    if (!m) return 0;
    return Math.max(0, toCents(m.budget) - (childBudget.get(id) ?? 0));
  };
  const activityIdsOf = (input: (typeof live)[number]) =>
    new Set(
      [
        ...input.bookings.map((b) => b.milestoneId),
        input.milestoneId,
        ...input.allocations.map((a) => a.milestoneId),
      ].filter((id): id is string => Boolean(id && milestoneById.has(id))),
    );
  const sharers = new Map<string, number>();
  for (const input of live) {
    for (const id of activityIdsOf(input)) {
      sharers.set(id, (sharers.get(id) ?? 0) + 1);
    }
  }
  const estimateOf = (
    input: (typeof live)[number],
  ): FinanceCommitment["estimate"] => {
    if (input.typedEstimateCents !== null) {
      return {
        cents: input.typedEstimateCents,
        sharedActivities: 0,
        source: "TYPED",
      };
    }
    const ids = [...activityIdsOf(input)];
    const total = ids.reduce(
      (t, id) => t + Math.round(ownBudget(id) / (sharers.get(id) ?? 1)),
      0,
    );
    if (ids.length === 0 || total <= 0) return null;
    return {
      cents: total,
      sharedActivities: ids.filter((id) => (sharers.get(id) ?? 0) > 1).length,
      source: "COST_SCHEDULE",
    };
  };

  const commitments: FinanceCommitment[] = live
    .map(({ typedEstimateCents: _typed, ...input }) => {
      const figures = commitmentFigures(input);
      const handActivity = input.milestoneId
        ? milestoneById.get(input.milestoneId)?.name
        : undefined;
      const activities = [
        ...new Set(
          [...input.bookings.map((b) => b.milestoneName), handActivity].filter(
            (name): name is string => Boolean(name),
          ),
        ),
      ];
      const lastPaidDay =
        input.bills
          .filter((b) => b.paidCents > 0 && b.paidDay)
          .map((b) => b.paidDay!)
          .sort()
          .at(-1) ?? null;
      return {
        ...input,
        activities,
        estimate: estimateOf({ ...input, typedEstimateCents: _typed }),
        figures,
        lastPaidDay,
        materialIds: input.rowId
          ? (materialsByCommitment.get(input.rowId) ?? []).map((m) => m.id)
          : [],
      };
    })
    .sort((a, b) => a.label.localeCompare(b.label));
  const commitmentByKey = new Map(commitments.map((c) => [c.key, c]));
  const commitmentByRowId = new Map(
    commitments.filter((c) => c.rowId).map((c) => [c.rowId!, c]),
  );

  // ---- cash events --------------------------------------------------------
  const client = clientEvents(stageInputs, variationInputs, asOf);
  const rows: CashRow[] = [...client.rows];
  const events: CashEvent[] = [...client.events];
  for (const commitment of commitments) {
    rows.push({
      commitmentKey: commitment.key,
      group:
        commitment.kind === CommitmentKind.TRADE
          ? "TRADE"
          : commitment.kind === CommitmentKind.SUPPLIER
            ? "MATERIALS"
            : "PROJECT",
      key: `commitment:${commitment.key}`,
      label: commitment.label,
      stage: null,
    });
    events.push(
      ...commitmentEvents(
        commitment,
        commitment.figures,
        commitment.label,
        asOf,
      ),
    );
  }
  // A recorded tradie bill no booking holds yet still moves money: it sits
  // in a row of its own until it is matched, then only under its package.
  const unallocatedEvents = billEvents(
    countedInvoices.filter((invoice) => !invoice.scheduleId).map(tradieBill),
    {
      asOf,
      commitmentKey: null,
      group: "TRADE",
      rowKey: UNALLOCATED_ROW_KEY,
    },
  );
  if (unallocatedEvents.length > 0) {
    rows.push({
      commitmentKey: null,
      group: "TRADE",
      key: UNALLOCATED_ROW_KEY,
      label: "Tradie bills not matched to a package",
      stage: null,
    });
    events.push(...unallocatedEvents);
  }

  // ---- company allocations: BAS and overheads ------------------------------
  const company = await loadCompanyFinanceForOverview(db, day);
  if (company.bas) {
    const bas = basEvents(events, company.bas);
    if (bas.length > 0) {
      rows.push({
        commitmentKey: null,
        group: "TAX",
        key: BAS_ROW_KEY,
        label: "GST to the ATO (BAS)",
        stage: null,
      });
      events.push(...bas);
    }
  }
  const overheadByMonth = overheadMonths({
    projectId,
    projects: company.projects,
    rates: company.rates,
  });
  const overheadTotalCents = overheadByMonth.reduce(
    (t, m) => t + m.allocatedCents,
    0,
  );

  const opening =
    settings?.openingBalance !== null
    && settings?.openingBalance !== undefined
    && settings.openingBalanceDate
      ? {
          cents: toCents(settings.openingBalance),
          day: day(settings.openingBalanceDate)!,
          source: settings.openingBalanceSource,
        }
      : null;
  const period = input.period ?? settings?.period ?? FinancialPeriod.WEEKLY;
  const gridOf = (
    gridRows: readonly CashRow[],
    gridEvents: readonly CashEvent[],
  ) =>
    buildCashGrid({
      asOf,
      events: gridEvents,
      firstDay: projectStart,
      horizonWeeks: settings?.horizonWeeks ?? 26,
      opening,
      period,
      rows: gridRows,
    });
  const grid = gridOf(rows, events);
  let withOverheads: ProjectFinanceOverview["cash"]["withOverheads"] = null;
  if (company.rates.length > 0) {
    const overheads = overheadEvents(overheadByMonth);
    const allEvents = [...events, ...overheads];
    const overheadGrid = gridOf(
      [
        ...rows,
        {
          commitmentKey: null,
          group: "OVERHEAD",
          key: OVERHEAD_ROW_KEY,
          label: "Company overheads (allocated)",
          stage: null,
        },
      ],
      allEvents,
    );
    withOverheads = {
      events: overheads,
      grid: overheadGrid,
      lowest: {
        ex: lowestPoint(overheadGrid, allEvents, "EX_GST"),
        inc: lowestPoint(overheadGrid, allEvents, "INC_GST"),
      },
    };
  }

  // ---- bills inbox --------------------------------------------------------
  const candidatesFor = (tradieId: string) =>
    commitments
      .filter((c) => c.kind === CommitmentKind.TRADE && c.tradieId === tradieId)
      .map((c) => c.key);
  // A supplier's bill: its own orders and commitments first, then any other
  // non-trade commitment not tied to another supplier (one typed by hand).
  const supplierCandidates = (supplierId: string) => [
    ...commitments
      .filter(
        (c) => c.kind !== CommitmentKind.TRADE && c.supplierId === supplierId,
      )
      .map((c) => c.key),
    ...commitments
      .filter((c) => c.kind !== CommitmentKind.TRADE && c.supplierId === null)
      .map((c) => c.key),
  ];
  const recordedNumbers = new Map<string, string>();
  for (const invoice of countedInvoices) {
    if (invoice.invoiceNumber) {
      recordedNumbers.set(
        `${invoice.tradie.id}:${invoice.invoiceNumber.trim().toLowerCase()}`,
        invoice.invoiceNumber,
      );
    }
  }

  const inboxItems: FinanceInboxItem[] = inbox.map((entry) => {
    const fields: InboxFields = {
      dueDate: day(entry.dueDate),
      invoiceNumber: entry.invoiceNumber,
      issuedDate: day(entry.issuedDate),
      subTotalCents: cents(entry.subTotal),
      totalCents: cents(entry.total),
      totalTaxCents: cents(entry.totalTax),
    };
    const base = {
      confidence: inboxConfidence(fields),
      correctedAt: entry.correctedAt?.toISOString() ?? null,
      documentName: entry.documentName,
      documentUrl: entry.documentUrl,
      fields,
      fromAddress: entry.fromAddress,
      id: entry.id,
      lines: inboxLinesOf(entry.lineItems),
      mailbox: entry.mailbox,
      original: inboxFieldsOf(entry.extracted),
      reason: entry.reason,
      receivedAt: entry.receivedAt.toISOString(),
      status:
        entry.status === TradieInvoiceInboxStatus.HELD
          ? ("HELD" as const)
          : ("PENDING" as const),
      subject: entry.subject,
      version: entry.version,
    };
    return entry.supplier
      ? {
          ...base,
          ...supplierInboxParts(entry.supplier, entry.supplierOrder, fields),
        }
      : {
          ...base,
          ...tradieInboxParts(
            entry.tradie!,
            entry.scheduleId,
            entry.invoiceNumber,
            entry.id,
            fields,
          ),
        };
  });

  function tradieInboxParts(
    tradie: { id: string; name: string },
    scheduleId: string | null,
    invoiceNumber: string | null,
    entryId: string,
    fields: InboxFields,
  ) {
    const candidateKeys = candidatesFor(tradie.id);
    let suggestion: FinanceInboxItem["suggestion"] = null;
    const placed = scheduleId
      ? commitments.find((c) => c.bookings.some((b) => b.id === scheduleId))
      : undefined;
    if (placed) {
      suggestion = {
        basis:
          "Matched to the booking when the email arrived (its reference, or the tradie's only booking).",
        commitmentKey: placed.key,
        level: "HIGH",
        scheduleId,
      };
    } else if (candidateKeys.length === 1) {
      const only = commitmentByKey.get(candidateKeys[0])!;
      suggestion = {
        basis: `The tradie's only package on this project (${only.trade}).`,
        commitmentKey: only.key,
        level: "MEDIUM",
        scheduleId: only.bookings.length === 1 ? only.bookings[0].id : null,
      };
    } else if (candidateKeys.length > 1 && fields.subTotalCents !== null) {
      const amount = fields.subTotalCents;
      const fit = candidateKeys
        .map((key) => commitmentByKey.get(key)!)
        .filter((c) => c.figures.leftToBillCents >= amount)
        .sort(
          (a, b) => a.figures.leftToBillCents - b.figures.leftToBillCents,
        )[0];
      if (fit) {
        suggestion = {
          basis: `The amount fits what is left to bill on ${fit.trade}; the tradie has ${candidateKeys.length} packages here.`,
          commitmentKey: fit.key,
          level: "LOW",
          scheduleId: null,
        };
      }
    }
    const duplicates: FinanceInboxItem["duplicates"][number][] = [];
    if (invoiceNumber) {
      const recorded = recordedNumbers.get(
        `${tradie.id}:${invoiceNumber.trim().toLowerCase()}`,
      );
      if (recorded) {
        duplicates.push({
          blocking: true,
          label: `${tradie.name}'s invoice ${recorded} is already recorded.`,
        });
      }
      const twin = inbox.find(
        (other) =>
          other.id !== entryId
          && other.tradie?.id === tradie.id
          && other.invoiceNumber?.trim().toLowerCase()
            === invoiceNumber.trim().toLowerCase(),
      );
      if (twin) {
        duplicates.push({
          blocking: false,
          label: `Another emailed copy of ${invoiceNumber} is waiting here too.`,
        });
      }
    }
    if (fields.subTotalCents !== null && fields.issuedDate) {
      const sameAmount = countedInvoices.find(
        (invoice) =>
          invoice.tradie.id === tradie.id
          && toCents(invoice.subTotal) === fields.subTotalCents
          && day(invoice.issuedDate) === fields.issuedDate
          && invoice.invoiceNumber?.trim().toLowerCase()
            !== invoiceNumber?.trim().toLowerCase(),
      );
      if (sameAmount) {
        duplicates.push({
          blocking: false,
          label: `Same amount and date as ${sameAmount.invoiceNumber ?? "a recorded invoice"} from this tradie.`,
        });
      }
    }
    return {
      candidateKeys,
      duplicates,
      fromName: tradie.name,
      order: null,
      sender: "TRADIE" as const,
      suggestion,
      supplierId: null,
      tradieId: tradie.id,
    };
  }

  function supplierInboxParts(
    supplier: { id: string; name: string },
    order: { id: string; reference: string } | null,
    fields: InboxFields,
  ) {
    const candidateKeys = supplierCandidates(supplier.id);
    const own = commitments.filter(
      (c) => c.kind !== CommitmentKind.TRADE && c.supplierId === supplier.id,
    );
    let suggestion: FinanceInboxItem["suggestion"] = null;
    const ordered = order
      ? commitments.find((c) => c.order?.id === order.id)
      : undefined;
    if (ordered) {
      suggestion = {
        basis: `It quotes order ${order!.reference}, or it is the supplier's only open order.`,
        commitmentKey: ordered.key,
        level: "HIGH",
        scheduleId: null,
      };
    } else if (own.length === 1) {
      suggestion = {
        basis: "The supplier's only order or cost on this project.",
        commitmentKey: own[0].key,
        level: "MEDIUM",
        scheduleId: null,
      };
    } else if (own.length > 1 && fields.subTotalCents !== null) {
      const amount = fields.subTotalCents;
      const fit = own
        .filter((c) => c.figures.leftToBillCents >= amount)
        .sort(
          (a, b) => a.figures.leftToBillCents - b.figures.leftToBillCents,
        )[0];
      if (fit) {
        suggestion = {
          basis: `The amount fits what is left to bill on ${fit.label}; the supplier has ${own.length} orders here.`,
          commitmentKey: fit.key,
          level: "LOW",
          scheduleId: null,
        };
      }
    }
    const duplicates: FinanceInboxItem["duplicates"][number][] = [];
    const bills = own.flatMap((c) => c.bills);
    const number = fields.invoiceNumber?.trim().toLowerCase();
    if (number) {
      const recorded = bills.find(
        (b) => b.invoiceNumber?.trim().toLowerCase() === number,
      );
      if (recorded) {
        duplicates.push({
          blocking: true,
          label: `${supplier.name}'s invoice ${recorded.invoiceNumber} is already recorded.`,
        });
      }
    }
    if (fields.subTotalCents !== null && fields.issuedDate) {
      const same = bills.find(
        (b) =>
          b.invoicedSubTotalCents === fields.subTotalCents
          && b.issuedDay === fields.issuedDate
          && b.invoiceNumber?.trim().toLowerCase() !== number,
      );
      if (same) {
        duplicates.push({
          blocking: false,
          label: `Same amount and date as ${same.invoiceNumber ?? "a recorded bill"} from this supplier.`,
        });
      }
    }
    return {
      candidateKeys,
      duplicates,
      fromName: supplier.name,
      order: order ? { id: order.id, reference: order.reference } : null,
      sender: "SUPPLIER" as const,
      suggestion,
      supplierId: supplier.id,
      tradieId: null,
    };
  }

  const unallocated: FinanceUnallocatedBill[] = countedInvoices
    .filter((invoice) => !invoice.scheduleId)
    .map((invoice) => ({
      candidateKeys: candidatesFor(invoice.tradie.id),
      dueDay: day(invoice.dueDate),
      id: invoice.id,
      invoiceNumber: invoice.invoiceNumber,
      issuedDay: day(invoice.issuedDate)!,
      source: invoice.source,
      subTotalCents: toCents(invoice.subTotal),
      totalCents: toCents(invoice.total),
      tradieId: invoice.tradie.id,
      tradieName: invoice.tradie.name,
    }));

  // ---- materials ----------------------------------------------------------
  const tradeSupplyByMilestone = new Map<string, SupplyMode | null>();
  for (const commitment of commitments) {
    if (commitment.kind !== CommitmentKind.TRADE) continue;
    for (const booking of commitment.bookings) {
      if (
        booking.milestoneId
        && commitment.supplyMode === "SUPPLY_AND_INSTALL"
      ) {
        tradeSupplyByMilestone.set(booking.milestoneId, commitment.supplyMode);
      }
    }
  }
  const financeMaterials: FinanceMaterial[] = materials.map((material) => {
    const commitment = material.commitmentId
      ? commitmentByRowId.get(material.commitmentId)
      : undefined;
    const totalCents = toCents(material.totalCost);
    const insideTradePrice = commitment?.kind === CommitmentKind.TRADE;
    const allowanceCents = cents(material.allowanceAmount);
    let allowance: FinanceMaterial["allowance"] = null;
    if (material.allowanceType && allowanceCents !== null) {
      const basis = material.allowanceTaxBasis ?? "EX_GST";
      // The item's cost is recorded ex GST and states no tax of its own. An
      // inc GST allowance is not compared at another item's (or the order's
      // blended) rate: the difference is left unknown.
      const actualCents: Cents | null = basis === "INC_GST" ? null : totalCents;
      allowance = {
        actualCents,
        cents: allowanceCents,
        taxBasis: basis,
        type: material.allowanceType,
        varianceCents:
          actualCents === null ? null : actualCents - allowanceCents,
      };
    }
    const unpaidBill = commitment?.bills
      .filter((b) => b.totalCents > b.paidCents)
      .map((b) => b.dueDay ?? b.issuedDay)
      .sort()[0];
    const paidDay = commitment?.bills
      .map((b) => b.paidDay)
      .filter((d): d is DayKey => Boolean(d))
      .sort()
      .at(-1);
    const duplicateRisk =
      commitment?.kind === CommitmentKind.SUPPLIER
      && Boolean(material.milestoneId)
      && tradeSupplyByMilestone.has(material.milestoneId!)
      && !material.ownershipConfirmedAt;
    const nextAction = duplicateRisk
      ? "Confirm it is not in the trade price"
      : allowance?.varianceCents
        ? "Follow up the allowance difference"
        : material.status === MaterialStatus.PENDING
          ? material.commitmentId
            ? "Mark ordered"
            : "Link who supplies it"
          : material.status === MaterialStatus.ORDERED
            ? "Mark delivered"
            : material.status === MaterialStatus.DELIVERED
              ? "Mark installed"
              : "Done";
    const milestone = material.milestoneId
      ? milestoneById.get(material.milestoneId)
      : undefined;
    return {
      allowance,
      category: material.category,
      commitmentKey: commitment?.key ?? null,
      commitmentKind: commitment?.kind ?? null,
      commitmentLabel: commitment?.label ?? null,
      deliveredAt: material.deliveredAt?.toISOString() ?? null,
      duplicateRisk,
      expectedDeliveryDay: day(material.expectedDeliveryDate),
      id: material.id,
      insideTradePrice,
      installedAt: material.installedAt?.toISOString() ?? null,
      invoiceDueDay: unpaidBill ?? null,
      milestoneId: material.milestoneId,
      milestoneName: milestone?.name ?? null,
      name: material.name,
      nextAction,
      orderedAt: material.orderedAt?.toISOString() ?? null,
      ownershipConfirmedAt:
        material.ownershipConfirmedAt?.toISOString() ?? null,
      paidDay: paidDay ?? null,
      quantity: material.quantity,
      status: material.status,
      supplyMode: insideTradePrice
        ? (commitment?.supplyMode ?? "SUPPLY_AND_INSTALL")
        : (commitment?.supplyMode ?? null),
      terms: commitment?.terms ?? null,
      totalCents,
      variationId: material.variationId,
      version: material.version,
    };
  });
  const costed = financeMaterials.filter((m) => !m.insideTradePrice);
  const bucket = (statuses: MaterialStatus[]) =>
    costed
      .filter((m) => statuses.includes(m.status))
      .reduce((t, m) => t + m.totalCents, 0);
  const materialSummary = {
    deliveredCents: bucket([
      MaterialStatus.DELIVERED,
      MaterialStatus.INSTALLED,
    ]),
    netVarianceCents: financeMaterials.reduce(
      (t, m) => t + (m.allowance?.varianceCents ?? 0),
      0,
    ),
    orderedCents: bucket([MaterialStatus.ORDERED]),
    selectedCents: bucket([MaterialStatus.PENDING]),
  };

  // ---- summary ------------------------------------------------------------
  const stagesExCents = stageInputs.reduce(
    (t, s) => t + (s.claim?.subTotalCents ?? s.contractExCents ?? 0),
    0,
  );
  const stagesTaxKnown = stageInputs.every(
    (s) =>
      s.claim !== null || s.contractTaxCents !== null || !s.contractExCents,
  );
  const stagesTaxCents = stageInputs.reduce(
    (t, s) => t + (s.claim?.taxCents ?? s.contractTaxCents ?? 0),
    0,
  );
  const variationsExCents = variationInputs.reduce((t, v) => t + v.exCents, 0);
  const variationsTaxKnown = variationInputs.every((v) => v.taxCents !== null);
  const contractExCents = stagesExCents + variationsExCents;
  const contractIncCents =
    stagesTaxKnown && variationsTaxKnown
      ? contractExCents
        + stagesTaxCents
        + variationInputs.reduce((t, v) => t + (v.taxCents ?? 0), 0)
      : null;
  const agreedCents = commitments.reduce(
    (t, c) => t + c.figures.agreedCents,
    0,
  );
  const costExCents = commitments.reduce(
    (t, c) => t + c.figures.forecastCostCents,
    0,
  );

  const pendingCents = inboxItems.reduce(
    (t, item) => t + (item.fields.subTotalCents ?? 0),
    0,
  );
  const unknownAmountCount = inboxItems.filter(
    (item) => item.fields.subTotalCents === null,
  ).length;

  // ---- integrity ----------------------------------------------------------
  const undated = commitments.filter((c) => c.figures.undatedCents > 0);
  const overBilled = commitments.filter(
    (c) => c.figures.billedCents > c.figures.agreedCents,
  );
  const missingAmount = commitments.filter((c) => !c.baseKnown);
  const overdue = events.filter((e) => e.status === "OVERDUE");
  const defaultStages = stageInputs.filter(
    (s) => !s.fromContract && s.contractExCents !== null,
  );
  const duplicateMaterials = financeMaterials.filter((m) => m.duplicateRisk);
  const withheldCommitments = commitments.filter((c) =>
    c.bills.some((b) => b.withheldCents > 0),
  );
  const withheldCents = withheldCommitments.reduce(
    (t, c) => t + c.bills.reduce((u, b) => u + b.withheldCents, 0),
    0,
  );
  const unallocatedCents = unallocated.reduce((t, b) => t + b.subTotalCents, 0);
  const dollars = (value: Cents) =>
    `$${Math.round(Math.abs(value) / 100).toLocaleString("en-AU")}`;
  const commitmentTargets = (list: readonly FinanceCommitment[]) =>
    list.map((c) => ({
      key: c.key,
      label: c.label,
      view: "commitments" as const,
    }));

  const integrity: IntegrityCheck[] = [
    {
      cents: undated.reduce((t, c) => t + c.figures.undatedCents, 0),
      code: "UNDATED",
      count: undated.length,
      detail:
        "Every committed dollar needs a date: agreed = billed + planned payments.",
      label: undated.length
        ? `${undated.length} commitment${undated.length === 1 ? "" : "s"} with money not dated`
        : "Every committed dollar is dated",
      ok: undated.length === 0,
      targets: commitmentTargets(undated),
      tone: undated.length ? "danger" : "success",
    },
    {
      cents: overBilled.reduce(
        (t, c) => t + c.figures.billedCents - c.figures.agreedCents,
        0,
      ),
      code: "OVER_BILLED",
      count: overBilled.length,
      detail:
        "Bills above the agreed amount need a change, or a word with the tradie.",
      label: overBilled.length
        ? `${overBilled.length} commitment${overBilled.length === 1 ? "" : "s"} billed over agreed`
        : "Nothing billed over agreed",
      ok: overBilled.length === 0,
      targets: commitmentTargets(overBilled),
      tone: overBilled.length ? "danger" : "success",
    },
    {
      cents: pendingCents,
      code: "INBOX",
      count: inboxItems.length,
      detail:
        "Bills in the inbox count nowhere until they are approved."
        + (unknownAmountCount
          ? ` ${unknownAmountCount} has no amount read.`
          : ""),
      label: inboxItems.length
        ? `${inboxItems.length} bill${inboxItems.length === 1 ? "" : "s"} not approved · ${dollars(pendingCents)}`
        : "No bills waiting for approval",
      ok: inboxItems.length === 0,
      targets: inboxItems.length
        ? [{ key: null, label: "Open Bills inbox", view: "bills" as const }]
        : [],
      tone: inboxItems.length ? "warning" : "success",
    },
    {
      cents: unallocatedCents,
      code: "UNALLOCATED",
      count: unallocated.length,
      detail:
        "Bills known to be this project's but not matched to a package. Their cash shows in a row of its own until they are matched.",
      label: unallocated.length
        ? `${unallocated.length} bill${unallocated.length === 1 ? "" : "s"} unmatched · ${dollars(unallocatedCents)}`
        : "Every recorded bill is matched",
      ok: unallocated.length === 0,
      targets: unallocated.length
        ? [{ key: null, label: "Match in Bills inbox", view: "bills" as const }]
        : [],
      tone: unallocated.length ? "warning" : "success",
    },
    ...(missingAmount.length
      ? [
          {
            cents: null,
            code: "AMOUNT_MISSING",
            count: missingAmount.length,
            detail: "A cost with no amount is left out of every figure.",
            label: `${missingAmount.length} cost${missingAmount.length === 1 ? "" : "s"} with no amount entered`,
            ok: false,
            targets: commitmentTargets(missingAmount),
            tone: "danger" as const,
          },
        ]
      : []),
    ...(overdue.length
      ? [
          {
            cents: overdue.reduce((t, e) => t + e.exCents, 0),
            code: "OVERDUE",
            count: overdue.length,
            detail:
              "Claims and bills past their due date, shown as expected now.",
            label: `${overdue.length} overdue amount${overdue.length === 1 ? "" : "s"}`,
            ok: false,
            targets: [
              { key: null, label: "See in Cash flow", view: "cash" as const },
            ],
            tone: "warning" as const,
          },
        ]
      : []),
    ...(defaultStages.length
      ? [
          {
            cents: null,
            code: "DEFAULT_SCHEDULE",
            count: defaultStages.length,
            detail:
              "The contract did not give these stages an amount or percentage, so the standard schedule is used. Check the contract.",
            label: `${defaultStages.length} claim stage${defaultStages.length === 1 ? "" : "s"} not from the contract`,
            ok: false,
            targets: [
              { key: null, label: "See claims", view: "cash" as const },
            ],
            tone: "warning" as const,
          },
        ]
      : []),
    ...(withheldCommitments.length
      ? [
          {
            cents: withheldCents,
            code: "WITHHELD",
            count: withheldCommitments.length,
            detail:
              "Part of a bill not approved: not billed, not due and not in the forecast. It stays here until it is released, or the sender's bill is corrected.",
            label: `${dollars(withheldCents)} of bills withheld on ${withheldCommitments.length} commitment${withheldCommitments.length === 1 ? "" : "s"}`,
            ok: false,
            targets: commitmentTargets(withheldCommitments),
            tone: "warning" as const,
          },
        ]
      : []),
    ...(duplicateMaterials.length
      ? [
          {
            cents: null,
            code: "MATERIAL_DOUBLE_COUNT",
            count: duplicateMaterials.length,
            detail:
              "A supplier order on an activity whose trade package is supply and install may be paid twice.",
            label: `${duplicateMaterials.length} material${duplicateMaterials.length === 1 ? "" : "s"} may be counted twice`,
            ok: false,
            targets: [
              {
                key: null,
                label: "Open Materials",
                view: "materials" as const,
              },
            ],
            tone: "danger" as const,
          },
        ]
      : []),
  ];

  // ---- audit --------------------------------------------------------------
  const actorIds = [
    ...new Set(
      auditRows
        .map((row) => row.actorId)
        .filter((id): id is string => Boolean(id)),
    ),
  ];
  const actors = actorIds.length
    ? await db.user.findMany({
        select: { id: true, name: true },
        where: { id: { in: actorIds } },
      })
    : [];
  const actorName = new Map(actors.map((a) => [a.id, a.name]));

  const receivedByStage = (stage: ProjectStage) =>
    client.events
      .filter((e) => e.source.stage === stage && e.actual)
      .reduce((t, e) => t + e.exCents + (e.taxCents ?? 0), 0);
  const upcomingByStage = (stage: ProjectStage) =>
    client.events
      .filter(
        (e) =>
          e.source.stage === stage && e.source.type === "RECEIPT" && !e.actual,
      )
      .reduce((t, e) => t + e.exCents + (e.taxCents ?? 0), 0);

  return {
    asOf,
    audit: auditRows.map((row) => ({
      action: row.action,
      actor: row.actorId
        ? (actorName.get(row.actorId) ?? "A former user")
        : row.channel === "XERO"
          ? "Xero"
          : "System",
      after: row.after,
      at: row.createdAt.toISOString(),
      before: row.before,
      channel: row.channel,
      id: row.id,
      reason: row.reason,
      recordId: row.recordId,
      recordType: row.recordType,
    })),
    bills: {
      inbox: inboxItems,
      pendingCents,
      pendingCount: inboxItems.length,
      unallocated,
      unknownAmountCount,
    },
    cash: { events, grid, withOverheads },
    commitments,
    company: {
      bas: company.bas,
      overheads: {
        configured: company.rates.length > 0,
        months: overheadByMonth,
        totalCents: overheadTotalCents,
      },
    },
    contract: {
      gstIncluded,
      onboardedDay,
      readable: commercials.ok,
      stages: stageInputs.map((s) => ({
        claim: s.claim,
        exCents: s.claim?.subTotalCents ?? s.contractExCents,
        expected: { day: s.expected.day, rule: expectedRule(s.expected) },
        forecast: s.forecast,
        fromContract: s.fromContract,
        label: PROJECT_STAGE_LABELS[s.stage],
        percentage: s.percentage,
        receipts: s.receipts.map((r) => ({
          ...r,
          superseded: Boolean(s.claim && s.claim.paidCents > 0),
          upcoming: r.day > asOf,
        })),
        receivedCents: receivedByStage(s.stage),
        stage: s.stage,
        taxCents: s.claim?.taxCents ?? s.contractTaxCents,
        upcomingCents: upcomingByStage(s.stage),
      })),
      variations: variationInputs,
    },
    currencyCode: settings?.currencyCode ?? "AUD",
    generatedAt: now.toISOString(),
    integrity,
    kpis: {
      cashToday: cashToday(events, asOf, opening),
      committed: {
        agreedCents,
        amountMissingCount: missingAmount.length,
        count: commitments.length,
        pendingChangesCents: commitments.reduce(
          (t, c) => t + c.figures.pendingChangesCents,
          0,
        ),
      },
      contract: {
        exCents: contractExCents,
        incCents: contractIncCents,
        stagesExCents,
        stagesFromContract: stageInputs.filter((s) => s.fromContract).length,
        variationCount: variationInputs.length,
        variationsExCents,
        variationsOutstanding: {
          cents: variationInputs.reduce(
            (t, v) =>
              t + Math.max(0, v.exCents + (v.taxCents ?? 0) - v.paidCents),
            0,
          ),
          taxUnknown: variationInputs.some(
            (v) =>
              v.taxCents === null
              && v.exCents + (v.taxCents ?? 0) > v.paidCents,
          ),
        },
      },
      lowest: {
        ex: lowestPoint(grid, events, "EX_GST"),
        inc: lowestPoint(grid, events, "INC_GST"),
      },
      profit: {
        costExCents,
        percent:
          contractExCents > 0
            ? Math.round(
                ((contractExCents - costExCents) / contractExCents) * 1000,
              ) / 10
            : null,
        profitCents: contractExCents - costExCents,
        revenueExCents: contractExCents,
        overheadCents: company.rates.length > 0 ? overheadTotalCents : null,
        afterOverheadsCents:
          company.rates.length > 0
            ? contractExCents - costExCents - overheadTotalCents
            : null,
        afterOverheadsPercent:
          company.rates.length > 0 && contractExCents > 0
            ? Math.round(
                ((contractExCents - costExCents - overheadTotalCents)
                  / contractExCents)
                  * 1000,
              ) / 10
            : null,
      },
    },
    materialSummary,
    materials: financeMaterials,
    milestones: [...milestones]
      .sort((a, b) => a.order - b.order)
      .map((m) => ({
        budgetCents: ownBudget(m.id),
        id: m.id,
        name: m.name,
        stage: m.projectStage,
        trades: m.requiredTradeTypes.map((t) => t.label),
      })),
    projectId,
    projectName: project.name,
    siteAddress: project.location || null,
    supplierOrders: orders.map((order) => ({
      cancelReason: order.cancelReason,
      commitmentKey: order.commitmentId,
      deliveryAddress: order.deliveryAddress,
      deliveryDay: day(order.deliveryDate),
      description: order.description,
      expectedPaymentDay: day(order.expectedPaymentDate),
      id: order.id,
      lines: supplierOrderLines(order.lines),
      notes: order.notes,
      placedAt: order.placedAt?.toISOString() ?? null,
      reference: order.reference,
      sentTo: order.sentTo,
      status: order.status,
      subTotalCents: toCents(order.subTotal),
      supplierEmail: order.supplier.email,
      supplierId: order.supplierId,
      supplierName: order.supplier.name,
      supplierReference: order.supplierReference,
      taxCents: cents(order.totalTax),
      version: order.version,
    })),
    suppliers: supplierRows,
    tradeTypes: tradeTypeRows.map((t) => t.label),
    tradies: tradieRows.map((t) => ({
      id: t.id,
      name: t.name,
      trades: tradieTrades(t),
    })),
    settings: {
      horizonWeeks: settings?.horizonWeeks ?? 26,
      openingBalanceCents: cents(settings?.openingBalance),
      openingDay: day(settings?.openingBalanceDate),
      openingSource: settings?.openingBalanceSource ?? null,
      period,
      version: settings?.version ?? 0,
    },
    timeZone,
  };
}

function commitmentBill(
  bill: {
    id: string;
    invoiceNumber: string;
    issuedDate: Date;
    dueDate: Date | null;
    subTotal: { toString(): string };
    totalTax: { toString(): string };
    total: { toString(): string };
    amountPaid: { toString(): string };
    paidAt: Date | null;
    paymentReference: string | null;
    documentUrl: string | null;
    documentName: string | null;
    createdAt: Date;
    withheldAmount: { toString(): string };
    withheldTax: { toString(): string };
    withheldReason: string | null;
  },
  day: (value: Date | null | undefined) => DayKey | null,
): CommitmentBillInput {
  return {
    bookingId: null,
    documentName: bill.documentName,
    documentUrl: bill.documentUrl,
    dueDay: day(bill.dueDate),
    id: bill.id,
    invoiceNumber: bill.invoiceNumber,
    issuedDay: day(bill.issuedDate)!,
    paidCents: toCents(bill.amountPaid),
    paidDay: day(bill.paidAt),
    paymentReference: bill.paymentReference,
    recordedAt: bill.createdAt.toISOString(),
    source: "MANUAL",
    type: "COMMITMENT_BILL",
    ...approvedPart(bill),
  };
}

/**
 * A bill's figures as the project counts them: what it charges less what is
 * withheld from it, with the invoiced amount and the withheld part beside.
 */
function approvedPart(bill: {
  subTotal: { toString(): string };
  totalTax: { toString(): string };
  total: { toString(): string };
  withheldAmount: { toString(): string };
  withheldTax: { toString(): string };
  withheldReason: string | null;
}) {
  const withheldCents = toCents(bill.withheldAmount);
  const withheldTaxCents = toCents(bill.withheldTax);
  return {
    invoicedSubTotalCents: toCents(bill.subTotal),
    subTotalCents: toCents(bill.subTotal) - withheldCents,
    taxCents: toCents(bill.totalTax) - withheldTaxCents,
    totalCents: toCents(bill.total) - withheldCents - withheldTaxCents,
    withheldCents,
    withheldReason: bill.withheldReason,
    withheldTaxCents,
  };
}
