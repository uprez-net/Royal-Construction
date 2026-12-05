import assert from "node:assert/strict";
import { Prisma } from "@prisma/client";
import { describe, test } from "vitest";

import {
  DomainNotFoundError,
  DomainStaleVersionError,
  DomainValidationError,
} from "@/lib/domain/errors";
import { addMonths } from "@/lib/domain/project-finance/calendar";
import { expectedRule } from "@/lib/domain/project-finance/cash-model";
import { expectedCreditDays } from "@/lib/domain/project-finance/cash-in-schedule";
import {
  commitmentFigures,
  type CommitmentInput,
} from "@/lib/domain/project-finance/commitment-rules";
import {
  createTradieCommitment,
  PAID_TO_DATE_BILL,
} from "@/lib/domain/project-finance/commitments";
import { updateClientReceipt } from "@/lib/domain/project-finance/receipts";

import { adminPrincipal, recordingDb } from "../architecture/domain-harness";

// The client credit schedule, credits entered by hand, and a tradie added to
// the commitments by hand.

const PROJECT = {
  id: "project-1",
  location: "1 Example St",
  name: "Example",
  siteManagerId: "user_site_manager",
};
const decimal = (value: number) => new Prisma.Decimal(value);

describe("the client credit schedule", () => {
  test("each stage is a fixed number of months after the one before it, from onboarding", () => {
    const days = expectedCreditDays("2026-03-10");
    assert.equal(days.Deposit.day, "2026-03-10");
    assert.equal(days.Slab.day, "2026-05-10");
    assert.equal(days.Frame.day, "2026-07-10");
    assert.equal(days.Lockup.day, "2026-08-10");
    assert.equal(days.Interior_Fit_Out.day, "2026-10-10");
    assert.equal(days.Final.day, "2026-11-10");
    assert.equal(expectedRule(days.Deposit), "on onboarding");
    assert.equal(expectedRule(days.Lockup), "1 month after Frame");
    assert.equal(expectedRule(days.Final), "1 month after Interior fit-out");
  });

  test("a month-end onboarding is not dragged earlier by a short month on the way", () => {
    const days = expectedCreditDays("2026-12-31");
    // 31 Dec + 2 months: February has no 31st.
    assert.equal(days.Slab.day, "2027-02-28");
    // Counted from onboarding, not from 28 Feb.
    assert.equal(days.Frame.day, "2027-04-30");
    assert.equal(days.Lockup.day, "2027-05-31");
  });

  test("adding months holds the day to the end of a shorter month", () => {
    assert.equal(addMonths("2028-01-31", 1), "2028-02-29");
    assert.equal(addMonths("2026-11-15", 3), "2027-02-15");
  });
});

describe("correcting a credit entered by hand", () => {
  const receipt = {
    amount: decimal(1100),
    id: "r1",
    projectId: PROJECT.id,
    projectStage: "Slab",
    receivedDate: new Date("2026-11-02T00:00:00.000Z"),
    reference: null,
    voidedAt: null,
  };
  const AS_READ = {
    amountCents: 110_000,
    receivedDay: "2026-11-02",
    reference: null,
  };

  test("saving the same amount and day again changes nothing", async () => {
    const recorder = recordingDb({
      "clientReceipt.findUnique": receipt,
      "project.findUnique": PROJECT,
    });
    const outcome = await updateClientReceipt(
      adminPrincipal(),
      {
        amountCents: 110_000,
        projectId: PROJECT.id,
        expected: AS_READ,
        receiptId: "r1",
        receivedDay: "2026-11-02",
        reference: null,
      },
      recorder.db,
    );
    assert.equal(outcome.changed, false);
    assert.deepEqual(recorder.writes(), []);
  });

  test("a day still to come is accepted, and the correction is audited", async () => {
    const recorder = recordingDb({
      "clientReceipt.findFirst": null,
      "clientReceipt.findUnique": receipt,
      "project.findUnique": PROJECT,
    });
    const outcome = await updateClientReceipt(
      adminPrincipal(),
      {
        amountCents: 120_000,
        projectId: PROJECT.id,
        expected: AS_READ,
        receiptId: "r1",
        receivedDay: "2027-02-01",
        reference: "EFT 4471",
      },
      recorder.db,
    );
    assert.equal(outcome.changed, true);
    assert.deepEqual(
      recorder.writes().map((w) => w.operation),
      ["clientReceipt.updateMany", "financialAuditEvent.create"],
    );
  });

  test("a correction saved since the dialog opened is refused, not overwritten", async () => {
    const recorder = recordingDb({
      "clientReceipt.findUnique": { ...receipt, amount: decimal(1150) },
      "project.findUnique": PROJECT,
    });
    await assert.rejects(
      updateClientReceipt(
        adminPrincipal(),
        {
          amountCents: 120_000,
          expected: AS_READ,
          projectId: PROJECT.id,
          receiptId: "r1",
          receivedDay: "2026-11-02",
          reference: null,
        },
        recorder.db,
      ),
      DomainStaleVersionError,
    );
    assert.deepEqual(recorder.writes(), []);
  });

  test("a correction landing between the read and the write is refused", async () => {
    const recorder = recordingDb({
      "clientReceipt.findFirst": null,
      "clientReceipt.findUnique": receipt,
      "clientReceipt.updateMany": { count: 0 },
      "project.findUnique": PROJECT,
    });
    await assert.rejects(
      updateClientReceipt(
        adminPrincipal(),
        {
          amountCents: 120_000,
          expected: AS_READ,
          projectId: PROJECT.id,
          receiptId: "r1",
          receivedDay: "2026-11-02",
          reference: null,
        },
        recorder.db,
      ),
      DomainStaleVersionError,
    );
    const write = recorder.writes()[0].args as { where: object };
    assert.deepEqual(Object.keys(write.where).sort(), [
      "amount",
      "id",
      "receivedDate",
      "reference",
      "voidedAt",
    ]);
  });

  test("a receipt from another project is not found", async () => {
    const recorder = recordingDb({
      "clientReceipt.findUnique": { ...receipt, projectId: "project-9" },
      "project.findUnique": PROJECT,
    });
    await assert.rejects(
      updateClientReceipt(
        adminPrincipal(),
        {
          amountCents: 1,
          projectId: PROJECT.id,
          expected: AS_READ,
          receiptId: "r1",
          receivedDay: "2026-11-02",
          reference: null,
        },
        recorder.db,
      ),
      DomainNotFoundError,
    );
    assert.deepEqual(recorder.writes(), []);
  });
});

describe("adding a tradie to the commitments by hand", () => {
  const ACTIVITY = {
    id: "m-frame",
    name: "Wall frames",
    requiredTradeTypes: [{ label: "Carpentry" }],
  };
  const TRADIE = {
    archivedAt: null,
    id: "t-1",
    name: "Sam Builder",
    trade: "Carpentry",
    trades: ["Carpentry", "Roofing"],
  };
  const input = {
    estimatedCents: 1_200_000,
    lastPaidDay: null,
    milestoneId: ACTIVITY.id,
    paidCents: 0,
    projectId: PROJECT.id,
    quotedCents: 1_000_000,
    quotedTaxCents: 100_000,
    trade: "carpentry",
    tradieId: TRADIE.id,
  };
  const base = {
    "milestone.findFirst": ACTIVITY,
    "project.findUnique": PROJECT,
    "projectCommitment.findFirst": null,
    "projectFinancialSettings.findUnique": null,
    "tradie.findUnique": TRADIE,
    "tradieSchedule.findMany": [],
  };

  test("a tradie already booked in that trade is refused, so the work is not counted twice", async () => {
    const recorder = recordingDb({
      ...base,
      "tradieSchedule.findMany": [
        {
          status: "CONFIRMED",
          trade: "Carpentry",
          tradie: { trade: "Carpentry" },
        },
      ],
    });
    await assert.rejects(
      createTradieCommitment(adminPrincipal(), input, recorder.db),
      /already booked for Carpentry/,
    );
    assert.deepEqual(recorder.writes(), []);
  });

  test("a tradie not listed under the trade is refused", async () => {
    const recorder = recordingDb(base);
    await assert.rejects(
      createTradieCommitment(
        adminPrincipal(),
        { ...input, trade: "Plumbing" },
        recorder.db,
      ),
      DomainValidationError,
    );
    assert.deepEqual(recorder.writes(), []);
  });

  test("a trade the activity does not take is refused", async () => {
    const recorder = recordingDb(base);
    await assert.rejects(
      createTradieCommitment(
        adminPrincipal(),
        { ...input, trade: "Roofing" },
        recorder.db,
      ),
      /Wall frames needs Carpentry/,
    );
    assert.deepEqual(recorder.writes(), []);
  });

  test("an amount paid needs the day of the last payment", async () => {
    const recorder = recordingDb(base);
    await assert.rejects(
      createTradieCommitment(
        adminPrincipal(),
        { ...input, paidCents: 50_000 },
        recorder.db,
      ),
      /day of the last payment/,
    );
    assert.deepEqual(recorder.writes(), []);
  });

  test("a last payment after today is refused: paid to date has already left the bank", async () => {
    const recorder = recordingDb(base);
    await assert.rejects(
      createTradieCommitment(
        adminPrincipal(),
        { ...input, lastPaidDay: "2099-01-01", paidCents: 50_000 },
        recorder.db,
      ),
      /cannot be after today/,
    );
    assert.deepEqual(recorder.writes(), []);
  });

  test("a payment of a few cents keeps a cent ex GST, so the bill can be recorded", async () => {
    const created = {
      cancelledAt: null,
      id: "c-new",
      kind: "TRADE",
      projectId: PROJECT.id,
      source: "MANUAL",
    };
    const recorder = recordingDb({
      ...base,
      "commitmentBill.create": {
        id: "b-1",
        subTotal: decimal(0.01),
        totalTax: decimal(0.01),
      },
      "commitmentBill.findFirst": null,
      "commitmentBill.findUnique": {
        amountPaid: decimal(0),
        id: "b-1",
        paidAt: null,
        paymentReference: null,
        projectId: PROJECT.id,
        status: "APPROVED",
        total: decimal(0.02),
        withheldAmount: decimal(0),
        withheldTax: decimal(0),
      },
      "projectCommitment.create": created,
      "projectCommitment.findUnique": created,
    });
    // A quote of 1c + $1 GST: the proportional share of a 2c payment is 2c.
    await createTradieCommitment(
      adminPrincipal(),
      {
        ...input,
        lastPaidDay: "2026-11-20",
        paidCents: 2,
        quotedCents: 1,
        quotedTaxCents: 100,
      },
      recorder.db,
    );
    const bill = recorder
      .writes()
      .find((w) => w.operation === "commitmentBill.create")!.args as {
      data: Record<string, unknown>;
    };
    assert.equal(String(bill.data.subTotal), "0.01");
    assert.equal(String(bill.data.totalTax), "0.01");
  });

  test("the commitment is the quote, the estimate and the activity; what was paid is one paid bill", async () => {
    const created = {
      cancelledAt: null,
      id: "c-new",
      kind: "TRADE",
      projectId: PROJECT.id,
      source: "MANUAL",
    };
    const recorder = recordingDb({
      ...base,
      "commitmentBill.create": {
        id: "b-1",
        subTotal: decimal(5000),
        totalTax: decimal(500),
      },
      "commitmentBill.findFirst": null,
      "commitmentBill.findUnique": {
        amountPaid: decimal(0),
        id: "b-1",
        paidAt: null,
        paymentReference: null,
        projectId: PROJECT.id,
        status: "APPROVED",
        total: decimal(5500),
        withheldAmount: decimal(0),
        withheldTax: decimal(0),
      },
      "projectCommitment.create": created,
      "projectCommitment.findUnique": created,
    });
    const outcome = await createTradieCommitment(
      adminPrincipal(),
      { ...input, lastPaidDay: "2026-11-20", paidCents: 550_000 },
      recorder.db,
    );
    assert.equal(outcome.commitmentKey, "c-new");
    const writes = recorder.writes();
    const row = writes.find((w) => w.operation === "projectCommitment.create")!
      .args as { data: Record<string, unknown> };
    assert.equal(row.data.kind, "TRADE");
    assert.equal(row.data.source, "MANUAL");
    assert.equal(row.data.milestoneId, ACTIVITY.id);
    assert.equal(row.data.trade, "Carpentry");
    assert.equal(String(row.data.baseAmount), "10000");
    assert.equal(String(row.data.estimatedAmount), "12000");
    const bill = writes.find((w) => w.operation === "commitmentBill.create")!
      .args as { data: Record<string, unknown> };
    assert.equal(bill.data.invoiceNumber, PAID_TO_DATE_BILL);
    // 5,500 paid inc GST on a quote of 10,000 + 1,000 GST: 5,000 + 500.
    assert.equal(String(bill.data.subTotal), "5000");
    assert.equal(String(bill.data.totalTax), "500");
    const payment = writes.find((w) => w.operation === "commitmentBill.update")!
      .args as { data: Record<string, unknown> };
    assert.equal(String(payment.data.amountPaid), "5500");
    assert.equal(
      (payment.data.paidAt as Date).toISOString().slice(0, 10),
      "2026-11-20",
    );
  });
});

describe("a tradie entered by hand earns as it is billed", () => {
  test("no bookings to finish: earned is what was billed, so a payment is not 'billed ahead of work'", () => {
    const input: CommitmentInput = {
      allocations: [],
      baseCents: 1_000_000,
      baseKnown: true,
      baseReason: null,
      baseTaxCents: 100_000,
      bills: [
        {
          bookingId: null,
          documentName: null,
          documentUrl: null,
          dueDay: null,
          id: "b-1",
          invoiceNumber: PAID_TO_DATE_BILL,
          invoicedSubTotalCents: 500_000,
          issuedDay: "2026-11-20",
          paidCents: 550_000,
          paidDay: "2026-11-20",
          paymentReference: null,
          recordedAt: "2026-11-20T00:00:00.000Z",
          source: "MANUAL",
          subTotalCents: 500_000,
          taxCents: 50_000,
          totalCents: 550_000,
          type: "COMMITMENT_BILL",
          withheldCents: 0,
          withheldReason: null,
          withheldTaxCents: 0,
        },
      ],
      bookings: [],
      cancelled: false,
      changes: [],
      deliveredMaterialCents: null,
      description: "Carpentry · Wall frames",
      earnedOverrideCents: null,
      earnedOverrideReason: null,
      key: "c-new",
      kind: "TRADE",
      plans: [],
      rowId: "c-new",
      source: "MANUAL",
      sourceBaseCents: null,
      sourceFileId: null,
      supplierEmail: null,
      supplierName: null,
      supplyMode: "LABOUR_ONLY",
      terms: null,
      trade: "Carpentry",
      tradieId: "t-1",
      tradieName: "Sam Builder",
      version: 0,
    };
    const figures = commitmentFigures(input);
    assert.equal(figures.earnedCents, 500_000);
    assert.equal(figures.paidCents, 550_000);
    assert.equal(figures.leftToBillCents, 500_000);
    assert.ok(!figures.flags.some((f) => f.code === "BILLED_AHEAD"));
    // A material linked to it does not stand in for the work done.
    const linked = commitmentFigures({
      ...input,
      deliveredMaterialCents: 900_000,
    });
    assert.equal(linked.earnedBasis, "BILLED");
    assert.equal(linked.earnedCents, 500_000);
  });
});
