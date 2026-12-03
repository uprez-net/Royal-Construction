import assert from "node:assert/strict";

import type { WAVersion } from "baileys";
import { test } from "vitest";

import { waVersionSource } from "../src/whatsapp/wa-version.js";

// WhatsApp refuses to link a device that announces an old web version (405
// before any QR), so the bridge announces the current one, and never fails a
// connection because the lookup did.

const silent = { info: () => undefined, warn: () => undefined };

function fetcher(answers: (WAVersion | Error | "no-revision")[]) {
  let calls = 0;
  const fetchLatest = async () => {
    const answer = answers[Math.min(calls, answers.length - 1)];
    calls += 1;
    if (answer instanceof Error) throw answer;
    if (answer === "no-revision") {
      return {
        error: { message: "Could not find client revision" },
        isLatest: false,
        version: [2, 3000, 1] as WAVersion,
      };
    }
    return { isLatest: true, version: answer };
  };
  return { calls: () => calls, fetchLatest };
}

test("announces WhatsApp Web's current version, looked up once per window", async () => {
  let clock = 0;
  const f = fetcher([[2, 3000, 1057127479]]);
  const current = waVersionSource({
    fetchLatest: f.fetchLatest as never,
    log: silent,
    now: () => clock,
    ttlMs: 1000,
  });
  assert.deepEqual(await current(), [2, 3000, 1057127479]);
  clock = 999;
  assert.deepEqual(await current(), [2, 3000, 1057127479]);
  assert.equal(f.calls(), 1);
  clock = 1000;
  await current();
  assert.equal(f.calls(), 2, "looked up again once the window has passed");
});

test("a failed lookup keeps the last version that worked", async () => {
  let clock = 0;
  const f = fetcher([[2, 3000, 5], new Error("offline"), "no-revision"]);
  const current = waVersionSource({
    fetchLatest: f.fetchLatest as never,
    log: silent,
    now: () => clock,
    ttlMs: 10,
  });
  assert.deepEqual(await current(), [2, 3000, 5]);
  clock = 20;
  assert.deepEqual(await current(), [2, 3000, 5]);
  clock = 40;
  assert.deepEqual(await current(), [2, 3000, 5]);
});

test("with no lookup ever working, Baileys keeps its own default", async () => {
  const warnings: string[] = [];
  const current = waVersionSource({
    fetchLatest: fetcher([new Error("offline")]).fetchLatest as never,
    log: {
      info: () => undefined,
      warn: (_: unknown, msg: string) => warnings.push(msg),
    } as never,
  });
  assert.equal(await current(), undefined);
  assert.equal(warnings.length, 1, "the failure is logged, not thrown");
});
