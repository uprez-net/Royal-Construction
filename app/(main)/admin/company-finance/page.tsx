import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { connection } from "next/server";

import { CompanyFinanceAdmin } from "@/components/admin/company-finance-admin";
import { PageHeader } from "@/components/common/page-header";
import { requireAdminUser } from "@/lib/auth/require-admin";
import { getCompanyFinanceSettings } from "@/lib/data/company-finance";

export const metadata: Metadata = {
  title: "Company finance",
  description:
    "The monthly overheads shared onto projects, and when GST reaches the ATO.",
};

export default async function CompanyFinancePage() {
  await connection();
  const guard = await requireAdminUser();
  if (!guard.ok) redirect("/dashboard");
  const settings = await getCompanyFinanceSettings();

  return (
    <div className="space-y-6">
      <PageHeader
        title="Company finance"
        headingLevel="h1"
        description="Company-wide figures every project's Financials reads: the monthly overheads shared onto each job, and the BAS rule for when its GST reaches the ATO. Both stay off until they are set here."
      />
      <CompanyFinanceAdmin settings={settings} />
    </div>
  );
}
