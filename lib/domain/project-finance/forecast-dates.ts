import { MilestoneStatus, ProjectStage } from "@prisma/client";

import { DEFAULT_ACTIVITY_DURATION_DAYS } from "../projects/milestone-schedule";
import { addDays, laterDay, type DayKey } from "./calendar";

// When each activity, and so each of the six claim stages, is expected to
// finish. Pure, and re-run on every read, so a changed start date, estimate,
// order or completion moves every later date without anything being stored.
//
// The sequence is the project's activities in `order` -- the dependency order
// the build sequence (Admin > Build sequence) set them in -- each taking its
// `estimatedDays`, in calendar days, as `milestone-schedule.ts` already counts
// them. The walk is the same one `replanFollowingActivities` does after an
// activity closes, carried to the end of the job and floored at the as-of day:
//
// - DONE keeps its dates; the next activity starts from the day it finished.
// - ACTIVE is under way: it ends on its estimate, or today if that has passed.
// - PENDING starts when the one before it ends, never before its own planned
//   start, and never in the past.
// - NOT_REQUIRED takes no time and is not part of its stage's completion.
//
// A stage is complete when every activity in it that is required is DONE.

export type ForecastActivityInput = {
  readonly id: string;
  readonly order: number;
  readonly projectStage: ProjectStage;
  readonly status: MilestoneStatus;
  /** Day keys in the project's time zone. */
  readonly targetDay: DayKey;
  readonly startDay: DayKey | null;
  readonly actualDay: DayKey | null;
  readonly estimatedDays: number | null;
};

export type ActivityForecast = {
  readonly id: string;
  readonly start: DayKey;
  readonly end: DayKey;
  /** The end is a recorded completion, not a forecast. */
  readonly actual: boolean;
};

export type StageForecast = {
  readonly stage: ProjectStage;
  readonly activityCount: number;
  readonly requiredCount: number;
  readonly doneCount: number;
  readonly complete: boolean;
  /** The day the last required activity was completed, once complete. */
  readonly completedOn: DayKey | null;
  /**
   * When the stage is expected to be complete: its last required activity's
   * forecast end. For a stage with no activities, the stage before it (or the
   * project start), and `assumed` says so.
   */
  readonly forecastCompletion: DayKey;
  readonly assumed: boolean;
};

const STAGE_ORDER: readonly ProjectStage[] = [
  ProjectStage.Deposit,
  ProjectStage.Slab,
  ProjectStage.Frame,
  ProjectStage.Lockup,
  ProjectStage.Interior_Fit_Out,
  ProjectStage.Final,
];

export function forecastActivities(
  activities: readonly ForecastActivityInput[],
  projectStart: DayKey,
  asOf: DayKey,
): Map<string, ActivityForecast> {
  const ordered = [...activities].sort((a, b) => a.order - b.order);
  const forecasts = new Map<string, ActivityForecast>();
  let cursor = projectStart;
  for (const activity of ordered) {
    const days = activity.estimatedDays ?? DEFAULT_ACTIVITY_DURATION_DAYS;
    switch (activity.status) {
      case MilestoneStatus.NOT_REQUIRED:
        break;
      case MilestoneStatus.DONE: {
        const start = activity.startDay ?? activity.targetDay;
        const end = activity.actualDay ?? addDays(start, days);
        forecasts.set(activity.id, {
          actual: activity.actualDay !== null,
          end,
          id: activity.id,
          start,
        });
        // An activity listed earlier can finish later: the next one still
        // waits for it, so the cursor never moves back.
        cursor = laterDay(cursor, end);
        break;
      }
      case MilestoneStatus.ACTIVE: {
        const start = activity.startDay ?? activity.targetDay;
        const end = laterDay(addDays(start, days), asOf);
        forecasts.set(activity.id, {
          actual: false,
          end,
          id: activity.id,
          start,
        });
        cursor = laterDay(cursor, end);
        break;
      }
      case MilestoneStatus.PENDING: {
        const start = laterDay(laterDay(cursor, activity.targetDay), asOf);
        const end = addDays(start, days);
        forecasts.set(activity.id, {
          actual: false,
          end,
          id: activity.id,
          start,
        });
        cursor = end;
        break;
      }
    }
  }
  return forecasts;
}

export function forecastStages(
  activities: readonly ForecastActivityInput[],
  projectStart: DayKey,
  asOf: DayKey,
): Record<ProjectStage, StageForecast> {
  const forecasts = forecastActivities(activities, projectStart, asOf);
  const result = {} as Record<ProjectStage, StageForecast>;
  let previous: DayKey = projectStart;
  for (const stage of STAGE_ORDER) {
    const inStage = activities.filter((a) => a.projectStage === stage);
    const required = inStage.filter(
      (a) => a.status !== MilestoneStatus.NOT_REQUIRED,
    );
    const done = required.filter((a) => a.status === MilestoneStatus.DONE);
    const ends = required
      .map((a) => forecasts.get(a.id)?.end)
      .filter((end): end is DayKey => Boolean(end))
      .sort();
    const last = ends.at(-1) ?? null;
    const complete = required.length > 0 && done.length === required.length;
    const forecastCompletion = last ?? previous;
    result[stage] = {
      activityCount: inStage.length,
      assumed: last === null,
      complete,
      completedOn: complete ? last : null,
      doneCount: done.length,
      forecastCompletion,
      requiredCount: required.length,
      stage,
    };
    previous = laterDay(previous, forecastCompletion);
  }
  return result;
}

export { STAGE_ORDER };
