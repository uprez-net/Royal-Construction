import {
  storeCallRecording,
  type BlobPutPort,
  type RecordingPort,
} from "../domain/recordings.js";
import { transcribeCallRecording } from "../domain/transcripts.js";
import { DomainSideEffectError } from "../lib/errors.js";
import { RECORDING_PRINCIPAL } from "../lib/principal.js";
import type { DomainDb } from "../lib/db.js";
import { reportError } from "../lib/report.js";
import { MINUTE, SECOND, sleep as realSleep, type Sleep } from "../lib/time.js";
import type {
  CallTranscriptionPort,
  TranscriptSpeakerPort,
} from "../lib/transcription.js";

// Copies each owner-call recording off Telnyx into Blob storage, deletes the
// carrier's copy, then transcribes ours: the app's
// lib/workflow/call-recording.ts, run in-process. Started by the webhook once
// a recording is on record, and by the hourly backstop for anything left
// pending. The domain counts attempts on the row (five to store, three to
// transcribe) and decides; this drives it, one recording at a time.

const STORE_TRIES = 5;
const TRANSCRIBE_TRIES = 3;

export type RecordingJobDeps = {
  readonly db: DomainDb;
  readonly recordings: RecordingPort | null;
  readonly put: BlobPutPort | null;
  readonly transcribe: CallTranscriptionPort | null;
  readonly speakers?: TranscriptSpeakerPort;
  readonly sleep?: Sleep;
  readonly log?: Pick<Console, "error">;
};

export class RecordingJobs {
  private readonly queued = new Set<string>();
  private chain: Promise<void> = Promise.resolve();

  constructor(private readonly deps: RecordingJobDeps) {}

  enqueue(recordingIds: readonly string[]): number {
    let added = 0;
    for (const id of recordingIds) {
      if (this.queued.has(id)) continue;
      this.queued.add(id);
      added += 1;
      this.chain = this.chain
        .then(() => this.process(id))
        .catch((error: unknown) => {
          reportError(error, {
            ids: { recordingId: id },
            source: "jobs:call-recording",
          });
        })
        .finally(() => {
          this.queued.delete(id);
        });
    }
    return added;
  }

  get size(): number {
    return this.queued.size;
  }

  async idle(): Promise<void> {
    await this.chain;
  }

  private async withRetries(
    tries: number,
    backoffMs: (attempt: number) => number,
    run: () => Promise<string>,
    what: string,
    recordingId: string,
  ): Promise<string> {
    const sleep = this.deps.sleep ?? realSleep;
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await run();
      } catch (error) {
        (this.deps.log ?? console).error(
          `[call-recording] ${what} recording ${recordingId} failed: ${
            error instanceof Error ? error.message : "error"
          }`,
        );
        const retryable =
          error instanceof DomainSideEffectError && error.retryable;
        if (!retryable || attempt >= tries) return "error";
        await sleep(backoffMs(attempt));
      }
    }
  }

  private async process(recordingId: string): Promise<void> {
    const { put, recordings, transcribe } = this.deps;
    if (!put || !recordings) return;
    const stored = await this.withRetries(
      STORE_TRIES,
      (attempt) => Math.min(15 * SECOND * attempt ** 2, 5 * MINUTE),
      () =>
        storeCallRecording(RECORDING_PRINCIPAL, { recordingId }, this.deps.db, {
          put,
          recordings,
        }),
      "storing",
      recordingId,
    );
    // A recording that was never kept has nothing to transcribe.
    if (stored === "gave_up" || stored === "error" || !transcribe) return;
    await this.withRetries(
      TRANSCRIBE_TRIES,
      (attempt) => Math.min(30 * SECOND * attempt ** 2, 5 * MINUTE),
      () =>
        transcribeCallRecording(
          RECORDING_PRINCIPAL,
          { recordingId },
          this.deps.db,
          { speakers: this.deps.speakers, transcribe },
        ),
      "transcribing",
      recordingId,
    );
  }
}
