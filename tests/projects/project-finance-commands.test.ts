import assert from "node:assert/strict";
import { Prisma } from "@prisma/client";
import { describe, test } from "vitest";

import {
  DomainAuthorizationError,
  DomainNotFoundError,
  DomainStaleVersionError,
  DomainTransitionError,
  DomainValidationError,
} from "@/lib/domain/errors";
import { approveInboxBill } from "@/lib/domain/project-finance/bills";
import {
  addCommitmentChange,
  recordBillPayment,
  updateCommitment,
} from "@/lib/domain/project-finance/commitments";
import {
  advanceMaterialStatus,
  correctMaterialStatus,
} from "@/lib/domain/project-finance/materials";
import { getProjectFinanceOverview } from "@/lib/domain/project-finance/overview";
import { updateFinancialSettings } from "@/lib/domain/project-finance/receipts";

import {
  adminPrincipal,
  customerPrincipal,
  recordingDb,
  siteManagerPrincipal,
} from "../architecture/domain-harness";

// The Financials commands, run against the recording database: who may call
// them, that a record from another project is refused, that state moves only
// along its edges, and that a money change writes its audit row.

const PROJECT = {
  id: "project-1",
  location: "1 Example St",
  name: "Example",
  siteManagerId: "user_site_manager",
};

const decimal = (value: number) => new Prisma.Decimal(value);

describe("who may see and change a project's money", () => {
  test("a site manager is refused before anything is read, even on their own project", async () => {
    const recorder = recordingDb({ "project.findUnique": PROJECT });
    await assert.rejects(
      getProjectFinanceOverview(
        siteManagerPrincipal(),
        { projectId: PROJECT.id },
        recorder.db,
      ),
      DomainAuthorizationError,
    );
    assert.deepEqual(recorder.calls, []);
  });

  test("a customer cannot change a commitment", async () => {
    const recorder = recordingDb({ "project.findUnique": PROJECT });
    await assert.rejects(
      updateCommitment(
        customerPrincipal(),
        { description: "x", key: "c1", projectId: PROJECT.id, version: 0 },
        recorder.db,
      ),
      DomainAuthorizationError,
    );
    assert.deepEqual(recorder.writes(), []);
  });
});

describe("records belong to the project in the route", () => {
  test("a commitment from another project is not found, and nothing is written", async () => {
    const recorder = recordingDb({
      "project.findUnique": PROJECT,
      "projectCommitment.findUnique": { id: "c1", projectId: "project-9" },
    });
    await assert.rejects(
      addCommitmentChange(
        adminPrincipal(),
        {
          amountCents: 1000,
          approve: true,
          category: "CHANGE",
          key: "c1",
          projectId: PROJECT.id,
          reason: "More work",
          taxCents: 100,
          version: 0,
        },
        recorder.db,
      ),
      DomainNotFoundError,
    );
    assert.deepEqual(recorder.writes(), []);
  });

  test("approving a bill onto another project's booking is refused, and nothing is written", async () => {
    const recorder = recordingDb({
      "project.findUnique": PROJECT,
      "tradieInvoiceInbox.findUnique": {
        documentName: "inv.pdf",
        documentUrl: "https://blob/inv.pdf",
        dueDate: null,
        extracted: null,
        id: "inbox-1",
        invoiceNumber: "INV-1",
        issuedDate: null,
        lineItems: null,
        projectId: PROJECT.id,
        reason: null,
        scheduleId: null,
        status: "PENDING",
        subTotal: decimal(100),
        total: decimal(110),
        totalTax: decimal(10),
        tradieId: "tradie-1",
        version: 0,
      },
      "tradieSchedule.findUnique": {
        id: "schedule-9",
        projectId: "project-9",
        trade: "Carpentry",
        tradie: { id: "tradie-1", trade: "Carpentry" },
      },
    });
    await assert.rejects(
      approveInboxBill(
        adminPrincipal(),
        {
          acknowledged: {},
          commitmentKey: "trade:tradie-1:carpentry",
          fields: {
            dueDay: null,
            invoiceNumber: "INV-1",
            issuedDay: "2026-11-30",
            subTotalCents: 10_000,
            taxCents: 1000,
          },
          inboxId: "inbox-1",
          lines: [],
          projectId: PROJECT.id,
          raiseExtraAsChange: false,
          scheduleId: "schedule-9",
          version: 0,
        },
        recorder.transactionalDb,
      ),
      DomainNotFoundError,
    );
    assert.deepEqual(recorder.writes(), []);
  });

  test("a bill approved against a version someone has since corrected is stale", async () => {
    const recorder = recordingDb({
      "project.findUnique": PROJECT,
      "tradieInvoiceInbox.findUnique": {
        id: "inbox-1",
        projectId: PROJECT.id,
        status: "PENDING",
        tradieId: "tradie-1",
        version: 2,
      },
    });
    await assert.rejects(
      approveInboxBill(
        adminPrincipal(),
        {
          acknowledged: {},
          commitmentKey: "trade:tradie-1:carpentry",
          fields: {
            dueDay: null,
            invoiceNumber: "INV-1",
            issuedDay: "2026-11-30",
            subTotalCents: 10_000,
            taxCents: 1000,
          },
          inboxId: "inbox-1",
          lines: [],
          projectId: PROJECT.id,
          raiseExtraAsChange: false,
          scheduleId: "schedule-1",
          version: 1,
        },
        recorder.transactionalDb,
      ),
      DomainStaleVersionError,
    );
    assert.deepEqual(recorder.writes(), []);
  });
});

describe("commitment rules", () => {
  test("a tradie's package is never re-priced by typing a base amount", async () => {
    const recorder = recordingDb({
      "project.findUnique": PROJECT,
      "projectCommitment.findUnique": {
        id: "row-1",
        kind: "TRADE",
        projectId: PROJECT.id,
        source: "BOOKINGS",
        sourceKey: "trade:tradie-1:carpentry",
        version: 0,
      },
    });
    await assert.rejects(
      updateCommitment(
        adminPrincipal(),
        {
          base: { cents: 1000, reason: "cheaper", taxCents: null },
          key: "trade:tradie-1:carpentry",
          projectId: PROJECT.id,
          version: 0,
        },
        recorder.db,
      ),
      DomainValidationError,
    );
    assert.deepEqual(recorder.writes(), []);
  });

  test("an approved change is recorded with its audit row", async () => {
    const recorder = recordingDb({
      "commitmentChange.create": {
        amount: decimal(10),
        category: "PERMIT",
        evidenceUrl: null,
        id: "change-1",
        status: "APPROVED",
        tax: decimal(0),
      },
      "project.findUnique": PROJECT,
      "projectCommitment.findUnique": {
        id: "c1",
        kind: "SUPPLIER",
        projectId: PROJECT.id,
        source: "MANUAL",
        sourceKey: null,
        version: 4,
      },
    });
    await addCommitmentChange(
      adminPrincipal(),
      {
        amountCents: 1000,
        approve: true,
        category: "PERMIT",
        key: "c1",
        projectId: PROJECT.id,
        reason: "Council permit",
        taxCents: 0,
        version: 4,
      },
      recorder.db,
    );
    const operations = recorder.writes().map((w) => w.operation);
    assert.deepEqual(operations, [
      "commitmentChange.create",
      "projectCommitment.updateMany",
      "financialAuditEvent.create",
    ]);
    const audit = recorder.writes()[2].args as {
      data: Record<string, unknown>;
    };
    assert.equal(audit.data.action, "change.approved");
    assert.equal(audit.data.actorId, "user_admin");
    assert.equal(audit.data.channel, "APP");
  });

  test("a payment on a bill mirrored from Xero is refused: Xero owns it", async () => {
    const recorder = recordingDb({
      "project.findUnique": PROJECT,
      "tradieInvoice.findUnique": {
        amountPaid: decimal(0),
        id: "invoice-1",
        paidAt: null,
        paymentReference: null,
        projectId: PROJECT.id,
        source: "XERO",
        status: "AUTHORISED",
        total: decimal(110),
      },
    });
    await assert.rejects(
      recordBillPayment(
        adminPrincipal(),
        {
          amountPaidCents: 11_000,
          bill: { id: "invoice-1", type: "TRADIE_INVOICE" },
          expectedPaidCents: 0,
          paidDay: "2026-11-30",
          projectId: PROJECT.id,
        },
        recorder.db,
      ),
      DomainTransitionError,
    );
    assert.deepEqual(recorder.writes(), []);
  });

  test("settings saved over a version someone else saved are stale", async () => {
    const recorder = recordingDb({
      "project.findUnique": PROJECT,
      "projectFinancialSettings.findUnique": {
        horizonWeeks: 26,
        period: "WEEKLY",
        projectId: PROJECT.id,
        version: 3,
      },
      "projectFinancialSettings.updateMany": { count: 0 },
    });
    await assert.rejects(
      updateFinancialSettings(
        adminPrincipal(),
        {
          horizonWeeks: 26,
          opening: null,
          period: "WEEKLY",
          projectId: PROJECT.id,
          version: 2,
        },
        recorder.db,
      ),
      DomainStaleVersionError,
    );
  });
});

describe("a material's status moves one step at a time", () => {
  const material = (status: string) => ({
    "material.findUnique": {
      commitmentId: "c1",
      id: "m1",
      projectId: PROJECT.id,
      status,
      version: 0,
    },
    "project.findUnique": PROJECT,
  });

  test("skipping a step is refused", async () => {
    const recorder = recordingDb(material("PENDING"));
    await assert.rejects(
      advanceMaterialStatus(
        adminPrincipal(),
        {
          materialId: "m1",
          projectId: PROJECT.id,
          to: "DELIVERED",
          version: 0,
        },
        recorder.db,
      ),
      DomainTransitionError,
    );
    assert.deepEqual(recorder.writes(), []);
  });

  test("the next step is stamped and audited", async () => {
    const recorder = recordingDb(material("ORDERED"));
    await advanceMaterialStatus(
      adminPrincipal(),
      {
        day: "2026-11-30",
        materialId: "m1",
        projectId: PROJECT.id,
        to: "DELIVERED",
        version: 0,
      },
      recorder.db,
    );
    const [update, audit] = recorder.writes();
    const data = (update.args as { data: Record<string, unknown> }).data;
    assert.equal(data.status, "DELIVERED");
    assert.ok(data.deliveredAt instanceof Date);
    assert.equal(audit.operation, "financialAuditEvent.create");
  });

  test("going back is a correction with a reason, and clears the dates it undoes", async () => {
    const recorder = recordingDb(material("INSTALLED"));
    await assert.rejects(
      correctMaterialStatus(
        adminPrincipal(),
        {
          materialId: "m1",
          projectId: PROJECT.id,
          reason: " ",
          to: "ORDERED",
          version: 0,
        },
        recorder.db,
      ),
      DomainValidationError,
    );
    await correctMaterialStatus(
      adminPrincipal(),
      {
        materialId: "m1",
        projectId: PROJECT.id,
        reason: "Wrong item delivered",
        to: "ORDERED",
        version: 0,
      },
      recorder.db,
    );
    const data = (
      recorder.writes()[0].args as { data: Record<string, unknown> }
    ).data;
    assert.equal(data.status, "ORDERED");
    assert.equal(data.deliveredAt, null);
    assert.equal(data.installedAt, null);
    assert.equal("orderedAt" in data, false);
  });
});
