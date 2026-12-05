"use client";

import { useEffect, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  Loader2,
  RotateCw,
  XCircle,
} from "lucide-react";

import {
  EXTRACTION_PROGRESS,
  formatDuration,
  type ExtractionActivity,
  type ExtractionActivityState,
  type ExtractionStage,
} from "@/lib/projects/extraction-progress";

/** A clock that ticks once a second while `active`, for live elapsed times. */
function useNow(active: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active]);
  return now;
}

const isLive = (state: ExtractionActivityState) =>
  state === "running" || state === "retrying";

function ActivityIcon({ state }: { state: ExtractionActivityState }) {
  switch (state) {
    case "running":
      return <Loader2 className="size-4 shrink-0 animate-spin text-primary" />;
    case "retrying":
      return <RotateCw className="size-4 shrink-0 text-warning-ink" />;
    case "done":
      return <CheckCircle2 className="size-4 shrink-0 text-success-ink" />;
    case "warning":
      return <AlertTriangle className="size-4 shrink-0 text-warning-ink" />;
    case "failed":
      return <XCircle className="size-4 shrink-0 text-destructive-ink" />;
  }
}

function ActivityRow({
  activity,
  now,
  running,
}: {
  activity: ExtractionActivity;
  now: number;
  running: boolean;
}) {
  const elapsed =
    running && isLive(activity.state) && activity.startedAt
      ? now - Date.parse(activity.startedAt)
      : activity.durationMs;

  return (
    <li className="flex gap-2.5 py-2">
      <span className="mt-0.5">
        <ActivityIcon state={activity.state} />
      </span>
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex items-baseline justify-between gap-3">
          <p className="truncate text-sm font-medium text-foreground">
            {activity.label}
          </p>
          {elapsed !== undefined && Number.isFinite(elapsed) ? (
            <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
              {formatDuration(elapsed)}
            </span>
          ) : null}
        </div>
        {activity.detail ? (
          <p
            className={`text-xs ${
              activity.state === "failed"
                ? "text-destructive-ink"
                : activity.state === "warning" || activity.state === "retrying"
                  ? "text-warning-ink"
                  : "text-muted-foreground"
            }`}
          >
            {activity.detail}
          </p>
        ) : null}
        {activity.stats && activity.stats.length > 0 ? (
          <div className="flex flex-wrap gap-1">
            {activity.stats.map((stat) => (
              <span
                key={stat}
                className="rounded-md bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground"
              >
                {stat}
              </span>
            ))}
          </div>
        ) : null}
      </div>
    </li>
  );
}

function stageSummary(activities: ExtractionActivity[]) {
  if (activities.length === 0) return "";
  const live = activities.filter((entry) => isLive(entry.state)).length;
  const failed = activities.filter((entry) => entry.state === "failed").length;
  const finished = activities.length - live;
  return [
    `${finished}/${activities.length} done`,
    live > 0 ? `${live} running` : "",
    failed > 0 ? `${failed} failed` : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

/**
 * The extraction stages, each one opening onto the events the run reported
 * for it: what was read, how big it was, how many fields each part found,
 * retries and how long everything took.
 */
export function ExtractionProgressList({
  progressStep,
  activities,
  startedAt,
  running = true,
}: {
  progressStep: number;
  activities: ExtractionActivity[];
  startedAt: number | null;
  /** False once the run has ended (review or error): nothing spins or ticks. */
  running?: boolean;
}) {
  const now = useNow(running);
  // A stage the user opened or closed stays that way; otherwise the active
  // stage, and any stage with a problem, is open.
  const [overrides, setOverrides] = useState<
    Partial<Record<ExtractionStage, boolean>>
  >({});

  const byStage = (stage: ExtractionStage) =>
    activities.filter((entry) => entry.stage === stage);

  return (
    <div className="space-y-2">
      {running && startedAt ? (
        <p className="text-xs tabular-nums text-muted-foreground">
          Elapsed {formatDuration(now - startedAt)}
        </p>
      ) : null}
      {EXTRACTION_PROGRESS.map((label, index) => {
        const stageActivities = byStage(label);
        const hasProblem = stageActivities.some(
          (entry) =>
            entry.state === "failed"
            || entry.state === "warning"
            || entry.state === "retrying",
        );
        const isActive = running && index === progressStep;
        const isDone = index < progressStep;
        const open =
          overrides[label]
          ?? (isActive || hasProblem || (!running && index === progressStep));
        const summary = stageSummary(stageActivities);

        return (
          <div
            key={label}
            className="rounded-xl border border-border/70 bg-card"
          >
            <button
              type="button"
              className="flex w-full items-center gap-3 px-3 py-2 text-left"
              aria-expanded={open}
              onClick={() =>
                setOverrides((current) => ({ ...current, [label]: !open }))
              }
            >
              <span
                className={`inline-flex size-5 shrink-0 items-center justify-center rounded-full text-[11px] font-bold ${index <= progressStep ? "bg-royal-gold-light text-royal-gold-ink-text" : "bg-muted text-muted-foreground"}`}
              >
                {isDone ? (
                  <CheckCircle2 className="size-3.5" />
                ) : isActive ? (
                  <Loader2 className="size-3.5 animate-spin" />
                ) : (
                  index + 1
                )}
              </span>
              <span className="flex-1 text-sm text-foreground">{label}</span>
              {hasProblem ? (
                <AlertTriangle className="size-4 text-warning-ink" />
              ) : null}
              {summary ? (
                <span className="text-xs text-muted-foreground">{summary}</span>
              ) : null}
              <ChevronDown
                className={`size-4 shrink-0 text-muted-foreground transition-transform ${open ? "rotate-180" : ""}`}
              />
            </button>
            {open ? (
              <div className="border-t border-border/70 px-3">
                {stageActivities.length > 0 ? (
                  <ul className="divide-y divide-border/50">
                    {stageActivities.map((activity) => (
                      <ActivityRow
                        key={activity.id}
                        activity={activity}
                        now={now}
                        running={running}
                      />
                    ))}
                  </ul>
                ) : (
                  <p className="py-2 text-xs text-muted-foreground">
                    {isDone
                      ? "Nothing reported for this stage."
                      : index > progressStep
                        ? "Not started yet."
                        : "Waiting for the first update…"}
                  </p>
                )}
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
