import {
  deliverOwnerCallHandoff,
  verifyHandoffActed,
  type DeliverOwnerCallHandoffOutcome,
} from "../domain/owner-call-handoff.js";
import type { TransactionalDomainDb } from "../lib/db.js";
import type { OwnerAssistantPort } from "../lib/owner-assistant.js";
import { HANDOFF_PRINCIPAL } from "../lib/principal.js";
import { reportError } from "../lib/report.js";
import { MINUTE, SECOND, sleep as realSleep, type Sleep } from "../lib/time.js";

// Passes one owner call's post-call handoff to Hermes: the app's
// lib/workflow/owner-call-handoff.ts, run in-process, same steps and waits.
//
// Started when the call ends (Mili's report or the carrier's last status,
// whichever made it ready), and again by the hourly backstop for one whose run
// was lost (a restart) or that failed. Two runs for one handoff are harmless:
// the domain claims it PENDING → DELIVERING, so only one sends it; this
// process also never runs two for one id at once.
//
//   a short wait      the other end-of-call event and the transcript land
//   no transcript yet an answered call waits (a minute at a time, up to the
//                     domain's transcriptWaitMinutes) for the recording's
//   failed            tried again after 1, 5 and 15 minutes; then left FAILED
//                     for the hourly backstop, outstanding and shown
//   unavailable       Hermes isn't connected: stop; Hermes can still pull it
//                     through the skill's list_owner_call_handoffs
//   reopened          overtaken while Hermes answered (a request noted late,
//                     a callback that didn't ring): sent again straight away
//   delivered         only means Hermes answered 2xx. Ten minutes later the
//                     handoff is checked: still unresolved, it is reopened
//                     once (a new revision saying what was missed) and sent
//                     again; ten minutes after that, still unresolved, it is
//                     FAILED and reported, so a dropped request is never quiet
//   needs_attention   Hermes ended with RESULT: needs_owner or cannot: FAILED
//                     and reported at once
//   voicemail         a callback the owner's voicemail answered: the handoff it
//                     came from is reopened and delivered, this one closed

const FIRST_WAIT_MS = 45 * SECOND;
const RETRY_AFTER_MS = [1 * MINUTE, 5 * MINUTE, 15 * MINUTE] as const;
const CHECK_AFTER_MS = 10 * MINUTE;

type Delivery = {
  readonly outcome: DeliverOwnerCallHandoffOutcome;
  readonly revision: number | null;
};

export type HandoffDeliveryDeps = {
  readonly db: TransactionalDomainDb;
  readonly assistant: OwnerAssistantPort | null;
  readonly sleep?: Sleep;
  readonly log?: Pick<Console, "info" | "error">;
};

export class HandoffDeliveries {
  private readonly running = new Set<string>();
  private readonly runs = new Set<Promise<unknown>>();

  constructor(private readonly deps: HandoffDeliveryDeps) {}

  /**
   * Start delivering each handoff not already being delivered here. Never
   * throws: a run that fails is the backstop's to start again, and the
   * handoff stays outstanding until it does.
   */
  start(handoffIds: readonly string[]): number {
    let started = 0;
    for (const handoffId of new Set(handoffIds)) {
      if (this.running.has(handoffId)) continue;
      this.running.add(handoffId);
      const run = this.run(handoffId)
        .catch((error: unknown) => {
          reportError(error, {
            ids: { handoffId },
            source: "jobs:handoff-delivery",
          });
        })
        .finally(() => {
          this.running.delete(handoffId);
          this.runs.delete(run);
        });
      this.runs.add(run);
      started += 1;
    }
    return started;
  }

  get size(): number {
    return this.running.size;
  }

  /** For tests: wait for every run started so far. */
  async idle(): Promise<void> {
    while (this.runs.size) await Promise.allSettled([...this.runs]);
  }

  private async deliver(
    handoffId: string,
    waitForTranscript: boolean,
  ): Promise<Delivery> {
    let revision: number | null = null;
    const outcome = await deliverOwnerCallHandoff(
      HANDOFF_PRINCIPAL,
      { handoffId, waitForTranscript },
      this.deps.db,
      {
        assistant: this.deps.assistant,
        onDelivered: (sent) => {
          revision = sent.revision;
        },
        // A handoff reopened here (a callback that hit voicemail) starts its
        // own run; this one is still holding its own id.
        startDelivery: (id) => {
          this.start([id]);
          return Promise.resolve();
        },
      },
    );
    if (outcome === "needs_attention") {
      (this.deps.log ?? console).error(
        `[owner-calls] handoff ${handoffId}: Agent Factory can't go on without the owner, or can't do it; it needs a person (Admin → Agent calls)`,
      );
    }
    return { outcome, revision };
  }

  private async verify(
    handoffId: string,
    final: boolean,
    expectedRevision: number,
  ): Promise<string> {
    const verdict = await verifyHandoffActed(
      HANDOFF_PRINCIPAL,
      { expectedRevision, final, handoffId },
      this.deps.db,
    );
    if (verdict === "failed") {
      (this.deps.log ?? console).error(
        `[owner-calls] handoff ${handoffId} was taken by Agent Factory but never acted on; it needs a person (Admin → Agent calls)`,
      );
    }
    return verdict;
  }

  private async run(handoffId: string): Promise<string> {
    const sleep = this.deps.sleep ?? realSleep;
    // The recording's speech-to-text lands about 25 s after hangup, and it is
    // the more accurate transcript, so give it time before the first send.
    await sleep(FIRST_WAIT_MS);
    let result = await this.deliver(handoffId, true);
    // The last wait sends it without a transcript rather than waiting again.
    for (let wait = 0; result.outcome === "waiting" && wait < 6; wait += 1) {
      await sleep(MINUTE);
      result = await this.deliver(handoffId, wait < 5);
    }
    let retries = 0;
    // Bounded: each pass is one try at Hermes or one reopening caught up with.
    for (let pass = 0; pass < 8; pass += 1) {
      if (result.outcome === "reopened") {
        result = await this.deliver(handoffId, false);
        continue;
      }
      if (result.outcome !== "failed" || retries >= RETRY_AFTER_MS.length) {
        break;
      }
      await sleep(RETRY_AFTER_MS[retries] ?? MINUTE);
      retries += 1;
      result = await this.deliver(handoffId, false);
    }
    // Hermes took it. That is not the same as having done it: check, and give
    // it one more go before calling it dropped. Each check is for the revision
    // the delivery before it actually sent, so it cannot touch a newer one.
    for (
      let check = 0;
      result.outcome === "delivered" && result.revision !== null && check < 2;
      check += 1
    ) {
      await sleep(CHECK_AFTER_MS);
      const verdict = await this.verify(
        handoffId,
        check === 1,
        result.revision,
      );
      if (verdict === "failed") return "unacted";
      if (verdict !== "reopened") break;
      result = await this.deliver(handoffId, false);
    }
    return result.outcome;
  }
}
