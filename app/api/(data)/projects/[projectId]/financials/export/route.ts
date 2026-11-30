import { auth } from "@clerk/nextjs/server";
import { FinancialPeriod } from "@prisma/client";
import type { NextRequest } from "next/server";

import { getUserByClerkIdCached } from "@/lib/data/user";
import { getProjectFinanceOverview } from "@/lib/domain/project-finance/overview";
import { userPrincipal } from "@/lib/domain/principal";
import { domainErrorResponse } from "@/lib/http/domain-response";
import prisma from "@/lib/prisma";
import { buildFinancialsWorkbook } from "@/lib/project-finance/financials-workbook";
import { loadExcelJs } from "@/lib/spreadsheet/exceljs-loader";
import {
  errorResponse,
  unauthorizedResponse,
} from "@/utils/validators/response";

// Download a project's financials as a monthly Excel workbook. The same read
// as the Financials section, with monthly periods, so the export and the
// screen give the same numbers; the domain refuses anyone who may not see the
// project's money before it reads a figure (SEC-01).

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ projectId: string }> },
) {
  const { userId } = await auth();
  if (!userId) return unauthorizedResponse();
  const user = await getUserByClerkIdCached(userId);
  if (!user) return unauthorizedResponse();
  const { projectId } = await params;
  const search = request.nextUrl.searchParams;
  const incGst = search.get("gst") === "inc";
  const overheads = search.get("overheads") === "1";

  try {
    const overview = await getProjectFinanceOverview(
      userPrincipal(user),
      { period: FinancialPeriod.MONTHLY, projectId },
      prisma,
    );
    const workbook = await buildFinancialsWorkbook(
      await loadExcelJs(),
      overview,
      { incGst, overheads },
    );
    const safeName =
      overview.projectName
        .replace(/[^\w\- ]+/g, "")
        .trim()
        .slice(0, 60) || "project";
    const filename = `${safeName} financials ${overview.asOf}.xlsx`;
    return new Response(new Uint8Array(workbook), {
      headers: {
        "Cache-Control": "no-store",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Content-Type":
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      },
      status: 200,
    });
  } catch (error) {
    const refusal = domainErrorResponse(error);
    if (refusal) return refusal;
    console.error("Failed to export project financials", error);
    return errorResponse(
      "Unable to build the financials workbook. Please try again.",
      { status: 500 },
    );
  }
}
