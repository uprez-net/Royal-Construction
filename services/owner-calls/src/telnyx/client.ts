import {
  CommsError,
  type CallInstruction,
  type PlaceCallRequest,
  type RecordingDownload,
} from "../lib/comms.js";
import { signStreamToken } from "../voice/token.js";
import { encodeClientState } from "./client-state.js";
import { carrierRequest, readCapped, type Fetch } from "./http.js";
import { verifyTelnyxSignature } from "./signature.js";

// Hermes's Telnyx number, driven over Call Control: raw HTTPS against API v2
// (no SDK), JSON bodies, Bearer auth, Ed25519-signed webhooks. The calls-only
// slice of the app's lib/comms/providers/telnyx/index.ts.
//
// Call control is commands, not markup: Telnyx posts an event, the service
// answers 200, and acts by issuing REST commands on the live call. An owner
// call needs four: place it, start the recording and the media stream once the
// owner answers, and hang up. Every command names this service's own webhook
// URL, so the number's connection may point anywhere (it is not shared with
// the app's calls).

const API = "https://api.telnyx.com/v2";

/** How long after the stream starts its token still opens the media route. */
const STREAM_TOKEN_GRACE_SECONDS = 5 * 60;

export type TelnyxConfig = {
  readonly apiKey: string;
  /** The Call Control application (connection) Hermes's number belongs to. */
  readonly connectionId: string;
  /** The account's webhook public key (base64, 32-byte Ed25519). */
  readonly publicKey: string;
  /** https://calls.<host>: where Telnyx posts events and opens the stream. */
  readonly publicOrigin: string;
  /** Signs the media-stream token; at least 32 characters. */
  readonly streamSecret: string;
};

export type TelnyxVoice = {
  readonly placeCall: (
    request: PlaceCallRequest,
  ) => Promise<{ readonly providerCallId: string }>;
  /** Run the instructions an event produced on the live call. */
  readonly execute: (
    callControlId: string,
    callId: string | null,
    instructions: readonly CallInstruction[],
  ) => Promise<void>;
  readonly hangup: (callControlId: string) => Promise<void>;
  /** Whether Telnyx still has the call up. */
  readonly lookupCall: (callControlId: string) => Promise<{
    readonly alive: boolean;
    readonly durationSeconds: number | null;
  }>;
  readonly fetchRecording: (
    recordingId: string,
    options: { readonly maxBytes: number },
  ) => Promise<RecordingDownload>;
  readonly deleteRecording: (recordingId: string) => Promise<void>;
  readonly verifyWebhook: (input: {
    readonly headers: Headers;
    readonly rawBody: string;
    readonly now: Date;
  }) => boolean;
};

function describeTelnyxError(json: unknown): {
  code: string | null;
  message: string | null;
} {
  const first = (
    (json ?? {}) as {
      errors?: { code?: unknown; title?: unknown; detail?: unknown }[];
    }
  ).errors?.[0];
  return {
    code:
      typeof first?.code === "string" || typeof first?.code === "number"
        ? String(first.code)
        : null,
    message:
      typeof first?.detail === "string"
        ? first.detail.slice(0, 200)
        : typeof first?.title === "string"
          ? first.title.slice(0, 200)
          : null,
  };
}

function carrierStatusIs(error: unknown, ...statuses: number[]): boolean {
  return (
    error instanceof CommsError
    && error.httpStatus !== null
    && statuses.includes(error.httpStatus)
  );
}

/** wss://calls.<host>/telnyx/stream */
export function mediaStreamUrl(publicOrigin: string): string {
  const url = new URL("/telnyx/stream", publicOrigin);
  url.protocol = url.protocol === "http:" ? "ws:" : "wss:";
  return url.toString();
}

/** https://calls.<host>/telnyx/voice */
export function voiceWebhookUrl(publicOrigin: string): string {
  return new URL("/telnyx/voice", publicOrigin).toString();
}

export function createTelnyxVoice(
  config: TelnyxConfig,
  fetchImpl: Fetch = fetch,
): TelnyxVoice {
  const webhookUrl = voiceWebhookUrl(config.publicOrigin);

  const rest = (
    method: "GET" | "POST" | "DELETE",
    path: string,
    what: string,
    body?: Record<string, unknown>,
  ) =>
    carrierRequest(
      fetchImpl,
      {
        body: body ? JSON.stringify(body) : undefined,
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${config.apiKey}`,
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        method,
        url: `${API}${path}`,
        what,
      },
      describeTelnyxError,
    );

  const data = (json: unknown) =>
    ((json ?? {}) as { data?: Record<string, unknown> }).data ?? {};
  const action = (
    id: string,
    name: string,
    what: string,
    body: Record<string, unknown> = {},
  ) =>
    rest(
      "POST",
      `/calls/${encodeURIComponent(id)}/actions/${name}`,
      what,
      body,
    );

  /** The media-stream address for this call, signed so only it opens it. */
  function streamUrl(
    callControlId: string,
    callId: string,
    maxSeconds: number,
    now: Date = new Date(),
  ): string {
    const token = signStreamToken(
      {
        callControlId,
        callId,
        expiresAt:
          Math.floor(now.getTime() / 1000)
          + maxSeconds
          + STREAM_TOKEN_GRACE_SECONDS,
        maxSeconds,
        provider: "telnyx",
      },
      config.streamSecret,
    );
    const url = new URL(mediaStreamUrl(config.publicOrigin));
    url.searchParams.set("token", token);
    return url.toString();
  }

  async function hangup(callControlId: string): Promise<void> {
    try {
      await action(callControlId, "hangup", "ending the call");
    } catch (error) {
      // 404/422: the call already ended, which is what was asked for.
      if (carrierStatusIs(error, 404, 422)) return;
      throw error;
    }
  }

  async function execute(
    callControlId: string,
    callId: string | null,
    instructions: readonly CallInstruction[],
  ): Promise<void> {
    for (const step of instructions) {
      switch (step.op) {
        case "connectAgent": {
          if (!callId) {
            throw new CommsError(
              "An owner call reached Mili without its call id.",
              "config",
              "OWNER_CALL_NO_ID",
            );
          }
          if (step.record) {
            // Both sides, from the moment Mili picks up.
            await action(callControlId, "record_start", "recording the call", {
              channels: "dual",
              client_state: encodeClientState({ c: callId, r: "a", rk: 1 }),
              format: "mp3",
            });
          }
          // Bidirectional: the owner's audio comes to the media route as 8 kHz
          // μ-law, and Mili's goes back the same way.
          await action(
            callControlId,
            "streaming_start",
            "putting the owner through to Mili",
            {
              client_state: encodeClientState({ c: callId, r: "a" }),
              stream_bidirectional_codec: "PCMU",
              stream_bidirectional_mode: "rtp",
              stream_track: "inbound_track",
              stream_url: streamUrl(callControlId, callId, step.maxSeconds),
            },
          );
          continue;
        }
        case "hangup":
          await hangup(callControlId);
          return;
      }
    }
  }

  return {
    deleteRecording: async (recordingId) => {
      try {
        await rest(
          "DELETE",
          `/recordings/${encodeURIComponent(recordingId)}`,
          "deleting a recording",
        );
      } catch (error) {
        if (carrierStatusIs(error, 404)) return;
        throw error;
      }
    },
    execute,
    fetchRecording: async (recordingId, options) => {
      // Ask for a fresh download link by id; the one in the callback expires
      // within minutes and is never fetched (SSRF).
      const found = data(
        (
          await rest(
            "GET",
            `/recordings/${encodeURIComponent(recordingId)}`,
            "finding a recording",
          )
        ).json,
      );
      const urls = (found.download_urls ?? {}) as Record<string, unknown>;
      const format = (["mp3", "wav"] as const).find(
        (key) =>
          typeof urls[key] === "string" && urls[key].startsWith("https://"),
      );
      const url = format ? (urls[format] as string) : null;
      if (!format || !url) {
        throw new CommsError(
          "Telnyx gave no download link for the recording.",
          "rejected",
          "TELNYX_NO_DOWNLOAD",
        );
      }
      let response: Response;
      try {
        response = await fetchImpl(url, {
          signal: AbortSignal.timeout(60_000),
        });
      } catch {
        throw new CommsError(
          "The recording didn't download in time.",
          "uncertain",
          "TELNYX_TIMEOUT",
        );
      }
      if (!response.ok) {
        throw new CommsError(
          `The recording download failed (HTTP ${response.status}).`,
          "uncertain",
          `TELNYX_HTTP_${response.status}`,
        );
      }
      return {
        bytes: await readCapped(response, options.maxBytes),
        mimeType: format === "wav" ? "audio/wav" : "audio/mpeg",
      };
    },
    hangup,
    lookupCall: async (callControlId) => {
      try {
        const call = data(
          (
            await rest(
              "GET",
              `/calls/${encodeURIComponent(callControlId)}`,
              "looking up the call",
            )
          ).json,
        );
        const alive = call.is_alive === true;
        const duration = Number(call.call_duration);
        return {
          alive,
          durationSeconds:
            !alive && Number.isFinite(duration) ? duration : null,
        };
      } catch (error) {
        // The call was placed (it has an id), so a 404 means Telnyx has
        // forgotten it: it ended, how is unknown.
        if (carrierStatusIs(error, 404)) {
          return { alive: false, durationSeconds: null };
        }
        throw error;
      }
    },
    placeCall: async (request) => {
      const result = data(
        (
          await rest("POST", "/calls", "the call", {
            client_state: encodeClientState({ c: request.callId, r: "a" }),
            connection_id: config.connectionId,
            from: request.from,
            time_limit_secs: request.timeLimitSeconds,
            timeout_secs: request.timeoutSeconds,
            to: request.to,
            webhook_url: webhookUrl,
            webhook_url_method: "POST",
          })
        ).json,
      );
      const id =
        typeof result.call_control_id === "string"
          ? result.call_control_id
          : null;
      if (!id) {
        throw new CommsError(
          "Telnyx accepted the call but returned no id.",
          "uncertain",
          "TELNYX_NO_ID",
        );
      }
      return { providerCallId: id };
    },
    verifyWebhook: (input) =>
      verifyTelnyxSignature({ ...input, publicKey: config.publicKey }),
  };
}
