import { ProjectStage } from "@prisma/client";

import { addMonths, type DayKey } from "./calendar";

// When the client's money for each of the six claim stages is expected to be
// credited. The office's rule, not the build sequence: the deposit is paid as
// the customer is onboarded (the project is created from the won offer), and
// each later stage a fixed number of months after the one before it.
//
// Every date is counted from the onboarding day, in whole calendar months
// added up along the chain, rather than from the previous stage's date: a
// deposit on 31 January then puts Frame on 31 May, not on a day nudged
// earlier by passing through February.
//
// The expected dates never move with what was actually credited: a stage paid
// late is shown late against its expected date, and the stages after it keep
// theirs. A raised claim's due date and money recorded as credited are read
// separately (cash-model.ts).

export type CashInScheduleStep = {
  readonly stage: ProjectStage;
  /** The stage this one is counted from; null for the deposit. */
  readonly after: ProjectStage | null;
  /** Calendar months after `after`, or after onboarding for the deposit. */
  readonly months: number;
};

export const CASH_IN_SCHEDULE: readonly CashInScheduleStep[] = [
  { after: null, months: 0, stage: ProjectStage.Deposit },
  { after: ProjectStage.Deposit, months: 2, stage: ProjectStage.Slab },
  { after: ProjectStage.Slab, months: 2, stage: ProjectStage.Frame },
  { after: ProjectStage.Frame, months: 1, stage: ProjectStage.Lockup },
  {
    after: ProjectStage.Lockup,
    months: 2,
    stage: ProjectStage.Interior_Fit_Out,
  },
  {
    after: ProjectStage.Interior_Fit_Out,
    months: 1,
    stage: ProjectStage.Final,
  },
];

export type ExpectedCredit = {
  readonly stage: ProjectStage;
  readonly day: DayKey;
  /** Calendar months after onboarding. */
  readonly monthsAfterOnboarding: number;
  readonly after: ProjectStage | null;
  readonly months: number;
};

/** Each stage's expected credit day, counted from the onboarding day. */
export function expectedCreditDays(
  onboardedDay: DayKey,
): Record<ProjectStage, ExpectedCredit> {
  const result = {} as Record<ProjectStage, ExpectedCredit>;
  let total = 0;
  for (const step of CASH_IN_SCHEDULE) {
    total += step.months;
    result[step.stage] = {
      after: step.after,
      day: addMonths(onboardedDay, total),
      months: step.months,
      monthsAfterOnboarding: total,
      stage: step.stage,
    };
  }
  return result;
}
