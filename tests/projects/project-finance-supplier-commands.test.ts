import assert from "node:assert/strict";
import { Prisma } from "@prisma/client";
import { describe, test } from "vitest";

import {
  DomainAuthorizationError,
  DomainNotFoundError,
  DomainTransitionError,
  DomainValidationError,
} from "@/lib/domain/errors";
import { systemPrincipal } from "@/lib/domain/principal";
import { setBillWithheld } from "@/lib/domain/project-finance/bills";
import { recordBillPayment } from "@/lib/domain/project-finance/commitments";
import {
  setOverheadRate,
  updateBasSettings,
} from "@/lib/domain/project-finance/company-finance";
import {
  placeSupplierOrder,
  saveSupplierOrderDraft,
  sendSupplierOrder,
} from "@/lib/domain/project-finance/supplier-orders";
import {
  placeEmailedSupplierBill,
  queueEmailedSupplierBill,
} from "@/lib/domain/suppliers/bill-inbox";
import {
  createSupplier,
  findSupplierBySender,
} from "@/lib/domain/suppliers/directory";
import { confirmEmailedTradieInvoice } from "@/lib/domain/tradies/invoice-inbox";

import {
  adminPrincipal,
  recordingDb,
  siteManagerPrincipal,
} from "../architecture/domain-harness";

// Supplier orders, supplier bills, the withheld part of a bill, and the
// company finance settings, run against the recording database: who may call
// them, that a record from elsewhere is refused with nothing written, and that
// the money rules hold.

const PROJECT = {
  id: "project-1",
  location: "1 Example St",
  name: "Example",
  siteManagerId: "user_site_manager",
};
const MAIL = systemPrincipal("workflow:supplier-bill-email");
const decimal = (value: number) => new Prisma.Decimal(value);

describe("the withheld part of a bill", () => {
  const bill = {
    amountPaid: decimal(0),
    id: "bill-1",
    projectId: PROJECT.id,
    status: "APPROVED",
    subTotal: decimal(1200),
    total: decimal(1320),
    totalTax: decimal(120),
    withheldAmount: decimal(0),
    withheldReason: null,
    withheldTax: decimal(0),
  };

  test("withholds part, with its reason, and writes the audit row", async () => {
    const recorder = recordingDb({
      "commitmentBill.findUnique": bill,
      "project.findUnique": PROJECT,
    });
    await setBillWithheld(
      adminPrincipal(),
      {
        bill: { id: "bill-1", type: "COMMITMENT_BILL" },
        projectId: PROJECT.id,
        withheld: {
          amountCents: 20_000,
          reason: "Delivery twice",
          taxCents: 2_000,
        },
      },
      recorder.db,
    );
    const [update, audit] = recorder.writes();
    assert.equal(update.operation, "commitmentBill.update");
    const data = (update.args as { data: Record<string, unknown> }).data;
    assert.equal(String(data.withheldAmount), "200");
    assert.equal(data.withheldReason, "Delivery twice");
    assert.equal(audit.operation, "financialAuditEvent.create");
  });

  test("refuses withholding the whole bill: that is a hold or a reject", async () => {
    const recorder = recordingDb({
      "commitmentBill.findUnique": bill,
      "project.findUnique": PROJECT,
    });
    await assert.rejects(
      setBillWithheld(
        adminPrincipal(),
        {
          bill: { id: "bill-1", type: "COMMITMENT_BILL" },
          projectId: PROJECT.id,
          withheld: { amountCents: 120_000, reason: "All of it", taxCents: 0 },
        },
        recorder.db,
      ),
      DomainValidationError,
    );
    assert.deepEqual(recorder.writes(), []);
  });

  test("refuses withholding money that was already paid", async () => {
    const recorder = recordingDb({
      "commitmentBill.findUnique": { ...bill, amountPaid: decimal(1300) },
      "project.findUnique": PROJECT,
    });
    await assert.rejects(
      setBillWithheld(
        adminPrincipal(),
        {
          bill: { id: "bill-1", type: "COMMITMENT_BILL" },
          projectId: PROJECT.id,
          withheld: {
            amountCents: 20_000,
            reason: "Too late",
            taxCents: 2_000,
          },
        },
        recorder.db,
      ),
      DomainValidationError,
    );
    assert.deepEqual(recorder.writes(), []);
  });

  test("a bill on another project is not found", async () => {
    const recorder = recordingDb({
      "project.findUnique": PROJECT,
      "tradieInvoice.findUnique": { ...bill, projectId: "project-9" },
    });
    await assert.rejects(
      setBillWithheld(
        adminPrincipal(),
        {
          bill: { id: "bill-1", type: "TRADIE_INVOICE" },
          projectId: PROJECT.id,
          withheld: { amountCents: 100, reason: "x", taxCents: 0 },
        },
        recorder.db,
      ),
      DomainNotFoundError,
    );
    assert.deepEqual(recorder.writes(), []);
  });

  test("a payment cannot be more than the approved part", async () => {
    const recorder = recordingDb({
      "commitmentBill.findUnique": {
        ...bill,
        paidAt: null,
        paymentReference: null,
        withheldAmount: decimal(200),
        withheldTax: decimal(20),
      },
      "project.findUnique": PROJECT,
    });
    await assert.rejects(
      recordBillPayment(
        adminPrincipal(),
        {
          amountPaidCents: 132_000,
          bill: { id: "bill-1", type: "COMMITMENT_BILL" },
          expectedPaidCents: 0,
          paidDay: "2026-12-10",
          projectId: PROJECT.id,
          reference: null,
        },
        recorder.db,
      ),
      /approved part/,
    );
    assert.deepEqual(recorder.writes(), []);
  });

  test("a site manager cannot withhold", async () => {
    const recorder = recordingDb({ "project.findUnique": PROJECT });
    await assert.rejects(
      setBillWithheld(
        siteManagerPrincipal(),
        {
          bill: { id: "bill-1", type: "COMMITMENT_BILL" },
          projectId: PROJECT.id,
          withheld: { amountCents: 100, reason: "x", taxCents: 0 },
        },
        recorder.db,
      ),
      DomainAuthorizationError,
    );
    assert.deepEqual(recorder.calls, []);
  });
});

describe("supplier orders", () => {
  const draftInput = {
    deliveryAddress: null,
    deliveryDay: "2026-12-20",
    description: "Bathroom tiles",
    expectedPaymentDay: null,
    lines: [
      {
        description: "Floor tiles",
        materialId: "material-1",
        quantity: 12,
        unitCents: 4_500,
      },
    ],
    notes: null,
    projectId: PROJECT.id,
    supplierId: "supplier-1",
    supplierReference: null,
    taxCents: 5_400,
  };

  test("a draft refuses a material another commitment already pays for", async () => {
    const recorder = recordingDb({
      "material.findMany": [
        {
          commitmentId: "c-trade",
          id: "material-1",
          name: "Floor tiles",
          projectId: PROJECT.id,
          status: "PENDING",
          version: 0,
        },
      ],
      "project.findUnique": PROJECT,
      "supplier.findUnique": { archivedAt: null, id: "supplier-1" },
    });
    await assert.rejects(
      saveSupplierOrderDraft(adminPrincipal(), draftInput, recorder.db),
      /already paid through another order/,
    );
    assert.deepEqual(recorder.writes(), []);
  });

  test("a draft with another project's material is refused", async () => {
    const recorder = recordingDb({
      "material.findMany": [
        {
          commitmentId: null,
          id: "material-1",
          name: "Floor tiles",
          projectId: "project-9",
          status: "PENDING",
          version: 0,
        },
      ],
      "project.findUnique": PROJECT,
      "supplier.findUnique": { archivedAt: null, id: "supplier-1" },
    });
    await assert.rejects(
      saveSupplierOrderDraft(adminPrincipal(), draftInput, recorder.db),
      DomainNotFoundError,
    );
    assert.deepEqual(recorder.writes(), []);
  });

  test("a new draft gets an order reference and commits nothing", async () => {
    const recorder = recordingDb({
      "material.findMany": [
        {
          commitmentId: null,
          id: "material-1",
          name: "Floor tiles",
          projectId: PROJECT.id,
          status: "PENDING",
          version: 0,
        },
      ],
      "project.findUnique": PROJECT,
      "supplier.findUnique": { archivedAt: null, id: "supplier-1" },
      "supplierOrder.create": { id: "order-1", reference: "RCPO-0A1B2C3D4E5F" },
    });
    await saveSupplierOrderDraft(adminPrincipal(), draftInput, recorder.db);
    const writes = recorder.writes().map((w) => w.operation);
    assert.deepEqual(writes, [
      "supplierOrder.create",
      "financialAuditEvent.create",
    ]);
    const data = (
      recorder.writes()[0].args as { data: Record<string, unknown> }
    ).data;
    assert.match(String(data.reference), /^RCPO-[0-9A-F]{12}$/);
    assert.equal(String(data.subTotal), "540");
  });

  const placedOrder = {
    commitmentId: "c1",
    deliveryDate: null,
    description: "Bathroom tiles",
    expectedPaymentDate: null,
    id: "order-1",
    lines: [],
    projectId: PROJECT.id,
    reference: "RCPO-0A1B2C3D4E5F",
    status: "SENT",
    subTotal: decimal(540),
    supplier: {
      email: "orders@tiles.example",
      id: "supplier-1",
      name: "Tile Co",
      terms: null,
    },
    supplierId: "supplier-1",
    totalTax: decimal(54),
    version: 1,
  };

  test("an order that has gone cannot be placed again", async () => {
    const recorder = recordingDb({
      "project.findUnique": PROJECT,
      "supplierOrder.findUnique": placedOrder,
    });
    await assert.rejects(
      placeSupplierOrder(
        adminPrincipal(),
        { orderId: "order-1", projectId: PROJECT.id, version: 1 },
        recorder.db as never,
      ),
      DomainTransitionError,
    );
    assert.deepEqual(recorder.writes(), []);
  });

  test("placing a draft makes its commitment and marks its materials ordered, once", async () => {
    const recorder = recordingDb({
      "material.findMany": [
        {
          commitmentId: null,
          id: "material-1",
          name: "Floor tiles",
          projectId: PROJECT.id,
          status: "PENDING",
          version: 2,
        },
      ],
      "project.findUnique": PROJECT,
      "projectCommitment.create": { id: "c-new" },
      "supplierOrder.findUnique": {
        ...placedOrder,
        commitmentId: null,
        lines: draftInput.lines,
        status: "DRAFT",
        version: 0,
      },
    });
    await placeSupplierOrder(
      adminPrincipal(),
      { orderId: "order-1", projectId: PROJECT.id, version: 0 },
      recorder.db as never,
    );
    const writes = recorder.writes();
    const created = writes.find(
      (w) => w.operation === "projectCommitment.create",
    )!;
    const commitment = (created.args as { data: Record<string, unknown> }).data;
    assert.equal(commitment.kind, "SUPPLIER");
    assert.equal(commitment.source, "SUPPLIER_ORDER");
    assert.equal(commitment.supplierId, "supplier-1");
    assert.equal(String(commitment.baseAmount), "540");
    const linked = writes.find((w) => w.operation === "material.updateMany")!;
    const args = linked.args as {
      data: Record<string, unknown>;
      where: Record<string, unknown>;
    };
    assert.equal(args.data.commitmentId, "c-new");
    assert.equal(args.data.status, "ORDERED");
    assert.equal(
      args.where.commitmentId,
      null,
      "only while nothing else owns it",
    );
  });

  test("an order with no supplier email is not sent, and nothing is emailed", async () => {
    let sent = 0;
    const recorder = recordingDb({
      "project.findUnique": PROJECT,
      "supplierOrder.findUnique": {
        ...placedOrder,
        status: "DRAFT",
        supplier: { ...placedOrder.supplier, email: null },
        version: 0,
      },
    });
    await assert.rejects(
      sendSupplierOrder(
        adminPrincipal(),
        {
          attemptKey: "a1",
          orderId: "order-1",
          projectId: PROJECT.id,
          version: 0,
        },
        recorder.db as never,
        async () => {
          sent += 1;
        },
      ),
      /no email address/,
    );
    assert.equal(sent, 0);
    assert.deepEqual(recorder.writes(), []);
  });
});

describe("the supplier directory", () => {
  test("an address another supplier answers from is refused", async () => {
    const recorder = recordingDb({
      "supplier.findMany": [
        {
          email: "accounts@merchant.example",
          extraEmails: [],
          id: "s2",
          name: "Merchant",
        },
      ],
    });
    await assert.rejects(
      createSupplier(
        adminPrincipal(),
        { email: "Accounts@Merchant.example", name: "Other" },
        recorder.db,
      ),
      /already Merchant's address/,
    );
    assert.deepEqual(recorder.writes(), []);
  });

  test("a site manager cannot add a supplier", async () => {
    const recorder = recordingDb();
    await assert.rejects(
      createSupplier(siteManagerPrincipal(), { name: "Anyone" }, recorder.db),
      DomainAuthorizationError,
    );
    assert.deepEqual(recorder.calls, []);
  });

  test("a sender is matched by any address, ignoring case; a shared one names nobody", async () => {
    const one = recordingDb({
      "supplier.findMany": [
        {
          email: "orders@a.example",
          extraEmails: ["Bills@A.example"],
          id: "a",
          name: "A",
        },
      ],
    });
    assert.deepEqual(await findSupplierBySender("bills@a.example", one.db), {
      id: "a",
      name: "A",
    });
    const shared = recordingDb({
      "supplier.findMany": [
        { email: null, extraEmails: ["shared@x.example"], id: "a", name: "A" },
        { email: null, extraEmails: ["shared@x.example"], id: "b", name: "B" },
      ],
    });
    assert.equal(
      await findSupplierBySender("shared@x.example", shared.db),
      null,
    );
  });
});

describe("a supplier's emailed bill", () => {
  test("is placed by the order number printed on the invoice", async () => {
    const recorder = recordingDb({
      "supplier.findUnique": { id: "supplier-1", name: "Tile Co" },
      "supplierOrder.findUnique": {
        id: "order-1",
        project: { id: PROJECT.id, name: "Example" },
        status: "SENT",
        supplierId: "supplier-1",
      },
    });
    const placement = await placeEmailedSupplierBill(
      MAIL,
      {
        supplierId: "supplier-1",
        texts: [
          "Invoice 4411",
          "",
          "TAX INVOICE ... Your ref RCPO-0A1B2C3D4E5F",
        ],
      },
      recorder.db,
    );
    assert.equal(placement.basis, "REFERENCE");
    assert.equal(placement.orderId, "order-1");
    assert.equal(placement.projectId, PROJECT.id);
  });

  test("another supplier's order number is ignored, and with open orders on two jobs it is not placed", async () => {
    const recorder = recordingDb({
      "supplier.findUnique": { id: "supplier-1", name: "Tile Co" },
      "supplierOrder.findMany": [
        { id: "o1", project: { id: "p1", name: "One" } },
        { id: "o2", project: { id: "p2", name: "Two" } },
      ],
      "supplierOrder.findUnique": {
        id: "order-x",
        project: { id: "p9", name: "Nine" },
        status: "SENT",
        supplierId: "supplier-2",
      },
    });
    const placement = await placeEmailedSupplierBill(
      MAIL,
      { supplierId: "supplier-1", texts: ["RCPO-0A1B2C3D4E5F"] },
      recorder.db,
    );
    assert.equal(placement.projectId, null);
    assert.equal(placement.basis, null);
  });

  test("only the mail workflow places or queues a bill", async () => {
    const recorder = recordingDb();
    await assert.rejects(
      placeEmailedSupplierBill(
        { kind: "anonymous", source: "web" },
        { supplierId: "s", texts: [] },
        recorder.db,
      ),
      DomainAuthorizationError,
    );
  });

  test("a bill already recorded on this supplier's commitment is not queued again", async () => {
    const recorder = recordingDb({
      "commitmentBill.findFirst": { id: "bill-1" },
      "supplierOrder.findUnique": {
        projectId: PROJECT.id,
        supplierId: "supplier-1",
      },
      "tradieInvoiceInbox.findUnique": null,
    });
    const outcome = await queueEmailedSupplierBill(
      MAIL,
      {
        attachmentId: "att-1",
        document: { name: "inv.pdf", url: "https://blob.example/inv.pdf" },
        dueDate: null,
        fromAddress: "bills@tiles.example",
        graphMessageId: "msg-1",
        invoiceNumber: "4411",
        issuedDate: null,
        mailbox: "admin",
        projectId: PROJECT.id,
        receivedAt: new Date("2026-12-01T00:00:00Z"),
        subTotal: 540,
        subject: "Invoice 4411",
        supplierId: "supplier-1",
        supplierOrderId: "order-1",
        total: 594,
        totalTax: 54,
      },
      recorder.db,
    );
    assert.deepEqual(outcome, { outcome: "already-recorded" });
    assert.deepEqual(recorder.writes(), []);
  });

  test("a supplier's entry cannot be confirmed as a tradie's invoice", async () => {
    const recorder = recordingDb({
      "project.findUnique": PROJECT,
      "tradieInvoiceInbox.findUnique": {
        id: "inbox-1",
        projectId: PROJECT.id,
        status: "PENDING",
        supplierId: "supplier-1",
        tradieId: null,
        version: 0,
      },
    });
    await assert.rejects(
      confirmEmailedTradieInvoice(
        adminPrincipal(),
        {
          inboxId: "inbox-1",
          projectId: PROJECT.id,
          recorded: { invoiceId: "invoice-1" },
        },
        recorder.db,
      ),
      DomainTransitionError,
    );
    assert.deepEqual(recorder.writes(), []);
  });
});

describe("company finance settings", () => {
  test("an overhead figure needs its source", async () => {
    const recorder = recordingDb();
    await assert.rejects(
      setOverheadRate(
        adminPrincipal(),
        { fromMonth: "2027-01", monthlyCents: 1_000_000, source: " " },
        recorder.db,
      ),
      DomainValidationError,
    );
    assert.deepEqual(recorder.writes(), []);
  });

  test("a site manager cannot turn BAS on", async () => {
    const recorder = recordingDb();
    await assert.rejects(
      updateBasSettings(
        siteManagerPrincipal(),
        {
          basis: "CASH",
          cycle: "QUARTERLY",
          dueRule: "ATO_STANDARD",
          enabled: true,
          version: 0,
        },
        recorder.db,
      ),
      DomainAuthorizationError,
    );
    assert.deepEqual(recorder.calls, []);
  });

  test("turning BAS on records who and what, against the version read", async () => {
    const recorder = recordingDb({ "companyFinanceSettings.findUnique": null });
    await updateBasSettings(
      adminPrincipal(),
      {
        basis: "ACCRUAL",
        cycle: "QUARTERLY",
        dueRule: "TAX_AGENT",
        enabled: true,
        version: 0,
      },
      recorder.db,
    );
    assert.deepEqual(
      recorder.writes().map((w) => w.operation),
      ["companyFinanceSettings.create", "financialAuditEvent.create"],
    );
  });
});
