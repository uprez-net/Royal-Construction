import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test, vi } from "vitest";

import { withHeartbeat } from "@/lib/http/stream-heartbeat";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** A source the test writes to and closes by hand. */
function manualSource() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });
  return {
    stream,
    write: (text: string) => controller.enqueue(encoder.encode(text)),
    close: () => controller.close(),
    fail: (error: Error) => controller.error(error),
  };
}

async function readAll(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  let text = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) return text;
    text += decoder.decode(value);
  }
}

describe("withHeartbeat", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test("passes events through and sends blank lines while the source is quiet", async () => {
    const source = manualSource();
    const done = readAll(withHeartbeat(source.stream, 1000));

    source.write('{"type":"stage"}\n');
    await vi.advanceTimersByTimeAsync(2500);
    source.write('{"type":"result"}\n');
    source.close();

    const text = await done;
    assert.equal(text, '{"type":"stage"}\n\n\n{"type":"result"}\n');
    // Only the two events are lines with content: the heartbeat never adds one.
    assert.deepEqual(
      text.split("\n").filter((line) => line.trim()),
      ['{"type":"stage"}', '{"type":"result"}'],
    );
  });

  test("stops beating once the source ends", async () => {
    const source = manualSource();
    const done = readAll(withHeartbeat(source.stream, 1000));
    source.close();
    assert.equal(await done, "");
    assert.equal(vi.getTimerCount(), 0);
  });

  test("passes a source failure on and stops beating", async () => {
    const source = manualSource();
    const done = readAll(withHeartbeat(source.stream, 1000));
    source.fail(new Error("run stream failed"));
    await assert.rejects(done, /run stream failed/);
    assert.equal(vi.getTimerCount(), 0);
  });

  test("cancelling the response cancels the source and the timer", async () => {
    let cancelled = false;
    const source = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });
    const stream = withHeartbeat(source, 1000);
    await stream.cancel("client went away");
    assert.equal(cancelled, true);
    assert.equal(vi.getTimerCount(), 0);
  });
});
