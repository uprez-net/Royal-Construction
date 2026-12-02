import docusign from "docusign-esign";
import type { DocusignConfig } from "./config";
import type { DocusignContext } from "./client";
import type { EnvelopeRecipientRecord } from "./tender-envelope";
import { attachSendAttemptCustomField } from "./envelope-send-attempt";
import { MAX_OWNER_SIGNERS } from "@/lib/offer/workspace-model";

// The Contract is the MBA BC4 licensed form, sent from a DocuSign template
// (created once via scripts/docusign/create-bc4-template.ts) rather than a
// runtime PDF — see contract-template-spec.md for the roles and tab labels.
// Customer-first (issue #98): EVERY contract value is a tab on the OWNER role
// (routingOrder 1, signs first) — derived Tender values + the estimator's BC4
// particulars, all locked/read-only — so the customer sees the complete
// contract on open. Co-owners (`Owner2`..`Owner4`) sign next and the Builder
// counter-signs last. A particular
// the estimator leaves blank stays the template's locked-empty tab (read-only),
// so the customer can't type into a builder field.
export interface ContractTabValue {
  readonly tabLabel: string;
  readonly value: string;
  readonly locked: boolean;
}

export interface ContractOwnerSigner {
  readonly name: string;
  readonly email: string;
  // Audit metadata (ADR 0003) persisted on EnvelopeSignature — the signer's
  // capacity ("Owner"/"Director") and the company they sign for.
  readonly capacity?: string | null;
  readonly entityName?: string | null;
  readonly entityAbn?: string | null;
}

export interface CreateContractEnvelopeArgs {
  readonly context: DocusignContext;
  readonly config: DocusignConfig;
  readonly templateId: string;
  readonly emailSubject: string;
  readonly builder: { readonly name: string; readonly email: string };
  // Ordered customer-side signers, primary first (collectOfferSigners order).
  // The PRIMARY is the template's `Owner` role: it signs the BC4 owner line and
  // carries every data tab. Signer k (k = 2..4) is the template's `Owner{k}`
  // role and signs its own "SIGNED BY THE OWNER(S)" and Acknowledgement of Owner
  // lines with its own link (ADR 0003). N=1 uses the single-owner template.
  readonly owners: readonly ContractOwnerSigner[];
  // All contract data goes on the primary OWNER (issue #98) so the customer sees
  // a complete contract on open. The Builder carries only its signature.
  readonly ownerTextTabs: readonly ContractTabValue[];
  readonly ownerCheckboxTabs: readonly {
    readonly tabLabel: string;
    readonly selected: boolean;
  }[];
  readonly sendAttemptId?: string;
}

export interface CreateContractEnvelopeResult {
  readonly envelopeId: string;
  readonly recipients: readonly EnvelopeRecipientRecord[];
}

// The template role for the signer at `index` (0 = primary).
export function contractOwnerRoleName(index: number): string {
  return index === 0 ? "Owner" : `Owner${index + 1}`;
}

// Routing (ADR 0003). The primary signs first and carries the data; co-owners
// sign next, in parallel, so each opens a contract the primary has completed;
// the Builder counter-signs last. One owner keeps the original Owner 1 /
// Builder 2.
export function contractOwnerRoutingOrder(index: number): number {
  return index === 0 ? 1 : 2;
}

export function contractBuilderRoutingOrder(ownerCount: number): number {
  return ownerCount > 1 ? 3 : 2;
}

// DocuSign silently ignores a templateRoles entry whose roleName the template
// does not have, so sending a co-owner to a template without their role would
// create a live envelope in which that co-owner never gets a link. Read the
// template's roles first and refuse instead. This runs before the create call,
// so any failure here means nothing was sent: it is rethrown as a plain Error,
// which the send treats as a definite rejection and releases its claim.
async function assertTemplateHasOwnerRoles(
  context: DocusignContext,
  templateId: string,
  ownerCount: number,
): Promise<void> {
  let roleNames: Set<string>;
  try {
    const templatesApi = new docusign.TemplatesApi(context.apiClient);
    const recipients = await templatesApi.listRecipients(
      context.accountId,
      templateId,
      {},
    );
    roleNames = new Set(
      (recipients.signers ?? []).map((signer) =>
        (signer.roleName ?? "").toLowerCase(),
      ),
    );
  } catch (error) {
    const status = (error as { response?: { status?: number } }).response
      ?.status;
    throw new Error(
      `Could not read the DocuSign contract template's signer roles${status ? ` (HTTP ${status})` : ""}, so the Contract was not sent. Try again.`,
    );
  }
  const missing = Array.from({ length: ownerCount }, (_, index) =>
    contractOwnerRoleName(index),
  ).filter((role) => !roleNames.has(role.toLowerCase()));
  if (missing.length > 0) {
    throw new Error(
      `The DocuSign contract template for ${ownerCount} signatories has no ${missing.join(", ")} role, so not every owner would get a signing link. Recreate it with scripts/docusign/create-bc4-template-${ownerCount === 2 ? "default" : "multiple"}.ts and update its template id.`,
    );
  }
}

export async function createContractEnvelope(
  args: CreateContractEnvelopeArgs,
): Promise<CreateContractEnvelopeResult> {
  const { context, config, templateId, emailSubject } = args;
  const owners = args.owners;
  const primary = owners[0];
  if (!primary) {
    throw new Error("A contract envelope needs at least one owner signer.");
  }
  // The template has MAX_OWNER_SIGNERS owner roles; the send refuses more before
  // it claims, so this only guards a direct caller.
  if (owners.length > MAX_OWNER_SIGNERS) {
    throw new Error(
      `The BC4 contract has room for ${MAX_OWNER_SIGNERS} owner signatories; this contract has ${owners.length}.`,
    );
  }
  if (owners.length > 1) {
    await assertTemplateHasOwnerRoles(context, templateId, owners.length);
  }

  const textTab = (t: ContractTabValue) => ({
    tabLabel: t.tabLabel,
    value: t.value,
    locked: t.locked ? "true" : "false",
  });
  // Customer-first (issue #98): the primary Owner (routingOrder 1) carries ALL
  // data tabs so the customer opens a complete contract. A recipient always
  // sees its own locked tabs, and later recipients see them once it signs.
  const ownerTabs = {
    textTabs: args.ownerTextTabs.map(textTab),
    checkboxTabs: args.ownerCheckboxTabs.map((c) => ({
      tabLabel: c.tabLabel,
      selected: c.selected ? "true" : "false",
      // Derived contract terms — locked so the customer can't toggle them.
      locked: "true",
    })),
  } as docusign.Tabs;

  // recipientIds follow the template: Builder 1, Owner 2, Owner{k} k+1. An
  // Owner{k} role the template has but no signer fills (three owners on the
  // four-slot template) is left out here, and DocuSign drops an unfilled role.
  const templateRoles: docusign.TemplateRole[] = [
    {
      roleName: "Builder",
      name: args.builder.name,
      email: args.builder.email,
      routingOrder: String(contractBuilderRoutingOrder(owners.length)),
    },
    ...owners.map<docusign.TemplateRole>((signer, index) => ({
      roleName: contractOwnerRoleName(index),
      name: signer.name,
      email: signer.email,
      routingOrder: String(contractOwnerRoutingOrder(index)),
      ...(index === 0 ? { tabs: ownerTabs } : {}),
    })),
  ];

  const envelopeDefinition: docusign.EnvelopeDefinition = {
    templateId,
    emailSubject: emailSubject.slice(0, 100),
    templateRoles,
    status: "sent",
  };

  if (args.sendAttemptId) {
    attachSendAttemptCustomField(envelopeDefinition, args.sendAttemptId);
  }

  if (config.connectWebhookUrl) {
    envelopeDefinition.eventNotification = {
      url: config.connectWebhookUrl,
      loggingEnabled: "true",
      requireAcknowledgment: "true",
      includeHMAC: "true",
      deliveryMode: "SIM",
      events: [
        "envelope-sent",
        "envelope-delivered",
        "envelope-completed",
        "envelope-declined",
        "envelope-voided",
        "recipient-completed",
        "recipient-declined",
      ],
      eventData: {
        version: "restv2.1",
        format: "json",
        includeData: ["recipients"],
      },
    } as docusign.EventNotification;
  }

  const envelopesApi = new docusign.EnvelopesApi(context.apiClient);
  const result = await envelopesApi.createEnvelope(context.accountId, {
    envelopeDefinition,
  });
  if (!result.envelopeId) {
    throw new Error("DocuSign did not return an envelope id.");
  }

  // Read the actual recipients back and map our capacity/entity onto them by
  // roleName (Builder / Owner / Owner{k}), so the recorded recipientId is the
  // one the Connect webhook reports and per-signer status lands on the right
  // EnvelopeSignature.
  const recipients: EnvelopeRecipientRecord[] = [];
  try {
    const list = await envelopesApi.listRecipients(
      context.accountId,
      result.envelopeId,
      {},
    );
    const builderEmail = args.builder.email.trim().toLowerCase();
    for (const signer of list.signers ?? []) {
      const roleName = (signer.roleName ?? "").toLowerCase();
      const signerEmail = (signer.email ?? "").trim().toLowerCase();
      const coOwner = /^owner(\d+)$/.exec(roleName);
      let role: "BUILDER" | "CUSTOMER" = "CUSTOMER";
      let source: ContractOwnerSigner | undefined;
      if (roleName === "builder") {
        role = "BUILDER";
      } else if (roleName === "owner") {
        source = owners[0];
      } else if (coOwner) {
        source = owners[Number(coOwner[1]) - 1];
      } else {
        // No/unknown roleName: classify by EMAIL rather than defaulting everyone
        // to CUSTOMER, which recorded the builder as a customer signer and
        // corrupted the party audit trail (PR #124 review). Owner emails are
        // unique per signer (collectOwnerIssues enforces it), so this is exact.
        if (signerEmail && signerEmail === builderEmail) {
          role = "BUILDER";
        } else {
          source = owners.find(
            (owner) => owner.email.trim().toLowerCase() === signerEmail,
          );
        }
      }
      recipients.push({
        role,
        name: signer.name ?? source?.name ?? "",
        email: signer.email ?? source?.email ?? "",
        routingOrder: Number(
          signer.routingOrder
            ?? (role === "BUILDER"
              ? contractBuilderRoutingOrder(owners.length)
              : 1),
        ),
        recipientId: signer.recipientId ?? "",
        capacity: source?.capacity ?? null,
        entityName: source?.entityName ?? null,
        entityAbn: source?.entityAbn ?? null,
      });
    }
  } catch {
    // Non-fatal: the Connect webhook can still match recipients by email.
  }
  // Defensive: record any INTENDED signer the readback did not return, so no
  // signer is lost from the audit trail. This must handle a PARTIAL list, not
  // just a completely empty one (PR #124 review).
  //
  // The template's recipientIds (Builder 1, Owner 2, Owner{k} k+1) are only
  // trusted when nothing was read back at all: a partial readback means the
  // numbering is already not what we assumed, and a guessed id could make the
  // Connect webhook (which matches by id first) update the WRONG
  // EnvelopeSignature (codex #3). An empty id (→ persisted as null) makes the
  // webhook fall back to email matching, which is unique per signer (codex #2).
  const readbackWasEmpty = recipients.length === 0;
  const deterministicId = (fallback: string) =>
    readbackWasEmpty ? fallback : "";
  const recorded = new Set(
    recipients.map((recipient) => recipient.email.trim().toLowerCase()),
  );
  if (!recorded.has(args.builder.email.trim().toLowerCase())) {
    recipients.push({
      role: "BUILDER",
      name: args.builder.name,
      email: args.builder.email,
      routingOrder: contractBuilderRoutingOrder(owners.length),
      recipientId: deterministicId("1"),
      capacity: null,
      entityName: null,
      entityAbn: null,
    });
  }
  owners.forEach((signer, index) => {
    if (recorded.has(signer.email.trim().toLowerCase())) {
      return;
    }
    recipients.push({
      role: "CUSTOMER",
      name: signer.name,
      email: signer.email,
      routingOrder: contractOwnerRoutingOrder(index),
      recipientId: deterministicId(String(index + 2)),
      capacity: signer.capacity ?? null,
      entityName: signer.entityName ?? null,
      entityAbn: signer.entityAbn ?? null,
    });
  });

  return { envelopeId: result.envelopeId, recipients };
}
