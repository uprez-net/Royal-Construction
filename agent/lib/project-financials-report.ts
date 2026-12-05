import type { ProjectFinanceOverview } from "@/lib/domain/project-finance/overview";

// The Financials section's overview as Eve reads it. Every figure is the one
// the screen shows, decided in `getProjectFinanceOverview`; this only turns
// cents into dollars, picks what answers "how is this job tracking?", and
// keeps the payload bounded. Nothing is added up here that the overview did
// not already add up, so the agent and the screen cannot disagree.

const AUD = new Intl.NumberFormat("en-AU", {
  currency: "AUD",
  maximumFractionDigits: 2,
  minimumFractionDigits: 2,
  style: "currency",
});
const dollars = (cents: number) => AUD.format(cents / 100);
const maybeDollars = (cents: number | null) =>
  cents === null ? null : dollars(cents);

/** Upcoming money movements listed, nearest first. */
const UPCOMING_LIMIT = 12;
/** Per-list caps, so one large job cannot flood the model's context. */
const LIST_LIMIT = 40;

function signed(cents: number, percent: number | null): string {
  const word = cents >= 0 ? "profit" : "loss";
  const share = percent === null ? "" : ` (${Math.abs(percent).toFixed(1)}%)`;
  return `${word} ${dollars(Math.abs(cents))}${share}`;
}

function periodStarting(
  overview: ProjectFinanceOverview,
  column: number,
): string | null {
  return overview.cash.grid.columns[column]?.start ?? null;
}

function lowest(
  overview: ProjectFinanceOverview,
  point: ProjectFinanceOverview["kpis"]["lowest"]["ex"],
) {
  if (!point) return null;
  return {
    balance: dollars(point.cents),
    periodStarting: periodStarting(overview, point.column),
    fundingGap:
      point.fundingGapCents > 0 ? dollars(point.fundingGapCents) : null,
  };
}

/**
 * "inc GST", unless some money counted states no tax: that part is counted
 * without any, and calling the whole figure inc GST would overstate it.
 */
function cashBasis(cash: ProjectFinanceOverview["kpis"]["cashToday"]): string {
  return cash.taxUnknown
    ? "inc GST where its source states the tax (some money counted states none and is included ex GST)"
    : "inc GST";
}

/** One paragraph the orchestrator can answer "how is job X tracking?" with. */
export function projectFinancialsSummary(
  overview: ProjectFinanceOverview,
): string {
  const { kpis, bills } = overview;
  const cash = kpis.cashToday;
  const low = kpis.lowest.inc;
  const parts = [
    `${overview.projectName}: contract ${dollars(kpis.contract.exCents)} ex GST`
      + (kpis.contract.variationCount
        ? ` (including ${kpis.contract.variationCount} variation${kpis.contract.variationCount === 1 ? "" : "s"})`
        : "")
      + ",",
    `committed ${dollars(kpis.committed.agreedCents)} across ${kpis.committed.count} cost${kpis.committed.count === 1 ? "" : "s"},`,
    `forecast ${signed(kpis.profit.profitCents, kpis.profit.percent)} ex GST.`,
    cash.kind === "BANK"
      ? `Cash at bank today ${dollars(cash.cents)} ${cashBasis(cash)}.`
      : `Net cash to date ${dollars(cash.cents)} ${cashBasis(cash)} (money in less money out; no opening balance recorded).`,
  ];
  if (low && low.fundingGapCents > 0) {
    const from = periodStarting(overview, low.column);
    parts.push(
      `Lowest point ${dollars(low.cents)}${from ? ` in the period from ${from}` : ""}: a funding gap of ${dollars(low.fundingGapCents)}.`,
    );
  }
  if (bills.pendingCount) {
    parts.push(
      `${bills.pendingCount} bill${bills.pendingCount === 1 ? "" : "s"} waiting for approval (${dollars(bills.pendingCents)} ex GST), counted nowhere until approved.`,
    );
  }
  return parts.join(" ");
}

/** The envelope's `data`: the overview, in dollars, bounded. */
export function projectFinancialsData(overview: ProjectFinanceOverview) {
  const { kpis, contract, bills } = overview;
  const materialsNeedingAttention = overview.materials.filter(
    (m) => m.duplicateRisk || (m.allowance?.varianceCents ?? 0) !== 0,
  );
  const upcoming = overview.cash.events
    .filter((event) => !event.actual && event.day >= overview.asOf)
    .sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0))
    .slice(0, UPCOMING_LIMIT);

  return {
    projectId: overview.projectId,
    asOf: overview.asOf,
    basis:
      "Contract, committed and profit figures are ex GST. Cash figures are inc GST where the source states its tax, and say so when it does not; no flat 10% is assumed. contract is the stage claims (the raised claim's amount once it exists, otherwise the contract's schedule) plus approved variations. committed is what every trade package, supplier order and project cost agrees to, approved changes included. forecastCost is, per cost, the larger of agreed and billed; forecastProfit is contract less forecastCost. Bills still in the inbox count nowhere until approved, and a part of a bill the office withheld counts nowhere until released. Company overheads are an allocation of the company's monthly figure by contract value, reported separately and never in cash today; a BAS line (status ALLOCATED) is GST to or from the ATO on its due date, shown only once Finance has set the BAS rule. A stage's client payment is expected on the office's credit schedule, counted from the day the customer was onboarded (deposit on onboarding, Slab 2 months later, Frame 2 months after Slab, Lock-up 1 month after Frame, Interior fit-out 2 months after Lock-up, Final 1 month after Interior fit-out), then on its claim's due date once the claim is raised. Money credited is recorded by hand per stage with its amount and day; a credit with a day still to come is expected, not received. A cost's estimate is what the offer's cost schedule gave it: typed against it, or read from its activities' budgets.",
    contract: {
      exGst: dollars(kpis.contract.exCents),
      incGst: maybeDollars(kpis.contract.incCents),
      stagesExGst: dollars(kpis.contract.stagesExCents),
      variationsExGst: dollars(kpis.contract.variationsExCents),
      variationCount: kpis.contract.variationCount,
      // Still owed by the client on approved chargeable variations, less
      // what has been paid.
      variationsOutstanding: kpis.contract.variationsOutstanding.taxUnknown
        ? `${dollars(kpis.contract.variationsOutstanding.cents)} (inc GST where stated; some states no tax and is counted ex GST)`
        : `${dollars(kpis.contract.variationsOutstanding.cents)} inc GST`,
      claimScheduleReadable: contract.readable,
      stages: contract.stages.map((stage) => ({
        stage: stage.label,
        amountExGst: maybeDollars(stage.exCents),
        percentage: stage.percentage,
        fromContract: stage.fromContract,
        complete: stage.forecast.complete,
        completedOn: stage.forecast.completedOn,
        forecastCompletion: stage.forecast.complete
          ? null
          : stage.forecast.forecastCompletion,
        expectedCredit: stage.expected.day,
        expectedCreditRule: stage.expected.rule,
        claim: stage.claim
          ? {
              invoiceNumber: stage.claim.invoiceNumber,
              status: stage.claim.status,
              issued: stage.claim.issuedDay,
              due: stage.claim.dueDay,
              totalIncGst: dollars(stage.claim.totalCents),
              paidIncGst: dollars(stage.claim.paidCents),
            }
          : null,
        receivedIncGst: dollars(stage.receivedCents),
        creditsExpectedIncGst:
          stage.upcomingCents > 0 ? dollars(stage.upcomingCents) : null,
        credits: stage.receipts
          .filter((r) => !r.superseded)
          .map((r) => ({
            day: r.day,
            incGst: dollars(r.amountCents),
            expected: r.upcoming,
          })),
      })),
    },
    committed: {
      agreedExGst: dollars(kpis.committed.agreedCents),
      costs: kpis.committed.count,
      pendingChangesExGst:
        kpis.committed.pendingChangesCents !== 0
          ? dollars(kpis.committed.pendingChangesCents)
          : null,
      costsWithNoAmount: kpis.committed.amountMissingCount,
    },
    profit: {
      revenueExGst: dollars(kpis.profit.revenueExCents),
      forecastCostExGst: dollars(kpis.profit.costExCents),
      forecastProfitExGst: dollars(kpis.profit.profitCents),
      forecastPercent: kpis.profit.percent,
      // Null until Finance sets the company's monthly overheads under Admin.
      overheadsAllocatedExGst: maybeDollars(kpis.profit.overheadCents),
      forecastProfitAfterOverheadsExGst: maybeDollars(
        kpis.profit.afterOverheadsCents,
      ),
      forecastPercentAfterOverheads: kpis.profit.afterOverheadsPercent,
    },
    cash: {
      today: {
        basis:
          kpis.cashToday.kind === "BANK"
            ? "bank balance from the recorded opening balance"
            : "net of money actually received and paid; no opening balance recorded",
        incGst: dollars(kpis.cashToday.cents),
        exGst: dollars(kpis.cashToday.exCents),
        taxNotStatedOnSome: kpis.cashToday.taxUnknown,
      },
      lowestPoint: {
        incGst: lowest(overview, kpis.lowest.inc),
        exGst: lowest(overview, kpis.lowest.ex),
      },
      upcoming: upcoming.map((event) => ({
        day: event.day,
        originalDay: event.originalDay,
        direction: event.direction,
        label: event.label,
        status: event.status,
        exGst: dollars(event.exCents),
        incGst:
          event.taxCents === null
            ? null
            : dollars(event.exCents + event.taxCents),
        assumption: event.assumption,
      })),
    },
    costs: overview.commitments.slice(0, LIST_LIMIT).map((c) => ({
      label: c.label,
      kind: c.kind,
      party: c.tradieName ?? c.supplierName,
      trade: c.trade,
      estimatedExGst: c.estimate ? dollars(c.estimate.cents) : null,
      agreedExGst: c.baseKnown ? dollars(c.figures.agreedCents) : null,
      billedExGst: dollars(c.figures.billedCents),
      paidIncGst: dollars(c.figures.paidCents),
      lastPaid: c.lastPaidDay,
      leftToBillExGst: dollars(c.figures.leftToBillCents),
      earnedExGst: dollars(c.figures.earnedCents),
      forecastCostExGst: dollars(c.figures.forecastCostCents),
      undatedExGst:
        c.figures.undatedCents > 0 ? dollars(c.figures.undatedCents) : null,
      nextPayment: c.figures.nextCashOut
        ? {
            day: c.figures.nextCashOut.day,
            exGst: dollars(c.figures.nextCashOut.cents),
          }
        : null,
      flags: c.figures.flags.map((flag) => flag.label),
    })),
    costsNotListed: Math.max(0, overview.commitments.length - LIST_LIMIT),
    bills: {
      awaitingApproval: bills.pendingCount,
      awaitingApprovalExGst: dollars(bills.pendingCents),
      withNoAmountRead: bills.unknownAmountCount,
      inbox: bills.inbox.slice(0, LIST_LIMIT).map((item) => ({
        from: item.fromName,
        sender: item.sender,
        invoiceNumber: item.fields.invoiceNumber,
        status: item.status,
        received: item.receivedAt,
        exGst: maybeDollars(item.fields.subTotalCents),
        due: item.fields.dueDate,
        readConfidence: item.confidence.level,
        possibleDuplicate: item.duplicates.length > 0,
      })),
      unmatchedNotListed: Math.max(0, bills.unallocated.length - LIST_LIMIT),
      unmatched: bills.unallocated.slice(0, LIST_LIMIT).map((bill) => ({
        tradie: bill.tradieName,
        invoiceNumber: bill.invoiceNumber,
        source: bill.source,
        issued: bill.issuedDay,
        exGst: dollars(bill.subTotalCents),
      })),
    },
    materials: {
      selectedExGst: dollars(overview.materialSummary.selectedCents),
      orderedExGst: dollars(overview.materialSummary.orderedCents),
      deliveredExGst: dollars(overview.materialSummary.deliveredCents),
      allowanceVarianceNet: dollars(overview.materialSummary.netVarianceCents),
      needsAttentionNotListed: Math.max(
        0,
        materialsNeedingAttention.length - LIST_LIMIT,
      ),
      needsAttention: materialsNeedingAttention
        .slice(0, LIST_LIMIT)
        .map((m) => ({
          name: m.name,
          status: m.status,
          mayBeCountedTwice: m.duplicateRisk,
          allowanceVariance: maybeDollars(m.allowance?.varianceCents ?? null),
          nextAction: m.nextAction,
        })),
    },
    needsAttention: overview.integrity
      .filter((check) => !check.ok)
      .map((check) => ({
        code: check.code,
        label: check.label,
        detail: check.detail,
      })),
  };
}

/** What the operator must hear even if the model reads nothing else. */
export function projectFinancialsWarnings(
  overview: ProjectFinanceOverview,
): string[] {
  const warnings = overview.integrity
    .filter((check) => !check.ok && check.tone === "danger")
    .map((check) => `${check.label}. ${check.detail}`);
  if (!overview.contract.readable) {
    warnings.push(
      "The contract's claim schedule could not be read, so the standard stage schedule is used for the contract figures.",
    );
  }
  return warnings;
}
