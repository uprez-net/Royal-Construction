import { BasAccountingBasis, BasCycle, BasDueRule } from "@prisma/client";

import { assertCanManageCompanyFinance } from "../access/projects";
import type { DomainDb } from "../db";
import {
  DomainNotFoundError,
  DomainStaleVersionError,
  DomainValidationError,
} from "../errors";
import { attributionUserId, type DomainPrincipal } from "../principal";
import { toCents, type Cents } from "../tradies/billing-rules";
import { recordFinancialAudit } from "./audit";
import type { BasSettings } from "./bas";
import type { DayKey } from "./calendar";
import type {
  MonthKey,
  OverheadProjectInput,
  OverheadRateInput,
} from "./overheads";
import { decimal, requireCents, requireText } from "./shared";

// Company-wide finance settings (Admin, Company finance): the monthly
// overhead pool every project's share is taken from (CF-11), and the BAS rule
// that dates a project's GST to the ATO (CF-10). Both start unset, and until
// they are set the Financials section says so instead of guessing.

const SETTINGS_ID = "company";

export type CompanyFinanceSettingsRecord = {
  readonly bas: BasSettings & { readonly enabled: boolean };
  readonly version: number;
  readonly rates: readonly (OverheadRateInput & {
    readonly id: string;
    readonly updatedAt: string;
  })[];
};

const monthDate = (month: MonthKey) => new Date(`${month}-01T00:00:00.000Z`);
const monthKeyOf = (date: Date): MonthKey => date.toISOString().slice(0, 7);

function requireMonth(month: string): MonthKey {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
    throw new DomainValidationError("Choose a month.", "month");
  }
  return month;
}

async function readRates(db: DomainDb) {
  const rows = await db.companyOverheadRate.findMany({
    orderBy: { effectiveFrom: "asc" },
  });
  return rows.map((row) => ({
    fromMonth: monthKeyOf(row.effectiveFrom),
    id: row.id,
    monthlyCents: toCents(row.monthlyAmount),
    source: row.source,
    updatedAt: row.updatedAt.toISOString(),
  }));
}

export async function readCompanyFinanceSettings(
  principal: DomainPrincipal,
  db: DomainDb,
): Promise<CompanyFinanceSettingsRecord> {
  assertCanManageCompanyFinance(principal);
  const [settings, rates] = await Promise.all([
    db.companyFinanceSettings.findUnique({ where: { id: SETTINGS_ID } }),
    readRates(db),
  ]);
  return {
    bas: {
      basis: settings?.basBasis ?? BasAccountingBasis.CASH,
      cycle: settings?.basCycle ?? BasCycle.QUARTERLY,
      dueRule: settings?.basDueRule ?? BasDueRule.ATO_STANDARD,
      enabled: settings?.basEnabled ?? false,
    },
    rates,
    version: settings?.version ?? 0,
  };
}

/** Turn BAS timing on or off, and set its cycle, basis and due dates. */
export async function updateBasSettings(
  principal: DomainPrincipal,
  input: BasSettings & {
    readonly enabled: boolean;
    readonly version: number;
  },
  db: DomainDb,
): Promise<void> {
  assertCanManageCompanyFinance(principal);
  if (
    !Object.values(BasCycle).includes(input.cycle)
    || !Object.values(BasAccountingBasis).includes(input.basis)
    || !Object.values(BasDueRule).includes(input.dueRule)
  ) {
    throw new DomainValidationError("Choose a BAS cycle, basis and due dates.");
  }
  const before = await db.companyFinanceSettings.findUnique({
    where: { id: SETTINGS_ID },
  });
  const version = before?.version ?? 0;
  if (version !== input.version) {
    throw new DomainStaleVersionError(undefined, input.version, version);
  }
  const data = {
    basBasis: input.basis,
    basCycle: input.cycle,
    basDueRule: input.dueRule,
    basEnabled: input.enabled,
    updatedById: attributionUserId(principal),
  };
  if (before) {
    const updated = await db.companyFinanceSettings.updateMany({
      data: { ...data, version: { increment: 1 } },
      where: { id: SETTINGS_ID, version },
    });
    if (updated.count !== 1) throw new DomainStaleVersionError();
  } else {
    await db.companyFinanceSettings.create({
      data: { ...data, id: SETTINGS_ID, version: 1 },
    });
  }
  await recordFinancialAudit(
    principal,
    {
      action: "company.bas-settings",
      after: data,
      before: before
        ? {
            basBasis: before.basBasis,
            basCycle: before.basCycle,
            basDueRule: before.basDueRule,
            basEnabled: before.basEnabled,
          }
        : null,
      projectId: null,
      recordId: SETTINGS_ID,
      recordType: "COMPANY_SETTINGS",
    },
    db,
  );
}

/**
 * Set the company's monthly overheads from a month on, until the next rate.
 * Setting a month that already has a rate replaces it; the history says what
 * it was.
 */
export async function setOverheadRate(
  principal: DomainPrincipal,
  input: {
    readonly fromMonth: string;
    readonly monthlyCents: number;
    readonly source: string;
  },
  db: DomainDb,
): Promise<void> {
  assertCanManageCompanyFinance(principal);
  const month = requireMonth(input.fromMonth);
  const monthlyCents = requireCents(input.monthlyCents, "monthlyAmount", {
    allowZero: true,
  });
  const source = requireText(
    input.source,
    "Say where the figure comes from: the accounts, a budget, which costs it covers.",
    "source",
  ).slice(0, 300);
  const effectiveFrom = monthDate(month);
  const before = await db.companyOverheadRate.findUnique({
    where: { effectiveFrom },
  });
  const saved = await db.companyOverheadRate.upsert({
    create: {
      createdById: attributionUserId(principal),
      effectiveFrom,
      monthlyAmount: decimal(monthlyCents),
      source,
    },
    update: { monthlyAmount: decimal(monthlyCents), source },
    where: { effectiveFrom },
  });
  await recordFinancialAudit(
    principal,
    {
      action: before ? "company.overhead-changed" : "company.overhead-set",
      after: { fromMonth: month, monthlyCents, source },
      before: before
        ? {
            fromMonth: month,
            monthlyCents: toCents(before.monthlyAmount),
            source: before.source,
          }
        : null,
      projectId: null,
      recordId: saved.id,
      recordType: "OVERHEAD_RATE",
    },
    db,
  );
}

/** Remove a rate: the one before it then runs on through its months. */
export async function removeOverheadRate(
  principal: DomainPrincipal,
  input: { readonly rateId: string; readonly reason: string },
  db: DomainDb,
): Promise<void> {
  assertCanManageCompanyFinance(principal);
  const reason = requireText(input.reason, "Say why it is removed.", "reason");
  const row = await db.companyOverheadRate.findUnique({
    where: { id: input.rateId },
  });
  if (!row) throw new DomainNotFoundError("That overhead rate is gone.");
  await db.companyOverheadRate.delete({ where: { id: row.id } });
  await recordFinancialAudit(
    principal,
    {
      action: "company.overhead-removed",
      before: {
        fromMonth: monthKeyOf(row.effectiveFrom),
        monthlyCents: toCents(row.monthlyAmount),
        source: row.source,
      },
      projectId: null,
      reason,
      recordId: row.id,
      recordType: "OVERHEAD_RATE",
    },
    db,
  );
}

/**
 * What the project overview needs: the BAS rule when it is on, the overhead
 * rates, and every project's construction window and contract value to
 * share the pool by. Read by `getProjectFinanceOverview`, which has already
 * checked the caller may see this project's money.
 */
export async function loadCompanyFinanceForOverview(
  db: DomainDb,
  day: (value: Date | null | undefined) => DayKey | null,
): Promise<{
  readonly bas: BasSettings | null;
  readonly rates: readonly OverheadRateInput[];
  readonly projects: readonly OverheadProjectInput[];
}> {
  const [settings, rates] = await Promise.all([
    db.companyFinanceSettings.findUnique({ where: { id: SETTINGS_ID } }),
    readRates(db),
  ]);
  // The pool is only shared when there is one: no point reading every
  // project's window for nothing.
  const projects =
    rates.length > 0
      ? await db.project.findMany({
          select: {
            estimatedEndDate: true,
            id: true,
            startDate: true,
            totalBudget: true,
          },
        })
      : [];
  return {
    bas: settings?.basEnabled
      ? {
          basis: settings.basBasis,
          cycle: settings.basCycle,
          dueRule: settings.basDueRule,
        }
      : null,
    projects: projects.flatMap((p) => {
      const startDay = day(p.startDate);
      const endDay = day(p.estimatedEndDate);
      if (!startDay || !endDay) return [];
      const contractCents: Cents = toCents(p.totalBudget);
      return [
        {
          contractCents,
          endDay: endDay < startDay ? startDay : endDay,
          projectId: p.id,
          startDay,
        },
      ];
    }),
    rates,
  };
}
