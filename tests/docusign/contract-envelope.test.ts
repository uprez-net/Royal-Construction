import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
  createContractEnvelope,
  type ContractOwnerSigner,
} from "@/lib/docusign/contract-envelope";
import type { DocusignConfig } from "@/lib/docusign/config";
import type { DocusignContext } from "@/lib/docusign/client";

// Every DocuSign SDK call ends in apiClient.callApi(path, method, pathParams,
// queryParams, headers, form, body, ...), so a fake client sees exactly what
// would be sent and answers as DocuSign would.
type Call = { path: string; method: string; body: unknown };

function fakeContext(answers: {
  templateRoles?: readonly string[];
  templateRead?: () => never;
  envelopeSigners?: readonly Record<string, string>[];
}) {
  const calls: Call[] = [];
  const callApi = async (
    path: string,
    method: string,
    _pathParams: unknown,
    _query: unknown,
    _headers: unknown,
    _form: unknown,
    body: unknown,
  ) => {
    calls.push({ path, method: method.toUpperCase(), body });
    if (path.includes("/templates/") && path.endsWith("/recipients")) {
      if (answers.templateRead) answers.templateRead();
      return {
        signers: (answers.templateRoles ?? []).map((roleName) => ({
          roleName,
        })),
      };
    }
    if (path.endsWith("/envelopes") && method.toUpperCase() === "POST") {
      return { envelopeId: "env-1" };
    }
    if (path.includes("/envelopes/") && path.endsWith("/recipients")) {
      return { signers: answers.envelopeSigners ?? [] };
    }
    throw new Error(`unexpected call ${method} ${path}`);
  };
  const context = {
    apiClient: { callApi },
    accountId: "acc-1",
  } as unknown as DocusignContext;
  return { context, calls };
}

const config = { connectWebhookUrl: null } as unknown as DocusignConfig;

function owners(count: number): ContractOwnerSigner[] {
  return Array.from({ length: count }, (_, i) => ({
    name: `Owner ${i + 1}`,
    email: `owner${i + 1}@example.com`,
    capacity: "Owner",
    entityName: null,
    entityAbn: null,
  }));
}

function send(context: DocusignContext, signers: ContractOwnerSigner[]) {
  return createContractEnvelope({
    context,
    config,
    templateId: "tpl-1",
    emailSubject: "Residential Building Contract (BC4) — RC-1-R1",
    builder: { name: "Builder", email: "builder@example.com" },
    owners: signers,
    ownerTextTabs: [
      { tabLabel: "contractPrice", value: "$1.00", locked: true },
    ],
    ownerCheckboxTabs: [{ tabLabel: "gstInclusive", selected: true }],
  });
}

function sentRoles(calls: Call[]) {
  const create = calls.find(
    (c) => c.method === "POST" && c.path.endsWith("/envelopes"),
  );
  assert.ok(create, "an envelope was created");
  return create.body as {
    templateRoles: {
      roleName: string;
      email: string;
      routingOrder: string;
      tabs?: unknown;
    }[];
    compositeTemplates?: unknown;
  };
}

describe("createContractEnvelope — every owner signs as their own role", () => {
  test("two owners: the co-owner is Owner2 with their own link, after the primary", async () => {
    const { context, calls } = fakeContext({
      templateRoles: ["Builder", "Owner", "Owner2"],
    });
    await send(context, owners(2));

    const body = sentRoles(calls);
    assert.equal(body.compositeTemplates, undefined, "no annexure layer");
    const byRole = new Map(body.templateRoles.map((r) => [r.roleName, r]));
    assert.equal(byRole.get("Owner")?.email, "owner1@example.com");
    assert.equal(byRole.get("Owner2")?.email, "owner2@example.com");
    assert.equal(byRole.get("Owner")?.routingOrder, "1");
    assert.equal(byRole.get("Owner2")?.routingOrder, "2");
    assert.equal(byRole.get("Builder")?.routingOrder, "3");
    // The contract data rides on the primary only.
    assert.ok(byRole.get("Owner")?.tabs);
    assert.equal(byRole.get("Owner2")?.tabs, undefined);
  });

  test("one owner keeps the original Owner 1 / Builder 2 routing and skips the template read", async () => {
    const { context, calls } = fakeContext({});
    await send(context, owners(1));

    const body = sentRoles(calls);
    assert.deepEqual(
      body.templateRoles.map((r) => [r.roleName, r.routingOrder]),
      [
        ["Builder", "2"],
        ["Owner", "1"],
      ],
    );
    assert.ok(!calls.some((c) => c.path.includes("/templates/")));
  });

  test("three owners on the four-slot template fill Owner, Owner2 and Owner3 only", async () => {
    const { context, calls } = fakeContext({
      templateRoles: ["Builder", "Owner", "Owner2", "Owner3", "Owner4"],
    });
    await send(context, owners(3));
    assert.deepEqual(
      sentRoles(calls)
        .templateRoles.map((r) => r.roleName)
        .sort(),
      ["Builder", "Owner", "Owner2", "Owner3"],
    );
  });

  test("a template without the co-owner's role is refused before anything is sent", async () => {
    // The pre-fix two-owner template: every signature box on the one Owner role.
    const { context, calls } = fakeContext({
      templateRoles: ["Builder", "Owner"],
    });
    await assert.rejects(send(context, owners(2)), /no Owner2 role/);
    assert.ok(
      !calls.some((c) => c.method === "POST"),
      "no envelope was created",
    );
  });

  test("a failed template read is a definite refusal, not an unknown send outcome", async () => {
    const { context, calls } = fakeContext({
      templateRead: () => {
        throw Object.assign(new Error("Request failed"), {
          response: { status: 503 },
        });
      },
    });
    const error = await send(context, owners(2)).catch((e: unknown) => e);
    assert.ok(error instanceof Error);
    // No `response` and no timeout wording, so resolveEnvelopeCreateError
    // treats it as a rejection and releases the send claim.
    assert.equal((error as { response?: unknown }).response, undefined);
    assert.doesNotMatch(error.message, /timeout|network error|socket hang up/i);
    assert.ok(!calls.some((c) => c.method === "POST"));
  });

  test("more owners than the template's four slots is refused", async () => {
    const { context, calls } = fakeContext({});
    await assert.rejects(send(context, owners(5)), /room for 4/);
    assert.equal(calls.length, 0);
  });

  test("the read-back maps Owner{k} to signer k's capacity and entity", async () => {
    const signers = owners(2);
    signers[1] = {
      ...signers[1],
      capacity: "Director",
      entityName: "Acme Pty Ltd",
      entityAbn: "123",
    };
    const { context } = fakeContext({
      templateRoles: ["Builder", "Owner", "Owner2"],
      envelopeSigners: [
        {
          roleName: "Builder",
          name: "Builder",
          email: "builder@example.com",
          recipientId: "1",
          routingOrder: "3",
        },
        {
          roleName: "Owner",
          name: "Owner 1",
          email: "owner1@example.com",
          recipientId: "2",
          routingOrder: "1",
        },
        {
          roleName: "Owner2",
          name: "Owner 2",
          email: "owner2@example.com",
          recipientId: "3",
          routingOrder: "2",
        },
      ],
    });
    const result = await send(context, signers);
    const coOwner = result.recipients.find((r) => r.recipientId === "3");
    assert.equal(coOwner?.role, "CUSTOMER");
    assert.equal(coOwner?.entityName, "Acme Pty Ltd");
    assert.equal(coOwner?.routingOrder, 2);
    assert.equal(result.recipients.length, 3);
  });
});
