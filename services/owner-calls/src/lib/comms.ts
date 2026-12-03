// The carrier vocabulary this service uses: the owner-call slice of the app's
// lib/domain/ports/comms.ts. Telnyx is the only carrier here (Hermes's own
// number); the name is kept as a union so rows and logs read the same as the
// app's.

export type CommsProviderName = "twilio" | "telnyx";

/**
 * Why a carrier call did not produce a result.
 *
 * - `rejected`: the carrier answered and refused (a 4xx other than 429).
 *   Nothing was placed; the same intent may be tried again.
 * - `uncertain`: a timeout, a dropped connection, a 5xx or a 429. It may
 *   have happened. Never blind-retried: a second ring on the owner's phone is
 *   the expensive outcome.
 * - `unsupported`: the carrier cannot do it. Never a silent no-op.
 * - `config`: credentials or settings are missing. Nothing left the server.
 */
export type CommsErrorKind =
  | "rejected"
  | "uncertain"
  | "unsupported"
  | "config";

export class CommsError extends Error {
  constructor(
    /** Operator-readable. Never carries a token, a body or a stack. */
    message: string,
    readonly kind: CommsErrorKind,
    /** e.g. TELNYX_40300, TELNYX_HTTP_503. */
    readonly providerCode: string | null = null,
    /** The carrier's HTTP status, when it answered with an error. */
    readonly httpStatus: number | null = null,
  ) {
    super(message);
    this.name = "CommsError";
  }
}

export function isCommsError(error: unknown): error is CommsError {
  return error instanceof CommsError;
}

/** Nothing reached the owner, so the intent may be tried again. */
export function commsDefinitelyNotSent(error: unknown): boolean {
  return isCommsError(error) && error.kind !== "uncertain";
}

/** The persisted call vocabulary, lower-case as carriers spell it. */
export type CallState =
  | "queued"
  | "initiated"
  | "ringing"
  | "in-progress"
  | "completed"
  | "busy"
  | "no-answer"
  | "failed"
  | "canceled";

export type PlaceCallRequest = {
  /** Royal's Call.id: every callback for this call carries it. */
  readonly callId: string;
  readonly from: string;
  readonly to: string;
  /** How long the owner's phone rings. */
  readonly timeoutSeconds: number;
  /** Whole-call ceiling. */
  readonly timeLimitSeconds: number;
};

export type RecordingDownload = {
  readonly bytes: Uint8Array;
  readonly mimeType: string;
};

/**
 * What the service does on a live call. The owner call only ever streams to
 * Mili (recorded) and hangs up: nobody is dialled, nothing is gathered.
 */
export type CallInstruction =
  | {
      /** Hand the call to Mili: stream its audio to the voice agent. */
      readonly op: "connectAgent";
      /** Record the conversation (dual channel) from now on. */
      readonly record: boolean;
      /** Whole-conversation ceiling; the relay ends the session after it. */
      readonly maxSeconds: number;
    }
  | { readonly op: "hangup" };

/**
 * How Mili's conversation ended.
 *
 * - `completed`: the conversation is over; hang up.
 * - `transfer`: never on an owner call (nobody is put through), kept so the
 *   session's vocabulary matches the app's.
 * - `failed`: the agent could not be reached or stopped working.
 */
export type AgentOutcome = "completed" | "transfer" | "failed";

/** What the Telnyx parser hands the call events. Numbers are E.164. */
export type CallEvent =
  | {
      /** The owner picked up. */
      readonly type: "call.answered";
      readonly providerCallId: string;
      readonly callId: string | null;
    }
  | {
      readonly type: "call.status";
      readonly providerCallId: string;
      readonly callId: string | null;
      readonly state: CallState;
      readonly durationSeconds: number | null;
      readonly hangupCause: string | null;
      readonly occurredAt: Date;
    }
  | {
      readonly type: "call.recording";
      readonly providerCallId: string;
      readonly callId: string | null;
      readonly providerRecordingId: string;
      readonly durationSeconds: number | null;
    }
  | {
      /** Mili's conversation ended, or never started. */
      readonly type: "call.agentEnded";
      readonly providerCallId: string;
      readonly callId: string | null;
      readonly outcome: AgentOutcome;
      /** "Owner: …" / "Mili: …" lines. Null when nothing was said. */
      readonly transcript: string | null;
    };
