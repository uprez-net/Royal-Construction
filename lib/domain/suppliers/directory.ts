import type { Prisma } from "@prisma/client";

import { assertCanManageCompanyFinance } from "../access/projects";
import type { DomainDb } from "../db";
import {
  DomainNotFoundError,
  DomainStaleVersionError,
  DomainValidationError,
} from "../errors";
import { attributionUserId, type DomainPrincipal } from "../principal";
import { recordFinancialAudit } from "../project-finance/audit";

// The supplier directory: the merchants and yards the office buys materials
// from directly. A supplier is who a supplier order goes to, whose terms that
// order's commitment carries, and -- by its addresses -- how an emailed bill
// is recognised as theirs (lib/domain/suppliers/bill-inbox.ts).
//
// Office only, like every other money record: a supplier's terms and the
// bills that arrive from it are commercial.

export type SupplierRecord = {
  readonly id: string;
  readonly name: string;
  readonly abn: string | null;
  readonly email: string | null;
  readonly extraEmails: readonly string[];
  readonly phone: string | null;
  readonly terms: string | null;
  readonly notes: string | null;
  readonly archived: boolean;
  readonly version: number;
  /** Orders placed with it, on every project. */
  readonly orderCount: number;
};

export type SupplierFields = {
  readonly name: string;
  readonly abn?: string | null;
  readonly email?: string | null;
  readonly extraEmails?: readonly string[];
  readonly phone?: string | null;
  readonly terms?: string | null;
  readonly notes?: string | null;
};

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

const address = (value: string) => value.trim().toLowerCase();

function optional(value: string | null | undefined): string | null {
  const text = value?.trim();
  return text ? text : null;
}

/** Trimmed, checked fields; every address lowercased and listed once. */
function cleanFields(fields: SupplierFields) {
  const name = fields.name.trim();
  if (!name) throw new DomainValidationError("Name the supplier.", "name");
  const email = optional(fields.email);
  if (email && !EMAIL.test(email)) {
    throw new DomainValidationError(
      "That email address does not look right.",
      "email",
    );
  }
  const primary = email ? address(email) : null;
  const extras = [
    ...new Set((fields.extraEmails ?? []).map(address).filter(Boolean)),
  ].filter((extra) => extra !== primary);
  const bad = extras.find((extra) => !EMAIL.test(extra));
  if (bad) {
    throw new DomainValidationError(
      `${bad} does not look like an email address.`,
      "extraEmails",
    );
  }
  const abn = optional(fields.abn)?.replace(/\s+/g, "") ?? null;
  if (abn && !/^\d{11}$/.test(abn)) {
    throw new DomainValidationError("An ABN is 11 digits.", "abn");
  }
  return {
    abn,
    email: primary,
    extraEmails: extras,
    name,
    notes: optional(fields.notes),
    phone: optional(fields.phone),
    terms: optional(fields.terms),
  };
}

/**
 * Refuse an address another live supplier already answers from. Sender
 * matching has to name one supplier, or an emailed bill is filed against
 * whichever row came first.
 */
async function assertAddressesFree(
  addresses: readonly string[],
  exceptId: string | null,
  db: DomainDb,
) {
  if (addresses.length === 0) return;
  const others = await db.supplier.findMany({
    select: { email: true, extraEmails: true, id: true, name: true },
    where: {
      archivedAt: null,
      ...(exceptId ? { id: { not: exceptId } } : {}),
    },
  });
  for (const other of others) {
    const theirs = [other.email ?? "", ...other.extraEmails].map(address);
    const clash = addresses.find((mine) => theirs.includes(mine));
    if (clash) {
      throw new DomainValidationError(
        `${clash} is already ${other.name}'s address. One address can belong to one supplier.`,
        "email",
      );
    }
  }
}

function recordOf(
  row: Prisma.SupplierGetPayload<{
    include: { _count: { select: { orders: true } } };
  }>,
): SupplierRecord {
  return {
    abn: row.abn,
    archived: row.archivedAt !== null,
    email: row.email,
    extraEmails: row.extraEmails,
    id: row.id,
    name: row.name,
    notes: row.notes,
    orderCount: row._count.orders,
    phone: row.phone,
    terms: row.terms,
    version: row.version,
  };
}

export async function listSuppliers(
  principal: DomainPrincipal,
  input: { readonly includeArchived?: boolean },
  db: DomainDb,
): Promise<SupplierRecord[]> {
  assertCanManageCompanyFinance(principal);
  const rows = await db.supplier.findMany({
    include: { _count: { select: { orders: true } } },
    orderBy: { name: "asc" },
    where: input.includeArchived ? {} : { archivedAt: null },
  });
  return rows.map(recordOf);
}

export async function createSupplier(
  principal: DomainPrincipal,
  input: SupplierFields,
  db: DomainDb,
): Promise<{ readonly supplierId: string }> {
  assertCanManageCompanyFinance(principal);
  const fields = cleanFields(input);
  await assertAddressesFree(
    [fields.email, ...fields.extraEmails].filter((a): a is string => !!a),
    null,
    db,
  );
  const created = await db.supplier.create({
    data: { ...fields, createdById: attributionUserId(principal) },
  });
  await recordFinancialAudit(
    principal,
    {
      action: "supplier.created",
      after: fields,
      projectId: null,
      recordId: created.id,
      recordType: "SUPPLIER",
    },
    db,
  );
  return { supplierId: created.id };
}

export async function updateSupplier(
  principal: DomainPrincipal,
  input: SupplierFields & {
    readonly supplierId: string;
    readonly version: number;
  },
  db: DomainDb,
): Promise<{ readonly supplierId: string }> {
  assertCanManageCompanyFinance(principal);
  const fields = cleanFields(input);
  const before = await db.supplier.findUnique({
    where: { id: input.supplierId },
  });
  if (!before) throw new DomainNotFoundError("That supplier is not listed.");
  if (before.version !== input.version) {
    throw new DomainStaleVersionError(undefined, input.version, before.version);
  }
  await assertAddressesFree(
    [fields.email, ...fields.extraEmails].filter((a): a is string => !!a),
    before.id,
    db,
  );
  const updated = await db.supplier.updateMany({
    data: { ...fields, version: { increment: 1 } },
    where: { id: before.id, version: input.version },
  });
  if (updated.count !== 1) throw new DomainStaleVersionError();
  await recordFinancialAudit(
    principal,
    {
      action: "supplier.updated",
      after: fields,
      before: {
        abn: before.abn,
        email: before.email,
        extraEmails: before.extraEmails,
        name: before.name,
        notes: before.notes,
        phone: before.phone,
        terms: before.terms,
      },
      projectId: null,
      recordId: before.id,
      recordType: "SUPPLIER",
    },
    db,
  );
  return { supplierId: before.id };
}

/**
 * Archive a supplier: off the pickers, and its addresses no longer file a
 * bill. Its orders and their commitments are untouched.
 */
export async function setSupplierArchived(
  principal: DomainPrincipal,
  input: {
    readonly supplierId: string;
    readonly archived: boolean;
    readonly version: number;
  },
  db: DomainDb,
): Promise<{ readonly supplierId: string }> {
  assertCanManageCompanyFinance(principal);
  const row = await db.supplier.findUnique({ where: { id: input.supplierId } });
  if (!row) throw new DomainNotFoundError("That supplier is not listed.");
  if (input.archived === (row.archivedAt !== null)) {
    return { supplierId: row.id };
  }
  if (!input.archived) {
    await assertAddressesFree(
      [row.email ?? "", ...row.extraEmails].filter(Boolean).map(address),
      row.id,
      db,
    );
  }
  const updated = await db.supplier.updateMany({
    data: {
      archivedAt: input.archived ? new Date() : null,
      version: { increment: 1 },
    },
    where: { id: row.id, version: input.version },
  });
  if (updated.count !== 1) throw new DomainStaleVersionError();
  await recordFinancialAudit(
    principal,
    {
      action: input.archived ? "supplier.archived" : "supplier.restored",
      projectId: null,
      recordId: row.id,
      recordType: "SUPPLIER",
    },
    db,
  );
  return { supplierId: row.id };
}

/**
 * The live supplier an email came from: its primary address or one of its
 * extras, compared trimmed and lowercased. Null when nobody's -- including an
 * address two suppliers share, which names neither.
 */
export async function findSupplierBySender(
  sender: string | null | undefined,
  db: DomainDb,
): Promise<{ readonly id: string; readonly name: string } | null> {
  const from = sender ? address(sender) : "";
  if (!from) return null;
  // As findTradieBySender: a scalar list only matches case-sensitively, so
  // every supplier with extras is read and compared here. A directory of a
  // few dozen rows.
  const candidates = await db.supplier.findMany({
    select: { email: true, extraEmails: true, id: true, name: true },
    where: {
      archivedAt: null,
      OR: [
        { email: { equals: from, mode: "insensitive" } },
        { extraEmails: { isEmpty: false } },
      ],
    },
  });
  const matches = candidates.filter(
    (supplier) =>
      (supplier.email ? address(supplier.email) === from : false)
      || supplier.extraEmails.some((extra) => address(extra) === from),
  );
  return matches.length === 1
    ? { id: matches[0].id, name: matches[0].name }
    : null;
}
