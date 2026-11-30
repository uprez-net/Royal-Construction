"use server";

import { revalidateTag } from "next/cache";
import type { z } from "zod";

import { requireAdminUser } from "@/lib/auth/require-admin";
import { DomainValidationError } from "@/lib/domain/errors";
import { findUserById } from "@/lib/domain/identity/users";
import { userPrincipal, type UserPrincipal } from "@/lib/domain/principal";
import {
  removeOverheadRate,
  setOverheadRate,
  updateBasSettings,
} from "@/lib/domain/project-finance/company-finance";
import {
  createSupplier,
  setSupplierArchived,
  updateSupplier,
} from "@/lib/domain/suppliers/directory";
import {
  domainActionFailure,
  type DomainActionFailure,
} from "@/lib/http/domain-response";
import prisma from "@/lib/prisma";
import { CACHE_PROFILES } from "@/types/cache";
import {
  archiveSupplierSchema,
  basSettingsSchema,
  createSupplierSchema,
  overheadRateSchema,
  removeOverheadRateSchema,
  updateSupplierSchema,
} from "@/utils/validators/project-finance";

// Admin → Suppliers and Admin → Company finance. The rules -- who may, what a
// supplier's addresses may be, how a rate replaces another -- are the
// domain's (lib/domain/suppliers, lib/domain/project-finance/company-finance).
// These authenticate, parse, call it, and drop the cached project pages,
// whose figures a supplier's terms, the overhead pool and BAS all move.
//
// Each checks for an admin itself: a Server Action posts to whatever page it
// was called from, so the /admin route guard does not cover it.

export type CompanyFinanceActionResult =
  | { readonly ok: true }
  | DomainActionFailure
  | { readonly ok: false; readonly error: string };

async function adminPrincipal(): Promise<
  UserPrincipal | { readonly ok: false; readonly error: string }
> {
  const access = await requireAdminUser();
  if (!access.ok) return { error: access.error, ok: false };
  const user = await findUserById(access.userId, prisma);
  if (!user) {
    return {
      error: "Could not verify your permissions. Try again.",
      ok: false,
    };
  }
  return userPrincipal(user);
}

function parse<S extends z.ZodType>(schema: S, raw: unknown): z.output<S> {
  const result = schema.safeParse(raw);
  if (!result.success) {
    throw new DomainValidationError(
      result.error.issues[0]?.message ?? "Some details are missing.",
    );
  }
  return result.data;
}

async function run(
  write: (principal: UserPrincipal) => Promise<unknown>,
  failure: string,
): Promise<CompanyFinanceActionResult> {
  const principal = await adminPrincipal();
  if ("ok" in principal) return principal;
  try {
    await write(principal);
    revalidateTag("projects", CACHE_PROFILES.MEDIUM);
    return { ok: true };
  } catch (error) {
    const refused = domainActionFailure(error);
    if (refused) return refused;
    console.error(failure, error);
    return { error: failure, ok: false };
  }
}

export async function createSupplierAction(raw: unknown) {
  return run(
    (principal) =>
      createSupplier(principal, parse(createSupplierSchema, raw), prisma),
    "The supplier could not be saved. Try again.",
  );
}

export async function updateSupplierAction(raw: unknown) {
  return run(
    (principal) =>
      updateSupplier(principal, parse(updateSupplierSchema, raw), prisma),
    "The supplier could not be saved. Try again.",
  );
}

export async function setSupplierArchivedAction(raw: unknown) {
  return run(
    (principal) =>
      setSupplierArchived(principal, parse(archiveSupplierSchema, raw), prisma),
    "The supplier could not be changed. Try again.",
  );
}

export async function updateBasSettingsAction(raw: unknown) {
  return run(
    (principal) =>
      prisma.$transaction((tx) =>
        updateBasSettings(principal, parse(basSettingsSchema, raw), tx),
      ),
    "The BAS settings could not be saved. Try again.",
  );
}

export async function setOverheadRateAction(raw: unknown) {
  return run(
    (principal) =>
      prisma.$transaction((tx) =>
        setOverheadRate(principal, parse(overheadRateSchema, raw), tx),
      ),
    "The overhead figure could not be saved. Try again.",
  );
}

export async function removeOverheadRateAction(raw: unknown) {
  return run(
    (principal) =>
      prisma.$transaction((tx) =>
        removeOverheadRate(principal, parse(removeOverheadRateSchema, raw), tx),
      ),
    "The overhead figure could not be removed. Try again.",
  );
}
