import assert from "node:assert/strict";
import { describe, test } from "vitest";

import {
  buildCashGrid,
  cashToday,
  clientEvents,
  commitmentEvents,
  lowestPoint,
  type CashEvent,
  type CashRow,
  type StageClaimInput,
} from "@/lib/domain/project-finance/cash-model";
import {
  commitmentFigures,
  type CommitmentInput,
} from "@/lib/domain/project-finance/commitment-rules";
import {
  forecastActivities,
  forecastStages,
  type ForecastActivityInput,
} from "@/lib/domain/project-finance/forecast-dates";
import { inboxConfidence } from "@/lib/domain/project-finance/overview";
import { addDays, periodStart } from "@/lib/domain/project-finance/calendar";
import { requireTax } from "@/lib/domain/project-finance/shared";

// The financial rules are pure, so each figure the Financials section shows
// can be pinned here without a database.

const activity = (
  overrides: Partial<ForecastActivityInput> & { id: string; order: number },
): ForecastActivityInput => ({
  actualDay: null,
  estimatedDays: 5,
  projectStage: "Slab",
  startDay: null,
  status: "PENDING",
  targetDay: "2026-11-02",
  ...overrides,
});

describe("forecasting the six claim stages from the build sequence", () => {
  test("activities run in order on their estimated days, floored at today", () => {
    const dates = forecastActivities(
      [
        activity({
          actualDay: "2026-11-06",
          id: "a",
          order: 1,
          status: "DONE",
        }),
        activity({
          id: "b",
          order: 2,
          startDay: "2026-11-06",
          status: "ACTIVE",
        }),
        activity({ id: "c", order: 3 }),
      ],
      "2026-11-02",
      "2026-11-20",
    );
    assert.equal(dates.get("a")!.end, "2026-11-06");
    assert.equal(dates.get("a")!.actual, true);
    // Started on the 6th with 5 days, so due the 11th; it is late, so today.
    assert.equal(dates.get("b")!.end, "2026-11-20");
    // Waits for b, and never starts in the past.
    assert.equal(dates.get("c")!.start, "2026-11-20");
    assert.equal(dates.get("c")!.end, "2026-11-25");
  });

  test("a stage completes when every required activity is done", () => {
    const stages = forecastStages(
      [
        activity({
          actualDay: "2026-11-05",
          id: "a",
          order: 1,
          status: "DONE",
        }),
        activity({ id: "b", order: 2, status: "NOT_REQUIRED" }),
        activity({ id: "c", order: 3, projectStage: "Frame" }),
      ],
      "2026-11-02",
      "2026-11-10",
    );
    assert.equal(stages.Slab.complete, true);
    assert.equal(stages.Slab.completedOn, "2026-11-05");
    assert.equal(stages.Slab.requiredCount, 1);
    assert.equal(stages.Frame.complete, false);
    assert.equal(stages.Frame.forecastCompletion, "2026-11-15");
  });

  test("a stage with no activities is dated with the stage before it, and says so", () => {
    const stages = forecastStages([], "2026-11-02", "2026-11-01");
    assert.equal(stages.Deposit.assumed, true);
    assert.equal(stages.Deposit.forecastCompletion, "2026-11-02");
  });
});

const commitment = (
  overrides: Partial<CommitmentInput> = {},
): CommitmentInput => ({
  allocations: [],
  baseCents: 100_000,
  baseKnown: true,
  baseReason: null,
  baseTaxCents: 10_000,
  bills: [],
  bookings: [],
  cancelled: false,
  changes: [],
  deliveredMaterialCents: null,
  description: "Order",
  earnedOverrideCents: null,
  earnedOverrideReason: null,
  key: "c1",
  kind: "SUPPLIER",
  plans: [],
  rowId: "c1",
  source: "MANUAL",
  sourceBaseCents: null,
  sourceFileId: null,
  supplierEmail: null,
  supplierName: "Supplier",
  supplyMode: "SUPPLY_ONLY",
  terms: null,
  trade: null,
  tradieId: null,
  tradieName: null,
  version: 0,
  ...overrides,
});

const bill = (overrides: Partial<CommitmentInput["bills"][number]>) => ({
  invoicedSubTotalCents: overrides.subTotalCents ?? 40_000,
  withheldCents: 0,
  withheldReason: null,
  withheldTaxCents: 0,
  bookingId: null,
  documentName: null,
  documentUrl: null,
  dueDay: "2026-12-10",
  id: "bill-1",
  invoiceNumber: "INV-1",
  issuedDay: "2026-12-01",
  paidCents: 0,
  paidDay: null,
  paymentReference: null,
  recordedAt: "2026-12-01T00:00:00.000Z",
  source: "MANUAL" as const,
  subTotalCents: 40_000,
  taxCents: 4000,
  totalCents: 44_000,
  type: "COMMITMENT_BILL" as const,
  ...overrides,
});

describe("a commitment's figures", () => {
  test("agreed is base plus approved changes; a pending change does not count", () => {
    const figures = commitmentFigures(
      commitment({
        changes: [
          {
            amountCents: 5000,
            category: "CHANGE",
            createdAt: "x",
            decidedAt: "x",
            evidenceName: null,
            evidenceUrl: null,
            id: "ch1",
            reason: "More",
            status: "APPROVED",
            taxCents: 500,
            variationId: null,
            version: 0,
          },
          {
            amountCents: 9000,
            category: "CHANGE",
            createdAt: "x",
            decidedAt: null,
            evidenceName: null,
            evidenceUrl: null,
            id: "ch2",
            reason: "Maybe",
            status: "PENDING",
            taxCents: 0,
            variationId: null,
            version: 0,
          },
        ],
      }),
    );
    assert.equal(figures.agreedCents, 105_000);
    assert.equal(figures.pendingChangesCents, 9000);
    assert.ok(figures.flags.some((f) => f.code === "PENDING_CHANGE"));
  });

  test("a bill consumes the plan in date order, without counting twice", () => {
    const input = commitment({
      bills: [bill({ recordedAt: "2026-12-01T00:00:00.000Z" })],
      plans: [
        {
          amountCents: 50_000,
          createdAt: "2026-11-01T00:00:00.000Z",
          description: "Deposit",
          expectedDay: "2026-12-05",
          id: "p1",
          version: 0,
        },
        {
          amountCents: 50_000,
          createdAt: "2026-11-01T00:00:00.000Z",
          description: "Balance",
          expectedDay: "2027-01-05",
          id: "p2",
          version: 0,
        },
      ],
    });
    const figures = commitmentFigures(input);
    assert.equal(figures.plan[0].remainingCents, 10_000);
    assert.equal(figures.plan[1].remainingCents, 50_000);
    assert.equal(figures.undatedCents, 0);
    // Bill 400 + plan 100 + 500 = the agreed 1,000, once.
    const events = commitmentEvents(input, figures, "Order", "2026-11-30");
    const out = events.reduce((t, e) => t + e.exCents, 0);
    assert.equal(out, 100_000);
  });

  test("a plan written after a bill already describes what is left, and is not eaten by it", () => {
    const figures = commitmentFigures(
      commitment({
        bills: [bill({ recordedAt: "2026-12-01T00:00:00.000Z" })],
        plans: [
          {
            amountCents: 60_000,
            createdAt: "2026-12-02T00:00:00.000Z",
            description: "Rest",
            expectedDay: "2027-01-05",
            id: "p1",
            version: 0,
          },
        ],
      }),
    );
    assert.equal(figures.plan[0].remainingCents, 60_000);
    assert.equal(figures.undatedCents, 0);
  });

  test("money with no date is flagged, and over-billing stays visible", () => {
    const undated = commitmentFigures(commitment());
    assert.equal(undated.undatedCents, 100_000);
    assert.ok(undated.flags.some((f) => f.code === "UNDATED"));

    const over = commitmentFigures(
      commitment({
        bills: [bill({ subTotalCents: 120_000, totalCents: 132_000 })],
      }),
    );
    assert.equal(over.leftToBillCents, -20_000);
    assert.ok(over.flags.some((f) => f.code === "OVER_BILLED"));
  });

  test("a trade earns its completed bookings, at their invoice or else their price", () => {
    const figures = commitmentFigures(
      commitment({
        baseCents: 30_000,
        bills: [
          bill({
            bookingId: "b1",
            subTotalCents: 12_000,
            totalCents: 13_200,
            type: "TRADIE_INVOICE",
          }),
        ],
        bookings: [
          {
            agreedCents: 10_000,
            completed: true,
            endDay: "2026-11-10",
            gstCents: 1000,
            gstStated: true,
            id: "b1",
            invoicedCents: 12_000,
            milestoneId: "m1",
            milestoneName: "Frames",
            priceBasis: "QUOTE",
            startDay: "2026-11-05",
            status: "COMPLETED",
          },
          {
            agreedCents: 10_000,
            completed: true,
            endDay: "2026-11-20",
            gstCents: 1000,
            gstStated: true,
            id: "b2",
            invoicedCents: 0,
            milestoneId: "m2",
            milestoneName: "Roof",
            priceBasis: "QUOTE",
            startDay: "2026-11-15",
            status: "COMPLETED",
          },
          {
            agreedCents: 10_000,
            completed: false,
            endDay: "2026-12-20",
            gstCents: 1000,
            gstStated: true,
            id: "b3",
            invoicedCents: 0,
            milestoneId: "m3",
            milestoneName: "Stairs",
            priceBasis: "QUOTE",
            startDay: "2026-12-15",
            status: "CONFIRMED",
          },
        ],
        kind: "TRADE",
        source: "BOOKINGS",
      }),
    );
    assert.equal(figures.earnedCents, 22_000);
    assert.equal(figures.earnedBasis, "COMPLETED_WORK");
    // No plan typed: each booking's unbilled price on its end day, less what
    // b1's invoice charged beyond its own price.
    assert.deepEqual(
      figures.plan.map((p) => [p.day, p.remainingCents]),
      [
        ["2026-11-20", 8000],
        ["2026-12-20", 10_000],
      ],
    );
    assert.equal(figures.undatedCents, 0);
  });

  test("one claim across several bookings is not forecast again on the later ones", () => {
    // The carpenter's claim 1 covers the frames and part of the roof.
    const figures = commitmentFigures(
      commitment({
        baseCents: 43_636,
        bills: [
          bill({
            bookingId: "frames",
            subTotalCents: 32_727,
            totalCents: 36_000,
            type: "TRADIE_INVOICE",
          }),
        ],
        bookings: [
          {
            agreedCents: 24_545,
            completed: false,
            endDay: "2026-11-26",
            gstCents: 2455,
            gstStated: true,
            id: "frames",
            invoicedCents: 32_727,
            milestoneId: "m1",
            milestoneName: "Wall frames",
            priceBasis: "QUOTE",
            startDay: "2026-11-16",
            status: "CONFIRMED",
          },
          {
            agreedCents: 19_091,
            completed: false,
            endDay: "2026-12-08",
            gstCents: 1909,
            gstStated: true,
            id: "roof",
            invoicedCents: 0,
            milestoneId: "m2",
            milestoneName: "Roof framing",
            priceBasis: "QUOTE",
            startDay: "2026-12-01",
            status: "CONFIRMED",
          },
        ],
        changes: [
          {
            amountCents: 492,
            category: "PERMIT",
            createdAt: "x",
            decidedAt: "x",
            evidenceName: null,
            evidenceUrl: null,
            id: "permit",
            reason: "Permit",
            status: "APPROVED",
            taxCents: 0,
            variationId: null,
            version: 0,
          },
        ],
        kind: "TRADE",
        source: "BOOKINGS",
      }),
    );
    assert.equal(figures.leftToBillCents, 11_401);
    assert.equal(figures.plannedRemainingCents, 11_401);
    assert.equal(figures.undatedCents, 0);
    assert.ok(!figures.flags.some((f) => f.code === "PLAN_EXCEEDS"));
  });

  test("an HBCF premium nobody entered is flagged, not taken as $0", () => {
    const figures = commitmentFigures(
      commitment({ baseCents: 0, baseKnown: false }),
    );
    assert.ok(figures.flags.some((f) => f.code === "AMOUNT_MISSING"));
  });
});

const stage = (overrides: Partial<StageClaimInput>): StageClaimInput => ({
  claim: null,
  contractExCents: 100_000,
  contractTaxCents: 10_000,
  expected: {
    after: "Slab",
    day: "2027-01-10",
    months: 2,
    monthsAfterOnboarding: 4,
    stage: "Frame",
  },
  forecast: {
    activityCount: 2,
    assumed: false,
    complete: false,
    completedOn: null,
    doneCount: 0,
    forecastCompletion: "2026-12-15",
    requiredCount: 2,
    stage: "Frame",
  },
  fromContract: true,
  label: "Frame claim",
  percentage: 20,
  receipts: [],
  stage: "Frame",
  ...overrides,
});

describe("client cash in", () => {
  test("Xero's payment supersedes a receipt typed by hand: the money counts once", () => {
    const { events } = clientEvents(
      [
        stage({
          claim: {
            dueDay: "2026-11-20",
            id: "inv",
            invoiceNumber: "INV-9",
            issuedDay: "2026-11-06",
            paidCents: 110_000,
            paidDay: "2026-11-18",
            status: "PAID",
            subTotalCents: 100_000,
            taxCents: 10_000,
            totalCents: 110_000,
          },
          receipts: [
            {
              amountCents: 110_000,
              day: "2026-11-17",
              id: "r1",
              reference: null,
            },
          ],
        }),
      ],
      [],
      "2026-11-30",
    );
    assert.equal(events.length, 1);
    assert.equal(events[0].status, "RECEIVED");
    assert.equal(events[0].exCents + (events[0].taxCents ?? 0), 110_000);
  });

  test("an unpaid claim past its due date is overdue today, keeping the day it was due", () => {
    const { events } = clientEvents(
      [
        stage({
          claim: {
            dueDay: "2026-11-20",
            id: "inv",
            invoiceNumber: "INV-9",
            issuedDay: "2026-11-06",
            paidCents: 0,
            paidDay: null,
            status: "AUTHORISED",
            subTotalCents: 100_000,
            taxCents: 10_000,
            totalCents: 110_000,
          },
        }),
      ],
      [],
      "2026-11-30",
    );
    assert.equal(events[0].status, "OVERDUE");
    assert.equal(events[0].day, "2026-11-30");
    assert.equal(events[0].originalDay, "2026-11-20");
  });

  test("before its claim, a stage is expected on the credit schedule, not the build sequence", () => {
    const { events } = clientEvents([stage({})], [], "2026-11-30");
    assert.equal(events[0].status, "FORECAST");
    // The build sequence forecasts completion on 15 Dec; the money is
    // expected on its credit-schedule day.
    assert.equal(events[0].day, "2027-01-10");
    assert.match(events[0].assumption ?? "", /2 months after Slab/);
  });

  test("a stage expected on a day already past is carried to today", () => {
    const { events } = clientEvents(
      [
        stage({
          expected: {
            after: "Slab",
            day: "2026-11-02",
            months: 2,
            monthsAfterOnboarding: 4,
            stage: "Frame",
          },
        }),
      ],
      [],
      "2026-11-30",
    );
    assert.equal(events[0].day, "2026-11-30");
    assert.equal(events[0].originalDay, "2026-11-02");
  });

  test("a credit entered with a day to come is expected, not received, and takes its share off the forecast", () => {
    const { events } = clientEvents(
      [
        stage({
          receipts: [
            {
              amountCents: 44_000,
              day: "2026-11-20",
              id: "r1",
              reference: null,
            },
            {
              amountCents: 22_000,
              day: "2026-12-20",
              id: "r2",
              reference: "EFT",
            },
          ],
        }),
      ],
      [],
      "2026-11-30",
    );
    const past = events.find((e) => e.id === "receipt:r1")!;
    const future = events.find((e) => e.id === "receipt:r2")!;
    const rest = events.find((e) => e.id === "stage:Frame")!;
    assert.equal(past.actual, true);
    assert.equal(past.status, "RECEIVED");
    assert.equal(future.actual, false);
    assert.equal(future.status, "FORECAST");
    assert.equal(future.day, "2026-12-20");
    // 110,000 inc GST less 44,000 and 22,000 credited: 44,000 still expected.
    assert.equal(rest.exCents + (rest.taxCents ?? 0), 44_000);
    // Only the credit already made counts in cash today.
    assert.equal(cashToday(events, "2026-11-30", null).cents, 44_000);
  });
});

describe("the cash grid", () => {
  const rows: CashRow[] = [
    {
      commitmentKey: null,
      group: "CLIENT",
      key: "in",
      label: "Claims",
      stage: null,
    },
    {
      commitmentKey: "c",
      group: "TRADE",
      key: "out",
      label: "Trade",
      stage: null,
    },
  ];
  const event = (overrides: Partial<CashEvent>): CashEvent => ({
    actual: false,
    assumption: null,
    day: "2026-12-01",
    direction: "IN",
    exCents: 0,
    group: "CLIENT",
    id: Math.random().toString(36),
    label: "x",
    originalDay: null,
    rowKey: "in",
    source: { commitmentKey: null, id: "x", stage: null, type: "STAGE" },
    status: "FORECAST",
    taxCents: 0,
    ...overrides,
  });

  test("rows add up to the period totals, and the balance runs across them", () => {
    const events = [
      event({ day: "2026-12-02", exCents: 50_000 }),
      event({
        day: "2026-12-03",
        direction: "OUT",
        exCents: 80_000,
        rowKey: "out",
        status: "DUE",
      }),
      event({ day: "2026-12-10", exCents: 40_000 }),
    ];
    const grid = buildCashGrid({
      asOf: "2026-12-01",
      events,
      firstDay: "2026-12-01",
      horizonWeeks: 4,
      opening: null,
      period: "WEEKLY",
      rows,
    });
    const week = grid.columns.findIndex(
      (c) => c.start === periodStart("2026-12-02", "WEEKLY"),
    );
    assert.equal(grid.totals[week].netEx, -30_000);
    assert.equal(grid.totals[week].balanceEx, -30_000);
    assert.equal(grid.totals[week + 1].balanceEx, 10_000);
    const sum = grid.rows.reduce(
      (t, row) =>
        t + (row.cells[week]?.exCents ?? 0) * (row.group === "CLIENT" ? 1 : -1),
      0,
    );
    assert.equal(sum, grid.totals[week].netEx);

    const low = lowestPoint(grid, events, "EX_GST")!;
    assert.equal(low.cents, -30_000);
    assert.equal(low.fundingGapCents, 30_000);
    assert.equal(low.column, week);
  });

  test("an opening balance counts actual money only after its own date", () => {
    const opening = {
      cents: 100_000,
      day: "2026-12-05",
      source: "Bank statement",
    };
    const events = [
      event({
        actual: true,
        day: "2026-12-02",
        direction: "OUT",
        exCents: 20_000,
        rowKey: "out",
        status: "PAID",
      }),
      event({
        actual: true,
        day: "2026-12-08",
        direction: "OUT",
        exCents: 30_000,
        rowKey: "out",
        status: "PAID",
      }),
    ];
    const today = cashToday(events, "2026-12-10", opening);
    assert.equal(today.kind, "BANK");
    assert.equal(today.cents, 70_000);
    const none = cashToday(events, "2026-12-10", null);
    assert.equal(none.kind, "NET");
    assert.equal(none.cents, -50_000);
  });

  test("events past the horizon fold into one Later column", () => {
    const grid = buildCashGrid({
      asOf: "2026-12-01",
      events: [event({ day: addDays("2026-12-01", 400), exCents: 1 })],
      firstDay: "2026-12-01",
      horizonWeeks: 4,
      opening: null,
      period: "WEEKLY",
      rows,
    });
    assert.equal(grid.columns.at(-1)!.kind, "LATER");
    assert.equal(grid.totals.at(-1)!.inEx, 1);
  });
});

describe("reading an emailed bill", () => {
  test("a self-consistent, complete read is high confidence", () => {
    assert.equal(
      inboxConfidence({
        dueDate: "2026-12-10",
        invoiceNumber: "INV-1",
        issuedDate: "2026-12-01",
        subTotalCents: 1000,
        totalCents: 1100,
        totalTaxCents: 100,
      }).level,
      "HIGH",
    );
  });

  test("totals that do not add up, or no number, are low confidence", () => {
    assert.equal(
      inboxConfidence({
        dueDate: null,
        invoiceNumber: "INV-1",
        issuedDate: "2026-12-01",
        subTotalCents: 1000,
        totalCents: 1500,
        totalTaxCents: 100,
      }).level,
      "LOW",
    );
    assert.equal(
      inboxConfidence({
        dueDate: null,
        invoiceNumber: null,
        issuedDate: null,
        subTotalCents: 1000,
        totalCents: null,
        totalTaxCents: null,
      }).level,
      "LOW",
    );
  });
});

describe("review fixes", () => {
  const booking = (
    overrides: Partial<CommitmentInput["bookings"][number]> & { id: string },
  ): CommitmentInput["bookings"][number] => ({
    agreedCents: 100_000,
    completed: false,
    endDay: "2026-12-10",
    gstCents: 10_000,
    gstStated: true,
    invoicedCents: 0,
    milestoneId: null,
    milestoneName: null,
    priceBasis: "QUOTE",
    startDay: "2026-12-01",
    status: "CONFIRMED",
    ...overrides,
  });
  const change = (amountCents: number, taxCents: number) => ({
    amountCents,
    category: "CHANGE" as const,
    createdAt: "x",
    decidedAt: "x",
    evidenceName: null,
    evidenceUrl: null,
    id: `ch-${amountCents}`,
    reason: "Change",
    status: "APPROVED" as const,
    taxCents,
    variationId: null,
    version: 0,
  });
  const trade = (overrides: Partial<CommitmentInput>) =>
    commitment({
      baseTaxCents: null,
      kind: "TRADE",
      source: "BOOKINGS",
      ...overrides,
    });

  test("an activity listed earlier that finishes later still holds back the next", () => {
    const forecasts = forecastActivities(
      [
        activity({
          actualDay: "2026-11-20",
          id: "a",
          order: 1,
          startDay: "2026-11-02",
          status: "DONE",
        }),
        activity({
          actualDay: "2026-11-10",
          id: "b",
          order: 2,
          startDay: "2026-11-05",
          status: "DONE",
        }),
        activity({ id: "c", order: 3, targetDay: "2026-11-01" }),
      ],
      "2026-11-02",
      "2026-11-02",
    );
    // b keeps its own end, but c waits for a.
    assert.equal(forecasts.get("b")!.end, "2026-11-10");
    assert.equal(forecasts.get("c")!.start, "2026-11-20");
  });

  test("an approved reduction takes a booking's unbilled price down", () => {
    const figures = commitmentFigures(
      trade({
        baseCents: 100_000,
        bookings: [booking({ id: "b1" })],
        changes: [change(-20_000, -2000)],
      }),
    );
    assert.deepEqual(
      figures.plan.map((p) => [p.remainingCents, p.remainingTaxCents]),
      [[80_000, 8000]],
    );
    assert.equal(figures.undatedCents, 0);
  });

  test("approved changes beyond the bookings carry their own stated tax", () => {
    const figures = commitmentFigures(
      trade({
        baseCents: 100_000,
        bookings: [booking({ id: "b1" })],
        changes: [change(10_000, 1000)],
      }),
    );
    const extra = figures.plan.find((p) => p.source === "CHANGES")!;
    assert.equal(extra.remainingCents, 10_000);
    assert.equal(extra.remainingTaxCents, 1000);
  });

  test("a later booking's over-billing is not taken off an earlier booking", () => {
    const figures = commitmentFigures(
      trade({
        baseCents: 200_000,
        bills: [
          bill({
            bookingId: "late",
            subTotalCents: 150_000,
            totalCents: 165_000,
            type: "TRADIE_INVOICE",
          }),
        ],
        bookings: [
          booking({ endDay: "2026-12-10", id: "early" }),
          booking({ endDay: "2026-12-20", id: "late", invoicedCents: 150_000 }),
        ],
      }),
    );
    assert.deepEqual(
      figures.plan.map((p) => [p.id, p.remainingCents]),
      [["booking:early", 100_000]],
    );
  });

  test("a claim with Xero's payment but no date is never placed after today", () => {
    const { events } = clientEvents(
      [
        stage({
          claim: {
            dueDay: "2026-12-20",
            id: "inv",
            invoiceNumber: "INV-9",
            issuedDay: "2026-11-20",
            paidCents: 55_000,
            paidDay: null,
            status: "AUTHORISED",
            subTotalCents: 100_000,
            taxCents: 10_000,
            totalCents: 110_000,
          },
        }),
      ],
      [],
      "2026-11-30",
    );
    const received = events.find((e) => e.status === "RECEIVED")!;
    assert.equal(received.day, "2026-11-30");
    assert.equal(cashToday(events, "2026-11-30", null).cents, 55_000);
  });

  test("a job that has not started still has today's period", () => {
    const grid = buildCashGrid({
      asOf: "2026-11-30",
      events: [],
      firstDay: "2027-06-01",
      horizonWeeks: 4,
      opening: null,
      period: "WEEKLY",
      rows: [],
    });
    assert.ok(grid.columns.length > 0);
    assert.ok(grid.columns[grid.asOfColumn].containsAsOf);
  });

  test("cash today says when some of it states no tax", () => {
    const { events } = clientEvents(
      [],
      [
        {
          approvedDay: "2026-11-01",
          dueDay: null,
          exCents: 10_000,
          id: "v1",
          invoiced: true,
          label: "V-001",
          paidCents: 10_000,
          paidDay: "2026-11-10",
          taxCents: null,
        },
      ],
      "2026-11-30",
    );
    const cash = cashToday(events, "2026-11-30", null);
    assert.equal(cash.cents, 10_000);
    assert.equal(cash.taxUnknown, true);
  });
});

describe("GST on a reduction", () => {
  test("a reduction can take GST off, never add it", () => {
    assert.equal(requireTax(-1000, -10_000, "tax"), -1000);
    assert.equal(requireTax(0, -10_000, "tax"), 0);
    assert.throws(() => requireTax(1000, -10_000, "tax"), /reduction/);
  });
});
