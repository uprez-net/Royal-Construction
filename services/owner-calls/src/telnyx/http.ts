import { CommsError } from "../lib/comms.js";

// One Telnyx REST call, classified (the app's lib/comms/http.ts).
//
//   2xx                    → the parsed body
//   4xx other than 429     → `rejected`: the carrier refused, nothing happened
//   429, 5xx, timeout,     → `uncertain`: it may have happened; never retried
//   reset after sending
//   never connected        → `rejected`: nothing left this server
//
// No automatic retries anywhere: a retry is how the owner's phone rings twice.

export type Fetch = typeof fetch;

export const CARRIER_TIMEOUT_MS = 15_000;

/** Socket errors that mean the request never left this server. */
const UNREACHABLE = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "UND_ERR_CONNECT_TIMEOUT",
  "ERR_INVALID_URL",
]);

function causeCode(error: unknown): string | null {
  const cause = (error as { cause?: { code?: unknown } } | null)?.cause;
  return typeof cause?.code === "string" ? cause.code : null;
}

export type CarrierResponse = {
  readonly status: number;
  readonly text: string;
  readonly json: unknown;
};

export async function carrierRequest(
  fetchImpl: Fetch,
  request: {
    readonly method: "GET" | "POST" | "DELETE";
    readonly url: string;
    readonly headers: Record<string, string>;
    readonly body?: string;
    /** What a log line or an operator message calls this call. */
    readonly what: string;
    readonly timeoutMs?: number;
  },
  /** Pull the carrier's own error code and message out of an error body. */
  describe: (json: unknown) => { code: string | null; message: string | null },
): Promise<CarrierResponse> {
  let response: Response;
  try {
    response = await fetchImpl(request.url, {
      body: request.body,
      headers: request.headers,
      method: request.method,
      signal: AbortSignal.timeout(request.timeoutMs ?? CARRIER_TIMEOUT_MS),
    });
  } catch (error) {
    const code = causeCode(error);
    if (code && UNREACHABLE.has(code)) {
      throw new CommsError(
        `The phone provider couldn't be reached, so nothing was sent (${request.what}).`,
        "rejected",
        "TELNYX_UNREACHABLE",
      );
    }
    throw new CommsError(
      `The phone provider didn't answer in time (${request.what}); it may or may not have acted.`,
      "uncertain",
      "TELNYX_TIMEOUT",
    );
  }
  const text = await response.text().catch(() => "");
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (response.ok) return { json, status: response.status, text };

  const described = describe(json);
  const providerCode = `TELNYX_${described.code ?? `HTTP_${response.status}`}`;
  const definite =
    response.status >= 400 && response.status < 500 && response.status !== 429;
  throw new CommsError(
    definite
      ? `The phone provider refused ${request.what}${described.message ? `: ${described.message}` : "."}`
      : `The phone provider failed while handling ${request.what} (HTTP ${response.status}); it may or may not have acted.`,
    definite ? "rejected" : "uncertain",
    providerCode,
    response.status,
  );
}

/**
 * Read at most `maxBytes` of a body, counting as it arrives (Content-Length
 * can be missing or wrong), or throw a definite refusal.
 */
export async function readCapped(
  response: Pick<Response, "headers" | "body">,
  maxBytes: number,
): Promise<Uint8Array> {
  const tooLarge = () =>
    new CommsError(
      "The recording is larger than the service keeps.",
      "rejected",
      "TELNYX_TOO_LARGE",
    );
  const declared = Number(response.headers.get("content-length") ?? Number.NaN);
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw tooLarge();
  }
  if (!response.body) return new Uint8Array(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = (await reader.read()) as {
      done: boolean;
      value: Uint8Array;
    };
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw tooLarge();
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}
