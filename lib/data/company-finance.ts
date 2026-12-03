import "server-only";

import { currentPrincipal } from "@/lib/data/current-principal";
import {
  readCompanyFinanceSettings,
  type CompanyFinanceSettingsRecord,
} from "@/lib/domain/project-finance/company-finance";
import {
  listSuppliers,
  type SupplierRecord,
} from "@/lib/domain/suppliers/directory";
import prisma from "@/lib/prisma";

// Reads for Admin → Suppliers and Admin → Company finance. Uncached: an admin
// page shows what was just saved, and these are small.

export async function getSuppliersForAdmin(): Promise<SupplierRecord[]> {
  return listSuppliers(
    await currentPrincipal(),
    { includeArchived: true },
    prisma,
  );
}

export async function getCompanyFinanceSettings(): Promise<CompanyFinanceSettingsRecord> {
  return readCompanyFinanceSettings(await currentPrincipal(), prisma);
}
