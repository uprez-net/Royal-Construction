import {
  failStaleDeliveredHandoffs,
  handoffsToDeliver,
} from "../domain/owner-call-handoff.js";
import { recoverStalePlacingOwnerCalls } from "../domain/owner-call.js";
import { ownerRecordingsNeedingWork } from "../domain/recordings.js";
import type { TransactionalDomainDb } from "../lib/db.js";
import { systemPrincipal } from "../lib/principal.js";
import { reportError } from "../lib/report.js";
import type { HandoffDeliveries } from "./handoff-deliveries.js";
import { ARM_HORIZON_MS, type OwnerCallTimers } from "./owner-call-timers.js";
import type { RecordingJobs } from "./recordings.js";

// The hourly backstop: the app's /api/cron/owner-calls, run on a timer in the
// process (and once at startup, which is what makes a restart safe).
//
//   a call left mid-placement (still PLACING)   settled first, so one sent
//                                               back to SCHEDULED is armed
//   every call due within the horizon           armed (overdue ones too, so
//                                               a lost timer still rings, or
//                                               is dropped as missed)
//   a handoff Hermes took but never acted on    FAILED and said loudly
//   (45 minutes on, nothing left to check it)
//   a handoff whose delivery was lost, cut off  delivered again, until the
//   or failed                                   domain's attempt limit
//   a recording still on Telnyx or untranscribed  queued again
//
// Hourly, never per minute: each run wakes the database, and a per-minute
// poll would keep Neon awake around the clock.

export const BACKSTOP_INTERVAL_MS = 60 * 60 * 1000;

const PRINCIPAL = systemPrincipal("backstop:owner-calls");

export type BackstopDeps = {
  readonly db: TransactionalDomainDb;
  readonly timers: OwnerCallTimers;
  readonly deliveries: HandoffDeliveries;
  readonly recordings: RecordingJobs;
  readonly log?: Pick<Console, "info" | "error">;
  readonly now?: () => Date;
};

export type BackstopResult = {
  readonly recovered: number;
  readonly armed: number;
  readonly unacted: number;
  readonly handoffs: number;
  readonly recordings: number;
  readonly failed: number;
};

/** One pass. Each part runs even if another failed; failures are reported. */
export async function runBackstop(deps: BackstopDeps): Promise<BackstopResult> {
  const log = deps.log ?? console;
  const now = () => deps.now?.() ?? new Date();
  let failed = 0;
  const part = async <T>(name: string, run: () => Promise<T>, fallback: T) => {
    try {
      return await run();
    } catch (error) {
      failed += 1;
      reportError(error, { source: `backstop:${name}` });
      return fallback;
    }
  };

  const recovered = await part(
    "recover-placing",
    async () =>
      (await recoverStalePlacingOwnerCalls(PRINCIPAL, { now: now() }, deps.db))
        .length,
    0,
  );
  if (recovered) {
    log.info(
      `[owner-calls] sent ${recovered} stalled call(s) back to scheduled`,
    );
  }
  const armed = await part(
    "arm-timers",
    () =>
      deps.timers.arm({
        dueBefore: new Date(now().getTime() + ARM_HORIZON_MS),
      }),
    0,
  );
  const unactedIds = await part(
    "unacted-handoffs",
    () => failStaleDeliveredHandoffs(PRINCIPAL, { now: now() }, deps.db),
    [] as readonly string[],
  );
  if (unactedIds.length) {
    log.error(
      `[owner-calls] ${unactedIds.length} handoff(s) taken by Agent Factory were never acted on and need a person (Admin → Agent calls): ${unactedIds.join(", ")}`,
    );
  }
  const handoffs = await part(
    "handoffs",
    async () =>
      deps.deliveries.start(
        await handoffsToDeliver(PRINCIPAL, { now: now() }, deps.db),
      ),
    0,
  );
  const recordings = await part(
    "recordings",
    async () =>
      deps.recordings.enqueue(await ownerRecordingsNeedingWork(deps.db)),
    0,
  );
  if (armed || handoffs || recordings) {
    log.info(
      `[owner-calls] backstop: ${armed} timer(s), ${handoffs} handoff(s), ${recordings} recording(s)`,
    );
  }
  return {
    armed,
    failed,
    handoffs,
    recordings,
    recovered,
    unacted: unactedIds.length,
  };
}

/** Run now, then every hour. Returns a stop function. */
export function startBackstop(deps: BackstopDeps): () => void {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await runBackstop(deps);
    } finally {
      running = false;
    }
  };
  void tick();
  const interval = setInterval(() => void tick(), BACKSTOP_INTERVAL_MS);
  return () => clearInterval(interval);
}
