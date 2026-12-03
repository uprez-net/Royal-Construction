import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { connection } from "next/server";

import { SuppliersAdmin } from "@/components/admin/suppliers-admin";
import { PageHeader } from "@/components/common/page-header";
import { requireAdminUser } from "@/lib/auth/require-admin";
import { getSuppliersForAdmin } from "@/lib/data/company-finance";

export const metadata: Metadata = {
  title: "Suppliers",
  description:
    "The merchants materials are ordered from, and the addresses their bills come from.",
};

export default async function SuppliersPage() {
  // Live rows with their order counts; never prerendered.
  await connection();
  const guard = await requireAdminUser();
  if (!guard.ok) redirect("/dashboard");
  const suppliers = await getSuppliersForAdmin();

  return (
    <div className="space-y-6">
      <PageHeader
        title="Suppliers"
        headingLevel="h1"
        description="The merchants and yards the office orders materials from directly. Orders are raised from a project's Materials and emailed to the supplier with an order number; a bill emailed from any of a supplier's addresses that quotes it lands in that project's Bills inbox. Archiving takes a supplier off the pickers and stops its bills being filed; its orders are kept."
      />
      <SuppliersAdmin suppliers={suppliers} />
    </div>
  );
}
