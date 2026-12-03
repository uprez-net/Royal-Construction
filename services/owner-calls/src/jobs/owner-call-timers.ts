import {
  ownerCallsToArm,
  placeOwnerCall,
  type OwnerCallVoicePort,
} from "../domain/owner-call.js";
import type { TransactionalDomainDb } from "../lib/db.js";
import { systemPrincipal, TIMER_PRINCIPAL } from "../lib/principal.js";
import { reportError } from "../lib/report.js";
import { MINUTE, sleep as realSleep, type Sleep } from "../lib/time.js";

// Rings each scheduled owner call at its time: the app's
// lib/workflow/owner-call.ts and lib/comms/owner-call-timers.ts, as
// in-process timers.
//
// A timer rather than polling for due calls: nothing reads the database while
// a call waits (Neon would otherwise stay awake around the clock). Armed when
// Hermes schedules a call, at startup, and by the hourly backstop for every
// call due within ARM_HORIZON_MS, so a later call is armed by the backstop
// run before it falls due and no timer is ever longer than the horizon. Two
// timers for one call are harmless: the domain claims the call SCHEDULED →
// PLACING, so the second finds nothing to do, and a call cancelled meanwhile
// is never claimed at all.
//
// Mili already on a call to the owner (or the hourly cap reached) defers it:
// the timer waits a minute and tries again, and the domain drops it as missed
// once it is half an hour late.

/** The backstop runs hourly; ten minutes' overlap covers a late run. */
export const ARM_HORIZON_MS = 70 * MINUTE;

/** A minute between tries while Mili is busy; 35 covers the 30-minute window. */
const MAX_TRIES = 35;

export type OwnerCallTimerDeps = {
  readonly db: TransactionalDomainDb;
  readonly voice: OwnerCallVoicePort | null;
  /** Hermes's own number. */
  readonly from: string | null;
  readonly blockedNumbers: readonly string[];
  /** Mili can take an answered call. */
  readonly voiceAgent: boolean;
  readonly sleep?: Sleep;
  readonly now?: () => Date;
};

export class OwnerCallTimers {
  private readonly armed = new Map<string, NodeJS.Timeout>();
  private readonly ringing = new Set<string>();
  private stopped = false;

  constructor(private readonly deps: OwnerCallTimerDeps) {}

  /**
   * Arm a timer for each SCHEDULED call named (or due before a time) that is
   * due within the horizon. Returns how many are armed now.
   */
  async arm(
    input:
      | { readonly ownerCallIds: readonly string[] }
      | { readonly dueBefore: Date },
  ): Promise<number> {
    const now = this.deps.now?.() ?? new Date();
    const calls = await ownerCallsToArm(
      systemPrincipal("owner-call-timers"),
      input,
      this.deps.db,
    );
    let armed = 0;
    for (const call of calls) {
      const wait = call.callAt.getTime() - now.getTime();
      if (wait > ARM_HORIZON_MS) continue;
      if (this.ringing.has(call.id)) continue;
      const existing = this.armed.get(call.id);
      if (existing) clearTimeout(existing);
      this.armed.set(
        call.id,
        setTimeout(() => void this.ring(call.id), Math.max(0, wait)),
      );
      armed += 1;
    }
    return armed;
  }

  /** How many timers are waiting: for the health check. */
  get size(): number {
    return this.armed.size;
  }

  stop(): void {
    this.stopped = true;
    for (const timer of this.armed.values()) clearTimeout(timer);
    this.armed.clear();
  }

  private async ring(ownerCallId: string): Promise<void> {
    this.armed.delete(ownerCallId);
    if (this.stopped || this.ringing.has(ownerCallId)) return;
    this.ringing.add(ownerCallId);
    const sleep = this.deps.sleep ?? realSleep;
    try {
      for (
        let attempt = 0;
        attempt < MAX_TRIES && !this.stopped;
        attempt += 1
      ) {
        // placeOwnerCall records every failure on the call itself, and is
        // never retried on an error: a try that failed after the carrier may
        // have rung must not ring again.
        const outcome = await placeOwnerCall(
          TIMER_PRINCIPAL,
          { ownerCallId },
          this.deps.db,
          {
            blockedNumbers: this.deps.blockedNumbers,
            from: this.deps.from,
            voice: this.deps.voice,
            voiceAgent: this.deps.voiceAgent,
          },
        );
        if (outcome !== "deferred") return;
        await sleep(MINUTE);
      }
    } catch (error) {
      reportError(error, {
        ids: { ownerCallId },
        source: "jobs:owner-call-timer",
      });
    } finally {
      this.ringing.delete(ownerCallId);
    }
  }
}
