import assert from "node:assert/strict";
import { describe, test } from "vitest";

import {
  basDueDay,
  basEvents,
  basPeriodOf,
} from "@/lib/domain/project-finance/bas";
import type { CashEvent } from "@/lib/domain/project-finance/cash-model";
import { commitmentEvents } from "@/lib/domain/project-finance/cash-model";
import {
  approvedExCents,
  commitmentFigures,
  type CommitmentBillInput,
  type CommitmentInput,
} from "@/lib/domain/project-finance/commitment-rules";
import {
  overheadEvents,
  overheadMonths,
} from "@/lib/domain/project-finance/overheads";
import {
  supplierOrderLineTotal,
  supplierOrderLines,
} from "@/lib/domain/project-finance/supplier-orders";
import {
  extractSupplierOrderRef,
  generateSupplierOrderRef,
} from "@/lib/domain/suppliers/order-reference";

// The pure rules the second part of Project Financials adds: company
// overheads shared by contract value, BAS timing, the withheld part of a bill,
// and the supplier order reference a bill is placed by.

describe("company overheads, shared by contract value", () => {
  const projects = [
    {
      contractCents: 60_000_000,
      endDay: "2027-06-30",
      projectId: "a",
      startDay: "2027-01-15",
    },
    {
      contractCents: 40_000_000,
      endDay: "2027-02-10",
      projectId: "b",
      startDay: "2026-11-01",
    },
  ];
  const rates = [
    { fromMonth: "2027-01", monthlyCents: 1_000_000, source: "FY27 budget" },
    { fromMonth: "2027-04", monthlyCents: 1_200_000, source: "FY27 revised" },
  ];

  test("each month's pool is shared across the projects live that month, and the shares add up to it", () => {
    const a = overheadMonths({ projectId: "a", projects, rates });
    const b = overheadMonths({ projectId: "b", projects, rates });
    const janA = a.find((m) => m.month === "2027-01")!;
    const janB = b.find((m) => m.month === "2027-01")!;
    assert.equal(janA.allocatedCents, 600_000);
    assert.equal(janB.allocatedCents, 400_000);
    assert.equal(janA.allocatedCents + janB.allocatedCents, janA.poolCents);
    // March: B has finished, so A carries the whole pool.
    assert.equal(
      a.find((m) => m.month === "2027-03")!.allocatedCents,
      1_000_000,
    );
  });

  test("a rate runs until the next one, and a month before the first has no pool", () => {
    const a = overheadMonths({ projectId: "a", projects, rates });
    assert.equal(a.find((m) => m.month === "2027-05")!.poolCents, 1_200_000);
    assert.equal(a.find((m) => m.month === "2027-05")!.source, "FY27 revised");
    const b = overheadMonths({ projectId: "b", projects, rates });
    assert.deepEqual(
      b.map((m) => m.month),
      ["2027-01", "2027-02"],
      "November and December 2026 are before the first rate",
    );
  });

  test("no rates, or no contract value, shares nothing", () => {
    assert.deepEqual(
      overheadMonths({ projectId: "a", projects, rates: [] }),
      [],
    );
    assert.deepEqual(
      overheadMonths({
        projectId: "a",
        projects: [{ ...projects[0], contractCents: 0 }],
        rates,
      }),
      [],
    );
  });

  test("an allocation is a labelled cash event on the month's last day, never actual", () => {
    const [jan] = overheadEvents(
      overheadMonths({ projectId: "a", projects, rates }),
    );
    assert.equal(jan.day, "2027-01-31");
    assert.equal(jan.status, "ALLOCATED");
    assert.equal(jan.actual, false);
    assert.equal(jan.group, "OVERHEAD");
    assert.equal(jan.direction, "OUT");
    assert.match(jan.assumption ?? "", /shared by contract value/);
  });
});

describe("BAS timing", () => {
  test("quarters follow the financial year", () => {
    assert.deepEqual(basPeriodOf("2026-08-14", "QUARTERLY"), {
      dueDay: "",
      firstMonth: "2026-07",
      lastMonth: "2026-09",
    });
    assert.equal(basPeriodOf("2027-02-01", "QUARTERLY").firstMonth, "2027-01");
    assert.equal(basPeriodOf("2027-02-01", "MONTHLY").lastMonth, "2027-02");
  });

  test("due dates: the ATO's own, a tax agent's, and monthly on the 21st", () => {
    assert.equal(
      basDueDay("2026-09", "QUARTERLY", "ATO_STANDARD"),
      "2026-10-28",
    );
    assert.equal(basDueDay("2026-09", "QUARTERLY", "TAX_AGENT"), "2026-11-25");
    assert.equal(
      basDueDay("2027-03", "QUARTERLY", "ATO_STANDARD"),
      "2027-04-28",
    );
    assert.equal(basDueDay("2027-03", "QUARTERLY", "TAX_AGENT"), "2027-05-26");
    assert.equal(
      basDueDay("2026-10", "MONTHLY", "ATO_STANDARD"),
      "2026-11-23",
      "21 November 2026 is a Saturday: the next business day",
    );
  });

  test("a due date on a weekend moves to the next business day", () => {
    // 28 February 2027 is a Sunday.
    assert.equal(
      basDueDay("2026-12", "QUARTERLY", "ATO_STANDARD"),
      "2027-03-01",
    );
  });

  const event = (over: Partial<CashEvent>): CashEvent => ({
    actual: false,
    assumption: null,
    day: "2026-08-10",
    direction: "IN",
    exCents: 100_000,
    group: "CLIENT",
    id: "e",
    label: "x",
    originalDay: null,
    rowKey: "r",
    source: { commitmentKey: null, id: "s", stage: null, type: "CLAIM" },
    status: "FORECAST",
    taxCents: 10_000,
    ...over,
  });

  test("GST collected less GST paid, as each source states it, on the period's due date", () => {
    const [bas] = basEvents(
      [
        event({ id: "in", taxCents: 10_000 }),
        event({ direction: "OUT", group: "TRADE", id: "out", taxCents: 3_000 }),
        event({ id: "unknown", taxCents: null }),
      ],
      { basis: "CASH", cycle: "QUARTERLY", dueRule: "ATO_STANDARD" },
    );
    assert.equal(bas.direction, "OUT");
    assert.equal(bas.taxCents, 7_000);
    assert.equal(bas.exCents, 0, "pure GST: nothing in the ex GST view");
    assert.equal(bas.day, "2026-10-28");
    assert.equal(bas.status, "ALLOCATED");
    assert.match(bas.assumption ?? "", /1 amount states no tax/);
  });

  test("more GST paid than collected is a refund", () => {
    const [bas] = basEvents(
      [event({ direction: "OUT", group: "TRADE", taxCents: 5_000 })],
      { basis: "CASH", cycle: "QUARTERLY", dueRule: "ATO_STANDARD" },
    );
    assert.equal(bas.direction, "IN");
    assert.equal(bas.taxCents, 5_000);
  });

  test("on accruals, a bill's GST falls in the period it was issued, not paid", () => {
    const paidInOctober = event({
      accrualDay: "2026-09-25",
      day: "2026-10-20",
      direction: "OUT",
      group: "TRADE",
      taxCents: 2_000,
    });
    const cash = basEvents([paidInOctober], {
      basis: "CASH",
      cycle: "QUARTERLY",
      dueRule: "ATO_STANDARD",
    });
    const accrual = basEvents([paidInOctober], {
      basis: "ACCRUAL",
      cycle: "QUARTERLY",
      dueRule: "ATO_STANDARD",
    });
    assert.equal(cash[0].id, "bas:2026-10");
    assert.equal(accrual[0].id, "bas:2026-07");
  });

  test("overheads and BAS itself are never taxed again", () => {
    assert.deepEqual(
      basEvents(
        [
          event({ group: "OVERHEAD", taxCents: 9_999 }),
          event({ group: "TAX", taxCents: 9_999 }),
        ],
        { basis: "CASH", cycle: "QUARTERLY", dueRule: "ATO_STANDARD" },
      ),
      [],
    );
  });
});

describe("approving only part of a bill", () => {
  const bill = (over: Partial<CommitmentBillInput>): CommitmentBillInput => ({
    bookingId: null,
    documentName: null,
    documentUrl: null,
    dueDay: "2026-12-20",
    id: "bill-1",
    invoiceNumber: "INV-9",
    invoicedSubTotalCents: 120_000,
    issuedDay: "2026-12-01",
    paidCents: 0,
    paidDay: null,
    paymentReference: null,
    recordedAt: "2026-12-01T00:00:00.000Z",
    source: "MANUAL",
    // Approved: 1,200 invoiced less 200 withheld.
    subTotalCents: 100_000,
    taxCents: 10_000,
    totalCents: 110_000,
    type: "COMMITMENT_BILL",
    withheldCents: 20_000,
    withheldReason: "Delivery charged twice",
    withheldTaxCents: 2_000,
    ...over,
  });
  const commitment = (bills: CommitmentBillInput[]): CommitmentInput => ({
    allocations: [],
    baseCents: 100_000,
    baseKnown: true,
    baseReason: null,
    baseTaxCents: 10_000,
    bills,
    bookings: [],
    cancelled: false,
    changes: [],
    deliveredMaterialCents: null,
    description: "Tiles",
    earnedOverrideCents: null,
    earnedOverrideReason: null,
    key: "c1",
    kind: "SUPPLIER",
    plans: [],
    rowId: "c1",
    source: "SUPPLIER_ORDER",
    sourceBaseCents: null,
    sourceFileId: null,
    supplierEmail: null,
    supplierName: "Tile Co",
    supplyMode: "SUPPLY_ONLY",
    terms: null,
    trade: null,
    tradieId: null,
    tradieName: null,
    version: 0,
  });

  test("the approved part is what the bill charges less what is withheld", () => {
    assert.equal(
      approvedExCents({ subTotalCents: 120_000, withheldCents: 20_000 }),
      100_000,
    );
  });

  test("billed counts only the approved part: no overrun, and the withheld part is flagged", () => {
    const figures = commitmentFigures(commitment([bill({})]));
    assert.equal(figures.billedCents, 100_000);
    assert.ok(!figures.flags.some((f) => f.code === "OVER_BILLED"));
    const withheld = figures.flags.find((f) => f.code === "WITHHELD");
    assert.equal(withheld?.cents, 20_000);
  });

  test("only the approved part is due on the cash forecast", () => {
    const input = commitment([bill({})]);
    const events = commitmentEvents(
      input,
      commitmentFigures(input),
      "Tiles",
      "2026-12-05",
    );
    const due = events.find((e) => e.id === "due:bill-1")!;
    assert.equal(due.exCents, 100_000);
    assert.equal(due.taxCents, 10_000);
    assert.equal(due.accrualDay, "2026-12-01");
  });
});

describe("the supplier order reference", () => {
  test("a fresh reference reads back from a subject, a body or an invoice", () => {
    const ref = generateSupplierOrderRef();
    assert.match(ref, /^RCPO-[0-9A-F]{12}$/);
    assert.equal(extractSupplierOrderRef(`Invoice for order ${ref}`), ref);
  });

  test("lower case, a missing hyphen or a space are still the same order", () => {
    assert.equal(
      extractSupplierOrderRef("Your ref: rcpo 0a1b2c3d4e5f"),
      "RCPO-0A1B2C3D4E5F",
    );
    assert.equal(
      extractSupplierOrderRef(null, "PO RCPO0A1B2C3D4E5F"),
      "RCPO-0A1B2C3D4E5F",
    );
    assert.equal(extractSupplierOrderRef("RCPO-123", "nothing here"), null);
  });

  test("order lines total in whole cents, and a stored line is read defensively", () => {
    assert.equal(
      supplierOrderLineTotal({ quantity: 2.5, unitCents: 18_999 }),
      47_498,
    );
    assert.deepEqual(
      supplierOrderLines([
        { description: "Sand", materialId: null, quantity: 2, unitCents: 500 },
        { description: "Broken", quantity: "x" },
        "nonsense",
      ]),
      [
        {
          description: "Sand",
          materialId: null,
          quantity: 2,
          totalCents: 1000,
          unitCents: 500,
        },
      ],
    );
  });
});
