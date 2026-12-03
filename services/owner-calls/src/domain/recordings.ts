import { randomBytes } from "node:crypto";

import { CallRecordingStatus, CallTranscriptStatus } from "@prisma/client";

import { isCommsError, type RecordingDownload } from "../lib/comms.js";
import type { DomainDb } from "../lib/db.js";
import {
  DomainAuthorizationError,
  DomainNotFoundError,
  DomainSideEffectError,
} from "../lib/errors.js";
import type { DomainPrincipal } from "../lib/principal.js";

// Copying an owner call's recording off Telnyx and into Royal's own storage
// (the same Vercel Blob store the app uses, so the admin's Agent calls page
// plays it). The app's lib/domain/comms/calls/recordings.ts, for this
// service's one carrier.
//
// Recordings are personal information sent overseas (Privacy Act, APP 8), so
// the rule is one copy, ours: download by id (never from a URL a callback
// supplied — that is an SSRF hole), store it under an unguessable path, then
// delete the carrier's copy. A failed delete is retried by the backstop; a
// failed download is retried a few times and then left FAILED for a person.
//
// Transcribing the stored copy is the app's: its daily sweep picks up every
// STORED recording whose transcript is still PENDING, from any source.

/** What storing needs from the carrier. */
export type RecordingPort = {
  readonly fetchRecording: (
    recordingId: string,
    options: { readonly maxBytes: number },
  ) => Promise<RecordingDownload>;
  readonly deleteRecording: (recordingId: string) => Promise<void>;
};

/** Vercel Blob's put, as storing uses it. */
export type BlobPutPort = (input: {
  readonly pathname: string;
  readonly body: Uint8Array;
  readonly contentType: string;
  readonly allowOverwrite: boolean;
}) => Promise<{ readonly url: string }>;

export const MAX_RECORDING_ATTEMPTS = 5;
/** A two-hour dual-channel MP3 is well under this. */
export const MAX_RECORDING_BYTES = 200 * 1024 * 1024;

export type StoreRecordingOutcome =
  | "stored"
  | "already_stored"
  | "provider_deleted"
  | "gave_up";

export async function storeCallRecording(
  principal: DomainPrincipal,
  input: { readonly recordingId: string },
  db: DomainDb,
  ports: {
    readonly recordings: RecordingPort | null;
    readonly put: BlobPutPort;
  },
): Promise<StoreRecordingOutcome> {
  if (principal.kind !== "system") {
    throw new DomainAuthorizationError(
      "Recordings are copied by the recording queue only.",
    );
  }
  const recording = await db.callRecording.findUnique({
    select: {
      attempts: true,
      blobPathname: true,
      callId: true,
      id: true,
      provider: true,
      providerDeletedAt: true,
      providerRecordingId: true,
      status: true,
    },
    where: { id: input.recordingId },
  });
  if (!recording) throw new DomainNotFoundError("Recording not found");
  const port = recording.provider === "TELNYX" ? ports.recordings : null;
  if (!port) {
    throw new DomainSideEffectError(
      "This recording can't be fetched: Telnyx isn't configured here.",
      "recordings",
      false,
    );
  }

  if (recording.status === CallRecordingStatus.STORED) {
    if (recording.providerDeletedAt) return "already_stored";
    await deleteProviderCopy(
      db,
      recording.id,
      recording.providerRecordingId,
      port,
    );
    return "provider_deleted";
  }
  if (recording.status === CallRecordingStatus.FAILED) return "gave_up";

  const attempts = recording.attempts + 1;
  await db.callRecording.update({
    data: { attempts },
    where: { id: recording.id },
  });

  let download;
  try {
    download = await port.fetchRecording(recording.providerRecordingId, {
      maxBytes: MAX_RECORDING_BYTES,
    });
  } catch (error) {
    const retryable =
      attempts < MAX_RECORDING_ATTEMPTS
      && !(
        isCommsError(error)
        && (error.kind === "rejected" || error.kind === "config")
      );
    const reason = isCommsError(error)
      ? error.message
      : "The recording could not be downloaded.";
    await db.callRecording.update({
      data: retryable
        ? { failureReason: reason }
        : { failureReason: reason, status: CallRecordingStatus.FAILED },
      where: { id: recording.id },
    });
    throw new DomainSideEffectError(reason, "recordings", retryable, {
      cause: error,
    });
  }

  // Reuse the path on a retry so a replayed step overwrites, never orphans.
  const pathname =
    recording.blobPathname
    ?? `call-recordings/${recording.callId}/${randomBytes(16).toString("hex")}.${extensionFor(download.mimeType)}`;
  let stored;
  try {
    stored = await ports.put({
      allowOverwrite: true,
      body: download.bytes,
      contentType: download.mimeType,
      pathname,
    });
  } catch (error) {
    // Downloaded but not kept: say why on the recording itself, the same as
    // a failed download, rather than leaving it PENDING with no reason. The
    // carrier's copy is untouched, so a later retry still has it.
    const retryable = attempts < MAX_RECORDING_ATTEMPTS;
    const detail =
      error instanceof Error && error.message.trim()
        ? ` ${error.message.trim().slice(0, 200)}`
        : "";
    const reason = `The recording downloaded but couldn't be saved to storage.${detail}`;
    await db.callRecording.update({
      data: retryable
        ? { failureReason: reason }
        : { failureReason: reason, status: CallRecordingStatus.FAILED },
      where: { id: recording.id },
    });
    throw new DomainSideEffectError(reason, "recordings", retryable, {
      cause: error,
    });
  }
  await db.callRecording.update({
    data: {
      blobPathname: pathname,
      blobUrl: stored.url,
      byteSize: download.bytes.byteLength,
      failureReason: null,
      mimeType: download.mimeType,
      status: CallRecordingStatus.STORED,
      storedAt: new Date(),
    },
    where: { id: recording.id },
  });
  await deleteProviderCopy(
    db,
    recording.id,
    recording.providerRecordingId,
    port,
  );
  return "stored";
}

function extensionFor(mimeType: string): string {
  return /wav/i.test(mimeType) ? "wav" : "mp3";
}

async function deleteProviderCopy(
  db: DomainDb,
  recordingId: string,
  providerRecordingId: string,
  port: RecordingPort,
): Promise<void> {
  try {
    await port.deleteRecording(providerRecordingId);
    await db.callRecording.update({
      data: { providerDeletedAt: new Date() },
      where: { id: recordingId },
    });
  } catch {
    // Our copy is safe. The sweep tries the delete again; it is not a reason
    // to fail the step and re-download.
  }
}

/**
 * Owner-call recordings still to copy, stored but still on Telnyx, or stored
 * but not yet transcribed: the backstop's list. Only this service's calls (an owner call's Call row), so it
 * never reaches for a recording on the app's own carrier account.
 */
export async function ownerRecordingsNeedingWork(
  db: DomainDb,
): Promise<string[]> {
  const rows = await db.callRecording.findMany({
    orderBy: { createdAt: "asc" },
    select: { id: true },
    take: 50,
    where: {
      call: { ownerCall: { isNot: null } },
      OR: [
        { status: CallRecordingStatus.PENDING },
        { providerDeletedAt: null, status: CallRecordingStatus.STORED },
        {
          status: CallRecordingStatus.STORED,
          transcriptStatus: CallTranscriptStatus.PENDING,
        },
      ],
      provider: "TELNYX",
    },
  });
  return rows.map((row) => row.id);
}
