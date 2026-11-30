import assert from "node:assert/strict";
import { describe, test } from "vitest";

import {
  resolveStagePrices,
  stageCommercials,
} from "@/lib/domain/project-finance/stage-prices";

describe("stage price pegged to the contract", () => {
  // A $110,000 contract inc GST: Frame is 25% of it by the standard schedule.
  const prices = resolveStagePrices({
    gstIncluded: true,
    paymentStages: null,
    totalBudget: 110_000,
  });

  test("the stage claim is the Milestones tab's, brought to ex GST", () => {
    assert.deepEqual(prices.Frame, {
      claimCents: 2_750_000,
      exGstCents: 2_500_000,
      gstIncluded: true,
      percentage: 25,
    });
  });

  test("the contract's own schedule wins over the standard one", () => {
    const own = resolveStagePrices({
      gstIncluded: false,
      paymentStages: [{ amount: 30_000, label: "Frame 30%", percentage: 30 }],
      totalBudget: 100_000,
    });
    assert.equal(own.Frame?.exGstCents, 3_000_000);
    assert.equal(own.Frame?.percentage, 30);
  });

  test("no budget leaves every stage unpriced rather than at $0", () => {
    assert.deepEqual(
      resolveStagePrices({
        gstIncluded: true,
        paymentStages: null,
        totalBudget: 0,
      }),
      {},
    );
  });
});

describe("reading the contract's claim schedule", () => {
  test("no commercials is a readable contract with nothing in it", () => {
    assert.deepEqual(stageCommercials({}), { ok: true, value: null });
    assert.deepEqual(stageCommercials(null), { ok: true, value: null });
  });

  test("a malformed schedule is reported, not thrown", () => {
    assert.deepEqual(
      stageCommercials({
        commercialsAndClaims: { paymentStages: "thirty percent" },
      }),
      { gstIncluded: null, ok: false },
    );
  });

  test("a malformed schedule keeps whether the contract sum includes GST", () => {
    assert.deepEqual(
      stageCommercials({
        commercialsAndClaims: {
          gstIncluded: true,
          paymentStages: "thirty percent",
        },
      }),
      { gstIncluded: true, ok: false },
    );
  });
});
