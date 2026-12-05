// Keeps a long-lived NDJSON response from looking idle.
//
// /api/resume-stream holds a workflow's progress stream open for as long as
// the run lasts.

/**
 * How often a blank line goes down an open stream. A run can go a minute and
 * more without an event (an OCR retry is up to 75 s). The office saw the
 * stream cut mid-run with ERR_CONNECTION_CLOSED; a response silent that long
 * is the likeliest thing for a proxy on the way to drop, so it is never left
 * silent. The client also reconnects from its last event when a stream drops
 * anyway (context/WorkFlowStatusContext.tsx). It skips blank lines, and does
 * not count them towards its startIndex.
 */
export const HEARTBEAT_MS = 15_000;
const HEARTBEAT = new TextEncoder().encode("\n");

export function withHeartbeat(
  source: ReadableStream<Uint8Array>,
  intervalMs = HEARTBEAT_MS,
) {
  const reader = source.getReader();
  let timer: ReturnType<typeof setInterval> | undefined;
  const stop = () => {
    if (timer !== undefined) clearInterval(timer);
    timer = undefined;
  };
  return new ReadableStream<Uint8Array>({
    start(controller) {
      timer = setInterval(() => {
        try {
          controller.enqueue(HEARTBEAT);
        } catch {
          stop();
        }
      }, intervalMs);
    },
    async pull(controller) {
      try {
        const { value, done } = await reader.read();
        if (done) {
          stop();
          controller.close();
          return;
        }
        controller.enqueue(value);
      } catch (error) {
        stop();
        controller.error(error);
      }
    },
    cancel(reason) {
      stop();
      return reader.cancel(reason);
    },
  });
}
