// Waiting, in-process. The service is one long-lived process, so the app's
// durable workflow sleeps become plain timers; what a restart loses, the
// hourly backstop (src/jobs/backstop.ts) finds again in the database.

export type Sleep = (ms: number) => Promise<void>;

export const sleep: Sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms).unref();
  });

export const SECOND = 1_000;
export const MINUTE = 60 * SECOND;
