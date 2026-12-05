import assert from "node:assert/strict";
import { describe, test } from "vitest";

import {
  followNdjsonStream,
  reconnectDelayMs,
} from "@/lib/http/follow-ndjson-stream";

const encoder = new TextEncoder();

/**
 * A response whose body sends `chunks`, then either ends or — like a
 * connection the network closed mid-run — errors.
 */
function streamResponse(chunks: string[], dropWith?: Error) {
  const queue = [...chunks];
  // One chunk per read: an error raised while chunks are still queued would
  // discard them, which is not what a dropped connection does to bytes the
  // client has already read.
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = queue.shift();
      if (chunk !== undefined) controller.enqueue(encoder.encode(chunk));
      else if (dropWith) controller.error(dropWith);
      else controller.close();
    },
  });
  return new Response(body, { status: 200 });
}

function fakeFetch(responses: Array<Response | Error>) {
  const urls: string[] = [];
  const impl = (async (input: RequestInfo | URL) => {
    urls.push(String(input));
    const next = responses.shift();
    if (!next) throw new Error("no more responses");
    if (next instanceof Error) throw next;
    return next;
  }) as typeof fetch;
  return { impl, urls };
}

const noWait = async () => {};

describe("followNdjsonStream", () => {
  test("a dropped connection resumes from the last whole event, and nothing is read twice", async () => {
    const { impl, urls } = fakeFetch([
      // Two events, a heartbeat, then half an event when the connection drops.
      streamResponse(
        ['{"n":1}\n{"n":2}\n', "\n", '{"n":3'],
        new TypeError("network error"),
      ),
      // The reconnect resends event 3 whole, then the run closes the stream.
      streamResponse(['{"n":3}\n', '{"n":4}\n']),
    ]);
    const lines: string[] = [];
    const indexes: number[] = [];
    const drops: number[] = [];

    const outcome = await followNdjsonStream({
      url: (startIndex) => `/api/resume-stream/run?startIndex=${startIndex}`,
      startIndex: 0,
      signal: new AbortController().signal,
      onLine: (line, nextIndex) => {
        lines.push(line);
        indexes.push(nextIndex);
      },
      onDrop: ({ startIndex }) => drops.push(startIndex),
      fetchImpl: impl,
      wait: noWait,
    });

    assert.deepEqual(outcome, { kind: "ended", startIndex: 4 });
    assert.deepEqual(lines, ['{"n":1}', '{"n":2}', '{"n":3}', '{"n":4}']);
    assert.deepEqual(indexes, [1, 2, 3, 4]);
    assert.deepEqual(drops, [2]);
    assert.deepEqual(urls, [
      "/api/resume-stream/run?startIndex=0",
      "/api/resume-stream/run?startIndex=2",
    ]);
  });

  test("resumes from where an earlier follow left off", async () => {
    const { impl, urls } = fakeFetch([streamResponse(['{"n":6}\n'])]);
    const outcome = await followNdjsonStream({
      url: (startIndex) => `s?startIndex=${startIndex}`,
      startIndex: 5,
      signal: new AbortController().signal,
      onLine: () => {},
      fetchImpl: impl,
      wait: noWait,
    });
    assert.deepEqual(outcome, { kind: "ended", startIndex: 6 });
    assert.deepEqual(urls, ["s?startIndex=5"]);
  });

  test("a refusal is not retried", async () => {
    const { impl, urls } = fakeFetch([new Response(null, { status: 404 })]);
    const outcome = await followNdjsonStream({
      url: () => "s",
      startIndex: 0,
      signal: new AbortController().signal,
      onLine: () => {},
      fetchImpl: impl,
      wait: noWait,
    });
    assert.deepEqual(outcome, { kind: "refused", startIndex: 0, status: 404 });
    assert.equal(urls.length, 1);
  });

  test("gives up after the reconnects in a row run out, and says why", async () => {
    const { impl, urls } = fakeFetch([
      new TypeError("network error"),
      new Response(null, { status: 502 }),
      new TypeError("network error"),
    ]);
    const outcome = await followNdjsonStream({
      url: () => "s",
      startIndex: 0,
      signal: new AbortController().signal,
      onLine: () => {},
      maxAttempts: 2,
      fetchImpl: impl,
      wait: noWait,
    });
    assert.equal(outcome.kind, "gave-up");
    assert.match(
      outcome.kind === "gave-up" ? outcome.message : "",
      /network error/,
    );
    assert.equal(urls.length, 3);
  });

  test("an event resets the count, so a long run can drop more than the cap", async () => {
    const drop = () =>
      streamResponse(['{"n":1}\n'], new TypeError("network error"));
    const { impl, urls } = fakeFetch([
      drop(),
      drop(),
      drop(),
      streamResponse(['{"n":1}\n']),
    ]);
    const outcome = await followNdjsonStream({
      url: () => "s",
      startIndex: 0,
      signal: new AbortController().signal,
      onLine: () => {},
      maxAttempts: 1,
      fetchImpl: impl,
      wait: noWait,
    });
    assert.equal(outcome.kind, "ended");
    assert.equal(urls.length, 4);
  });

  test("aborting while waiting to reconnect stops without another request", async () => {
    const controller = new AbortController();
    const { impl, urls } = fakeFetch([new TypeError("network error")]);
    const outcome = await followNdjsonStream({
      url: () => "s",
      startIndex: 0,
      signal: controller.signal,
      onLine: () => {},
      fetchImpl: impl,
      wait: async () => controller.abort(),
    });
    assert.equal(outcome.kind, "aborted");
    assert.equal(urls.length, 1);
  });

  test("backs off up to eight seconds", () => {
    assert.deepEqual(
      [1, 2, 3, 4, 5, 6].map(reconnectDelayMs),
      [1000, 2000, 4000, 8000, 8000, 8000],
    );
  });
});
