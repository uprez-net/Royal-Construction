import assert from "node:assert/strict";
import {
  CommitmentKind,
  CommitmentSource,
  FinancialPeriod,
  ProjectStage,
} from "@prisma/client";
import { describe, test } from "vitest";

import {
  projectFinancialsData,
  projectFinancialsSummary,
  projectFinancialsWarnings,
} from "@/agent/lib/project-financials-report";
import type {
  FinanceCommitment,
  IntegrityCheck,
  ProjectFinanceOverview,
} from "@/lib/domain/project-finance/overview";
import {
  cashToday,
  clientEvents,
  type CashEvent,
} from "@/lib/domain/project-finance/cash-model";
import type { CommitmentFigures } from "@/lib/domain/project-finance/commitment-rules";

// get_project_financials reads the Financials section's overview and only
// formats it. These pin that it reports the overview's own figures, says
// which are ex and inc GST, and puts what needs attention where the model
// cannot miss it.

const figures = (over: Partial<CommitmentFigures> = {}): CommitmentFigures => ({
  agreedCents: 2_000_000,
  agreedTaxCents: 200_000,
  approvedChangesCents: 0,
  baseCents: 2_000_000,
  billedCents: 500_000,
  billedTaxCents: 50_000,
  earnedCents: 500_000,
  earnedBasis: "BILLED",
  flags: [],
  forecastCostCents: 2_000_000,
  leftToBillCents: 1_500_000,
  nextCashOut: { cents: 750_000, day: "2026-12-11" },
  paidCents: 550_000,
  paidExCents: 500_000,
  pendingChangesCents: 0,
  plan: [],
  plannedRemainingCents: 1_500_000,
  undatedCents: 0,
  ...over,
});

const commitment = (
  over: Partial<FinanceCommitment> = {},
): FinanceCommitment => ({
  activities: ["Frame"],
  estimate: null,
  lastPaidDay: null,
  milestoneId: null,
  order: null,
  supplierId: null,
  allocations: [],
  baseCents: 2_000_000,
  baseKnown: true,
  baseReason: null,
  baseTaxCents: 200_000,
  bills: [],
  bookings: [],
  cancelled: false,
  changes: [],
  deliveredMaterialCents: null,
  description: "Framing",
  earnedOverrideCents: null,
  earnedOverrideReason: null,
  figures: figures(),
  key: "trade:t-1:carpentry",
  kind: CommitmentKind.TRADE,
  label: "Carpenter Co · Carpentry",
  materialIds: [],
  plans: [],
  rowId: null,
  source: CommitmentSource.BOOKINGS,
  sourceBaseCents: null,
  sourceFileId: null,
  supplierEmail: null,
  supplierName: null,
  supplyMode: null,
  terms: null,
  trade: "Carpentry",
  tradieId: "t-1",
  tradieName: "Carpenter Co",
  version: null,
  ...over,
});

const event = (over: Partial<CashEvent> & { id: string }): CashEvent => ({
  actual: false,
  assumption: null,
  day: "2026-12-11",
  direction: "OUT",
  exCents: 750_000,
  group: "TRADE",
  label: "Carpenter Co · Carpentry",
  originalDay: null,
  rowKey: "commitment:trade:t-1:carpentry",
  source: {
    commitmentKey: "trade:t-1:carpentry",
    id: over.id,
    stage: null,
    type: "PLAN",
  },
  status: "PLANNED",
  taxCents: null,
  ...over,
});

const check = (
  over: Partial<IntegrityCheck> & { code: string },
): IntegrityCheck => ({
  cents: null,
  count: 0,
  detail: "",
  label: over.code,
  ok: true,
  targets: [],
  tone: "success",
  ...over,
});

function overview(
  over: Partial<ProjectFinanceOverview> = {},
): ProjectFinanceOverview {
  return {
    asOf: "2026-12-01",
    audit: [],
    bills: {
      inbox: [],
      pendingCents: 0,
      pendingCount: 0,
      unallocated: [],
      unknownAmountCount: 0,
    },
    cash: {
      withOverheads: null,
      events: [
        event({ actual: true, day: "2026-11-20", id: "paid", status: "PAID" }),
        event({ day: "2027-01-08", id: "later" }),
        event({ id: "soon", taxCents: 75_000 }),
      ],
      grid: {
        asOfColumn: 0,
        columns: [
          {
            containsAsOf: true,
            end: "2026-12-06",
            key: "w0",
            kind: "PERIOD",
            start: "2026-11-30",
          },
          {
            containsAsOf: false,
            end: "2026-12-13",
            key: "w1",
            kind: "PERIOD",
            start: "2026-12-07",
          },
        ],
        period: FinancialPeriod.WEEKLY,
        rows: [],
        totals: [],
      },
    },
    commitments: [commitment()],
    contract: {
      gstIncluded: true,
      onboardedDay: "2026-09-05",
      readable: true,
      stages: [
        {
          claim: null,
          exCents: 5_000_000,
          expected: { day: "2027-01-05", rule: "2 months after Slab" },
          forecast: {
            activityCount: 3,
            assumed: false,
            complete: false,
            completedOn: null,
            doneCount: 1,
            forecastCompletion: "2026-12-20",
            requiredCount: 3,
            stage: ProjectStage.Frame,
          },
          fromContract: true,
          label: "Frame",
          percentage: 25,
          receipts: [],
          receivedCents: 0,
          stage: ProjectStage.Frame,
          taxCents: 500_000,
          upcomingCents: 0,
        },
      ],
      variations: [],
    },
    currencyCode: "AUD",
    generatedAt: "2026-12-01T00:00:00.000Z",
    integrity: [check({ code: "UNDATED" })],
    kpis: {
      cashToday: {
        cents: -550_000,
        exCents: -500_000,
        kind: "NET",
        opening: null,
        taxUnknown: false,
      },
      committed: {
        agreedCents: 2_000_000,
        amountMissingCount: 0,
        count: 1,
        pendingChangesCents: 0,
      },
      contract: {
        exCents: 20_000_000,
        incCents: 22_000_000,
        stagesExCents: 20_000_000,
        stagesFromContract: 6,
        variationCount: 0,
        variationsExCents: 0,
        variationsOutstanding: { cents: 0, taxUnknown: false },
      },
      lowest: { ex: null, inc: null },
      profit: {
        afterOverheadsCents: null,
        afterOverheadsPercent: null,
        costExCents: 2_000_000,
        overheadCents: null,
        percent: 90,
        profitCents: 18_000_000,
        revenueExCents: 20_000_000,
      },
    },
    materialSummary: {
      deliveredCents: 0,
      netVarianceCents: 0,
      orderedCents: 0,
      selectedCents: 0,
    },
    materials: [],
    milestones: [],
    company: {
      bas: null,
      overheads: { configured: false, months: [], totalCents: 0 },
    },
    siteAddress: null,
    supplierOrders: [],
    suppliers: [],
    tradeTypes: [],
    tradies: [],
    projectId: "p-1",
    projectName: "Ridge Street Build",
    settings: {
      horizonWeeks: 26,
      openingBalanceCents: null,
      openingDay: null,
      openingSource: null,
      period: FinancialPeriod.WEEKLY,
      version: 0,
    },
    timeZone: "Australia/Sydney",
    ...over,
  };
}

describe("get_project_financials' report", () => {
  test("cash with an unstated tax is not called inc GST", () => {
    const { events } = clientEvents(
      [],
      [
        {
          approvedDay: "2026-11-01",
          dueDay: null,
          exCents: 10_000,
          id: "v-unknown",
          invoiced: true,
          label: "V-001",
          paidCents: 10_000,
          paidDay: "2026-11-10",
          taxCents: null,
        },
        {
          approvedDay: "2026-11-01",
          dueDay: null,
          exCents: 10_000,
          id: "v-stated",
          invoiced: true,
          label: "V-002",
          paidCents: 11_000,
          paidDay: "2026-11-10",
          taxCents: 1000,
        },
      ],
      "2026-12-01",
    );
    const base = overview();
    const unknown = projectFinancialsSummary({
      ...base,
      kpis: { ...base.kpis, cashToday: cashToday(events, "2026-12-01", null) },
    });
    assert.match(
      unknown,
      /Net cash to date \$210\.00 inc GST where its source states the tax \(some money counted states none and is included ex GST\)/,
    );
    const known = projectFinancialsSummary({
      ...base,
      kpis: {
        ...base.kpis,
        cashToday: cashToday(
          events.filter((e) => e.id !== "variation-paid:v-unknown"),
          "2026-12-01",
          null,
        ),
      },
    });
    assert.match(known, /Net cash to date \$110\.00 inc GST \(/);
  });

  test("the summary states the overview's own figures and their GST basis", () => {
    const summary = projectFinancialsSummary(overview());
    assert.match(summary, /contract \$200,000\.00 ex GST/);
    assert.match(summary, /committed \$20,000\.00 across 1 cost,/);
    assert.match(summary, /forecast profit \$180,000\.00 \(90\.0%\) ex GST/);
    // No opening balance: it is said to be net, not passed off as the bank.
    assert.match(summary, /Net cash to date -\$5,500\.00 inc GST/);
  });

  test("a funding gap and waiting bills are in the summary", () => {
    const summary = projectFinancialsSummary(
      overview({
        bills: {
          inbox: [],
          pendingCents: 120_000,
          pendingCount: 2,
          unallocated: [],
          unknownAmountCount: 0,
        },
        kpis: {
          ...overview().kpis,
          lowest: {
            ex: null,
            inc: {
              basis: "INC_GST",
              cents: -1_200_000,
              column: 1,
              contributingColumns: [1],
              contributingEventIds: [],
              fundingGapCents: 1_200_000,
            },
          },
        },
      }),
    );
    assert.match(
      summary,
      /Lowest point -\$12,000\.00 in the period from 2026-12-07: a funding gap of \$12,000\.00/,
    );
    assert.match(
      summary,
      /2 bills waiting for approval \(\$1,200\.00 ex GST\)/,
    );
  });

  test("upcoming lists only what has not happened, nearest first, and leaves an unstated tax unstated", () => {
    const { cash } = projectFinancialsData(overview());
    assert.deepEqual(
      cash.upcoming.map((e) => [e.day, e.incGst]),
      [
        ["2026-12-11", "$8,250.00"],
        ["2027-01-08", null],
      ],
    );
  });

  test("only failed checks need attention, and a danger check is also a warning", () => {
    const failing = overview({
      integrity: [
        check({ code: "INBOX" }),
        check({
          code: "OVER_BILLED",
          detail: "Bills above the agreed amount need a change.",
          label: "1 commitment billed over agreed",
          ok: false,
          tone: "danger",
        }),
        check({
          code: "OVERDUE",
          label: "1 overdue amount",
          ok: false,
          tone: "warning",
        }),
      ],
    });
    assert.deepEqual(
      projectFinancialsData(failing).needsAttention.map((c) => c.code),
      ["OVER_BILLED", "OVERDUE"],
    );
    assert.deepEqual(projectFinancialsWarnings(failing), [
      "1 commitment billed over agreed. Bills above the agreed amount need a change.",
    ]);
  });

  test("a cost with no amount entered reports none rather than $0", () => {
    const [cost] = projectFinancialsData(
      overview({
        commitments: [
          commitment({
            baseKnown: false,
            figures: figures({ agreedCents: 0 }),
            kind: CommitmentKind.PROJECT_COST,
          }),
        ],
      }),
    ).costs;
    assert.equal(cost.agreedExGst, null);
  });

  test("an unreadable claim schedule is said, not hidden", () => {
    const unreadable = overview({
      contract: { ...overview().contract, readable: false },
    });
    assert.match(
      projectFinancialsWarnings(unreadable).join(" "),
      /claim schedule could not be read/,
    );
  });
});
