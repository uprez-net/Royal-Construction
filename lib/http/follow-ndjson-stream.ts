// Follows a resumable NDJSON stream (/api/resume-stream) to its end.
//
// A dropped connection (ERR_CONNECTION_CLOSED mid-run) is not the end of a
// workflow run: this reopens the stream from the last event received, with
// backoff. Only the server ending the response, which it does when the run
// closes its stream, means it is over. Blank lines are the route's heartbeat
// (lib/http/stream-heartbeat.ts): skipped, and not counted as events.

export type FollowOutcome =
  /** The server ended the stream: the run closed it. */
  | { kind: "ended"; startIndex: number }
  /** The caller aborted (a new run, the modal closed). */
  | { kind: "aborted"; startIndex: number }
  /** A 4xx: not signed in, or not this user's run. Retrying will not help. */
  | { kind: "refused"; startIndex: number; status: number }
  /** Kept dropping; gave up after `maxAttempts` reconnects in a row. */
  | { kind: "gave-up"; startIndex: number; message: string };

export type FollowOptions = {
  url: (startIndex: number) => string;
  /** Events already received; the first request resumes from here. */
  startIndex: number;
  signal: AbortSignal;
  /** Each event line, with the index the next request would resume from. */
  onLine: (line: string, nextIndex: number) => void;
  onConnected?: () => void;
  onDrop?: (drop: {
    message: string;
    attempt: number;
    maxAttempts: number;
    startIndex: number;
  }) => void;
  /** Reconnects in a row before giving up; any event resets the count. */
  maxAttempts?: number;
  fetchImpl?: typeof fetch;
  wait?: (ms: number, signal: AbortSignal) => Promise<void>;
};

export const STREAM_RECONNECT_ATTEMPTS = 5;

export function reconnectDelayMs(attempt: number) {
  return Math.min(1000 * 2 ** (attempt - 1), 8000);
}

export function waitUnlessAborted(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function isAbort(error: unknown, signal: AbortSignal) {
  return (
    signal.aborted
    || (error instanceof DOMException && error.name === "AbortError")
  );
}

export async function followNdjsonStream(
  options: FollowOptions,
): Promise<FollowOutcome> {
  const {
    url,
    signal,
    onLine,
    onConnected,
    onDrop,
    maxAttempts = STREAM_RECONNECT_ATTEMPTS,
    fetchImpl = fetch,
    wait = waitUnlessAborted,
  } = options;
  let startIndex = options.startIndex;
  let failures = 0;

  while (!signal.aborted) {
    try {
      const res = await fetchImpl(url(startIndex), { method: "GET", signal });
      if (res.status >= 400 && res.status < 500) {
        return { kind: "refused", startIndex, status: res.status };
      }
      if (!res.ok || !res.body) {
        throw new Error(
          `Unable to connect to workflow stream (${res.status}).`,
        );
      }

      onConnected?.();
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { value, done } = await reader.read();
        if (done) return { kind: "ended", startIndex };

        buffer += decoder.decode(value, { stream: true });
        const parts = buffer.split("\n");
        // A line cut off by a drop stays unread; the reconnect resends it.
        buffer = parts.pop() || "";

        for (const line of parts) {
          if (!line.trim()) continue;
          startIndex += 1;
          failures = 0;
          onLine(line, startIndex);
        }
      }
    } catch (error) {
      if (isAbort(error, signal)) return { kind: "aborted", startIndex };
      const message =
        error instanceof Error ? error.message : "Stream connection failed.";
      failures += 1;
      if (failures > maxAttempts) {
        return { kind: "gave-up", startIndex, message };
      }
      onDrop?.({ message, attempt: failures, maxAttempts, startIndex });
      await wait(reconnectDelayMs(failures), signal);
    }
  }
  return { kind: "aborted", startIndex };
}
