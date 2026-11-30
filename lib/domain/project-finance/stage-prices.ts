import { ProjectStage } from "@prisma/client";
import { z } from "zod";

import { paymentStageSchema } from "@/lib/agent/projectExtraction-validators";
import { resolveStageClaims } from "@/lib/projects/stage-claim";
import type { ProjectPaymentStage } from "@/types/project-flow";

import type { Cents } from "../tradies/billing-rules";
import { GST_RATE } from "../projects/variation-rules";

/** A stage's price, as the contract's claim schedule fixes it. */
export type StagePrice = {
  /** Percentage points of the contract (15 for 15%), as the Milestones tab shows. */
  readonly percentage: number | null;
  /** The claim as the contract states it: inc GST when `gstIncluded`. */
  readonly claimCents: Cents;
  readonly gstIncluded: boolean;
  /** The claim ex GST. */
  readonly exGstCents: Cents;
};

/**
 * Each stage's contract price, from the project's claim schedule.
 *
 * Resolved through `resolveStageClaims`, the one rule the Milestones tab and
 * the stage invoice already share, so the Financials section cannot price a
 * stage differently from what the client is billed for it. The claim is
 * converted to ex GST when the contract sum includes GST -- the same
 * `gstIncluded` reading the stage invoice uses for its line amounts. A stage
 * with no knowable claim is left out rather than priced at $0.
 */
export function resolveStagePrices(input: {
  readonly paymentStages: readonly ProjectPaymentStage[] | null | undefined;
  readonly totalBudget: number;
  readonly gstIncluded: boolean | null | undefined;
}): Partial<Record<ProjectStage, StagePrice>> {
  const claims = resolveStageClaims(input.paymentStages, input.totalBudget);
  const gstIncluded = Boolean(input.gstIncluded);
  const prices: Partial<Record<ProjectStage, StagePrice>> = {};
  for (const stage of Object.values(ProjectStage)) {
    const { claim, percentage } = claims[stage];
    if (claim === null || !Number.isFinite(claim) || claim <= 0) continue;
    const claimCents = Math.round(claim * 100);
    prices[stage] = {
      claimCents,
      exGstCents: gstIncluded
        ? Math.round(claimCents / (1 + GST_RATE))
        : claimCents,
      gstIncluded,
      percentage,
    };
  }
  return prices;
}

// `Project.requirements` is JSON. Only the two fields stage prices need are
// read, and checked: a malformed `paymentStages` would otherwise throw while
// the Financials section loads.
const stageCommercialsSchema = z.object({
  gstIncluded: z.boolean().nullable().optional(),
  paymentStages: z.array(paymentStageSchema).nullable().optional(),
});

export function stageCommercials(
  requirements: unknown,
):
  | { ok: true; value: z.infer<typeof stageCommercialsSchema> | null }
  | { ok: false; gstIncluded: boolean | null } {
  const commercials =
    requirements && typeof requirements === "object"
      ? (requirements as { commercialsAndClaims?: unknown })
          .commercialsAndClaims
      : undefined;
  if (commercials === undefined || commercials === null) {
    return { ok: true, value: null };
  }
  const parsed = stageCommercialsSchema.safeParse(commercials);
  if (parsed.success) return { ok: true, value: parsed.data };
  // A malformed schedule falls back to the standard one, but whether the
  // contract sum includes GST is read on its own: the stage invoice reads it
  // regardless, and the ex GST conversion must agree with it.
  const gst = stageCommercialsSchema.shape.gstIncluded.safeParse(
    (commercials as { gstIncluded?: unknown }).gstIncluded,
  );
  return { gstIncluded: gst.success ? (gst.data ?? null) : null, ok: false };
}
