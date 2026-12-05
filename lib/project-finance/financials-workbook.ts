import type { Workbook, Worksheet } from "exceljs";

import type { CashGroup } from "@/lib/domain/project-finance/cash-model";
import type { ProjectFinanceOverview } from "@/lib/domain/project-finance/overview";

// The Financials section as a workbook: the monthly cash flow exactly as the
// screen builds it, and the records every figure is traced to (SUM-06), so an
// accountant can check a total without the app. Built from one overview read,
// so every sheet agrees with every other (CALC-02).

type ExcelJs = { readonly Workbook: new () => Workbook };

const MONEY = "#,##0.00;[Red]-#,##0.00";
const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

const GROUP_LABELS: Record<CashGroup, string> = {
  CLIENT: "Cash in: client claims and variations",
  MATERIALS: "Cash out: supplier orders",
  OVERHEAD: "Cash out: company overheads (allocated)",
  PROJECT: "Cash out: project costs",
  TAX: "GST to or from the ATO (BAS, allocated)",
  TRADE: "Cash out: trades",
};
const GROUP_ORDER: readonly CashGroup[] = [
  "CLIENT",
  "TRADE",
  "MATERIALS",
  "PROJECT",
  "OVERHEAD",
  "TAX",
];

const dollars = (cents: number | null | undefined) =>
  cents === null || cents === undefined ? null : cents / 100;

function columnTitle(
  column: ProjectFinanceOverview["cash"]["grid"]["columns"][number],
): string {
  if (column.kind === "EARLIER") return "Earlier";
  if (column.kind === "LATER") return "Later";
  const [year, month, day] = column.start!.split("-").map(Number);
  return column.end
    && column.end.slice(0, 7) === column.start!.slice(0, 7)
    && day === 1
    ? `${MONTHS[month - 1]} ${year}`
    : `w/c ${day} ${MONTHS[month - 1]} ${year}`;
}

function header(sheet: Worksheet, titles: readonly string[]) {
  const row = sheet.addRow(titles);
  row.font = { bold: true };
  sheet.views = [{ state: "frozen", ySplit: row.number }];
}

function money(sheet: Worksheet, columns: readonly number[]) {
  for (const column of columns) sheet.getColumn(column).numFmt = MONEY;
}

export type FinancialsWorkbookOptions = {
  /** Cash figures inc GST (the tax each source states) rather than ex GST. */
  readonly incGst: boolean;
  /** Company overheads shared in, as the screen's switch does. */
  readonly overheads: boolean;
};

export async function buildFinancialsWorkbook(
  excel: ExcelJs,
  overview: ProjectFinanceOverview,
  options: FinancialsWorkbookOptions,
): Promise<Buffer> {
  const workbook = new excel.Workbook();
  workbook.created = new Date(overview.generatedAt);
  const withOverheads = options.overheads ? overview.cash.withOverheads : null;
  const grid = withOverheads?.grid ?? overview.cash.grid;
  const events = withOverheads
    ? [...overview.cash.events, ...withOverheads.events]
    : overview.cash.events;
  const lowest = withOverheads?.lowest ?? overview.kpis.lowest;
  const basis = options.incGst ? "inc GST" : "ex GST";
  const { kpis } = overview;

  // ---- summary ------------------------------------------------------------
  const summary = workbook.addWorksheet("Summary");
  summary.columns = [{ width: 42 }, { width: 22 }, { width: 70 }];
  const facts: [string, string | number | null, string?][] = [
    ["Project", overview.projectName],
    ["As of", overview.asOf, `Generated ${overview.generatedAt}`],
    ["Currency", overview.currencyCode],
    [
      "Cash flow figures",
      basis,
      options.incGst
        ? "Inc GST uses the tax each claim, quote and bill states; amounts with no stated tax are counted with none."
        : "",
    ],
    [
      "Company overheads",
      withOverheads ? "Included" : "Not included",
      overview.company.overheads.configured
        ? "Shared each month across projects under construction by contract value."
        : "No overhead pool is set under Admin, Company finance.",
    ],
    [
      "BAS timing",
      overview.company.bas ? "Shown" : "Not shown",
      overview.company.bas
        ? `${overview.company.bas.cycle}, ${overview.company.bas.basis} basis, ${overview.company.bas.dueRule} due dates. Inc GST figures only.`
        : "Not set under Admin, Company finance.",
    ],
    ["Contract value (ex GST)", dollars(kpis.contract.exCents)],
    [
      "Committed cost (ex GST)",
      dollars(kpis.committed.agreedCents),
      `${kpis.committed.count} commitments`,
    ],
    [
      "Forecast profit (ex GST)",
      dollars(kpis.profit.profitCents),
      "Before company overheads",
    ],
    ...(kpis.profit.afterOverheadsCents !== null
      ? ([
          [
            "Forecast profit after overheads (ex GST)",
            dollars(kpis.profit.afterOverheadsCents),
            `Less ${(kpis.profit.overheadCents ?? 0) / 100} of overheads allocated`,
          ],
        ] as [string, number | null, string][])
      : []),
    [
      kpis.cashToday.kind === "BANK"
        ? "Project cash today"
        : "Net cash to date",
      dollars(kpis.cashToday.cents),
      kpis.cashToday.kind === "BANK"
        ? `From the opening balance on ${kpis.cashToday.opening?.day}`
        : "No opening bank balance is recorded: net project cash flow",
    ],
  ];
  const low = options.incGst ? lowest.inc : lowest.ex;
  if (low) {
    facts.push([
      `Lowest point ahead (${basis})`,
      dollars(low.cents),
      `${columnTitle(grid.columns[low.column])}${low.fundingGapCents ? `; funding gap ${low.fundingGapCents / 100}` : ""}`,
    ]);
  }
  for (const [label, value, note] of facts) {
    const row = summary.addRow([label, value, note ?? ""]);
    row.getCell(1).font = { bold: true };
    if (typeof value === "number") row.getCell(2).numFmt = MONEY;
  }

  // ---- cash flow ------------------------------------------------------------
  const cash = workbook.addWorksheet(
    grid.period === "MONTHLY" ? "Cash flow (monthly)" : "Cash flow",
  );
  const titles = grid.columns.map(columnTitle);
  header(cash, ["Row", ...titles, "Total"]);
  cash.getColumn(1).width = 46;
  for (let index = 2; index <= titles.length + 2; index += 1) {
    cash.getColumn(index).width = 14;
  }
  money(cash, titles.map((_, index) => index + 2).concat(titles.length + 2));
  const pick = (cell: { exCents: number; incCents: number } | null) =>
    cell ? (options.incGst ? cell.incCents : cell.exCents) / 100 : null;
  for (const group of GROUP_ORDER) {
    if (group === "TAX" && !options.incGst) continue;
    const rows = grid.rows.filter((row) => row.group === group);
    if (rows.length === 0) continue;
    const heading = cash.addRow([GROUP_LABELS[group]]);
    heading.font = { bold: true, italic: true };
    for (const row of rows) {
      cash.addRow([
        `  ${row.label}`,
        ...row.cells.map(pick),
        (options.incGst ? row.totalInc : row.totalEx) / 100,
      ]);
    }
  }
  const totalRow = (
    label: string,
    value: (t: (typeof grid.totals)[number]) => number | null,
  ) => {
    const row = cash.addRow([
      label,
      ...grid.totals.map((t) => {
        const v = value(t);
        return v === null ? null : v / 100;
      }),
    ]);
    row.font = { bold: true };
  };
  cash.addRow([]);
  totalRow("Cash in", (t) => (options.incGst ? t.inInc : t.inEx));
  totalRow("Cash out", (t) => (options.incGst ? t.outInc : t.outEx));
  totalRow("Net movement", (t) => (options.incGst ? t.netInc : t.netEx));
  totalRow(
    kpis.cashToday.kind === "BANK"
      ? "Running bank balance"
      : "Running net cash",
    (t) => (options.incGst ? t.balanceInc : t.balanceEx),
  );

  // ---- events ---------------------------------------------------------------
  const sheet = workbook.addWorksheet("Cash events");
  header(sheet, [
    "Day",
    "Originally due",
    "Group",
    "Line",
    "Event",
    "Status",
    "Actual",
    "Ex GST",
    "GST",
    "Inc GST",
    "Source",
    "Source id",
    "Note",
  ]);
  [12, 14, 30, 40, 44, 12, 8, 14, 12, 14, 16, 38, 80].forEach((width, i) => {
    sheet.getColumn(i + 1).width = width;
  });
  money(sheet, [8, 9, 10]);
  const rowLabel = new Map(grid.rows.map((row) => [row.key, row.label]));
  for (const event of [...events].sort((a, b) => a.day.localeCompare(b.day))) {
    const sign = event.direction === "IN" ? 1 : -1;
    sheet.addRow([
      event.day,
      event.originalDay ?? "",
      GROUP_LABELS[event.group],
      rowLabel.get(event.rowKey) ?? "",
      event.label,
      event.status,
      event.actual ? "Yes" : "No",
      (sign * event.exCents) / 100,
      event.taxCents === null ? "not stated" : (sign * event.taxCents) / 100,
      (sign * (event.exCents + (event.taxCents ?? 0))) / 100,
      event.source.type,
      event.source.id,
      event.assumption ?? "",
    ]);
  }

  // ---- commitments ------------------------------------------------------------
  const commitments = workbook.addWorksheet("Commitments");
  header(commitments, [
    "Commitment",
    "Kind",
    "Supply mode",
    "Estimated ex GST",
    "Agreed ex GST",
    "Billed ex GST",
    "Withheld ex GST",
    "Paid inc GST",
    "Last payment",
    "Left to bill",
    "Earned",
    "Next cash out",
    "Flags",
  ]);
  [44, 14, 18, 14, 14, 14, 14, 14, 14, 14, 14, 14, 60].forEach((width, i) => {
    commitments.getColumn(i + 1).width = width;
  });
  money(commitments, [4, 5, 6, 7, 8, 10, 11]);
  for (const c of overview.commitments) {
    const f = c.figures;
    commitments.addRow([
      c.label,
      c.kind,
      c.supplyMode ?? "Not set",
      c.estimate ? c.estimate.cents / 100 : "",
      f.agreedCents / 100,
      f.billedCents / 100,
      c.bills.reduce((t, b) => t + b.withheldCents, 0) / 100,
      f.paidCents / 100,
      c.lastPaidDay ?? "",
      f.leftToBillCents / 100,
      f.earnedCents / 100,
      f.nextCashOut ? f.nextCashOut.day : "",
      f.flags.map((flag) => flag.label).join("; "),
    ]);
  }

  // ---- bills ----------------------------------------------------------------
  const bills = workbook.addWorksheet("Bills");
  header(bills, [
    "Commitment",
    "Invoice",
    "Issued",
    "Due",
    "Invoiced ex GST",
    "Withheld ex GST",
    "Approved ex GST",
    "Approved GST",
    "Paid inc GST",
    "Paid on",
    "Source",
    "Withheld because",
  ]);
  [40, 16, 12, 12, 14, 14, 14, 12, 14, 12, 10, 50].forEach((width, i) => {
    bills.getColumn(i + 1).width = width;
  });
  money(bills, [5, 6, 7, 8, 9]);
  for (const c of overview.commitments) {
    for (const b of c.bills) {
      bills.addRow([
        c.label,
        b.invoiceNumber ?? "",
        b.issuedDay,
        b.dueDay ?? "",
        b.invoicedSubTotalCents / 100,
        b.withheldCents / 100,
        b.subTotalCents / 100,
        b.taxCents / 100,
        b.paidCents / 100,
        b.paidDay ?? "",
        b.source,
        b.withheldReason ?? "",
      ]);
    }
  }
  if (overview.bills.inbox.length > 0) {
    bills.addRow([]);
    bills.addRow(["Waiting in the inbox (counted nowhere)"]).font = {
      bold: true,
    };
    for (const item of overview.bills.inbox) {
      bills.addRow([
        item.fromName,
        item.fields.invoiceNumber ?? "",
        item.fields.issuedDate ?? "",
        item.fields.dueDate ?? "",
        dollars(item.fields.subTotalCents),
        null,
        null,
        null,
        null,
        "",
        item.status,
        "",
      ]);
    }
  }

  // ---- claims -----------------------------------------------------------------
  const claims = workbook.addWorksheet("Client claims");
  header(claims, [
    "Stage",
    "%",
    "Ex GST",
    "GST",
    "From the contract",
    "Expected credit",
    "Counted",
    "Forecast completion",
    "Claim",
    "Claim due",
    "Credited inc GST",
    "Credits due inc GST",
  ]);
  [22, 8, 14, 12, 16, 16, 24, 18, 14, 12, 16, 16].forEach((width, i) => {
    claims.getColumn(i + 1).width = width;
  });
  money(claims, [3, 4, 11, 12]);
  for (const stage of overview.contract.stages) {
    claims.addRow([
      stage.label,
      stage.percentage ?? "",
      dollars(stage.exCents),
      dollars(stage.taxCents),
      stage.fromContract ? "Yes" : "Standard schedule",
      stage.expected.day,
      stage.expected.rule,
      stage.forecast.completedOn ?? stage.forecast.forecastCompletion,
      stage.claim?.invoiceNumber ?? "",
      stage.claim?.dueDay ?? "",
      stage.receivedCents / 100,
      stage.upcomingCents / 100,
    ]);
  }

  // ---- checks -----------------------------------------------------------------
  const checks = workbook.addWorksheet("Integrity checks");
  header(checks, ["Check", "OK", "Amount", "Detail"]);
  [60, 6, 14, 90].forEach((width, i) => {
    checks.getColumn(i + 1).width = width;
  });
  money(checks, [3]);
  for (const check of overview.integrity) {
    checks.addRow([
      check.label,
      check.ok ? "Yes" : "No",
      dollars(check.cents),
      check.detail,
    ]);
  }

  return Buffer.from(await workbook.xlsx.writeBuffer());
}
