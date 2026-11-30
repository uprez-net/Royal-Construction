import { defineTool } from "eve/tools";
import { ownerOnlyApproval } from "@/agent/lib/agent-approval";
import { agentResultEnvelopeSchema } from "@/agent/lib/result-contracts";
import { setActivityPriceInputSchema } from "@/agent/lib/project-contracts";
import { setAuthorizedActivityPrice } from "@/agent/lib/project-operations";
import { forModel } from "@/agent/lib/model-output";

export default defineTool({
  description:
    "Change one activity's quoted price (the milestone budget a variation on it is priced against), using the milestone id and its current budget (as expectedPrice) from get_project. Dollars ex GST, before variations. A parent's price moves with its sub-activities; the stage price stays fixed to the contract. Administrators only; require owner approval.",
  inputSchema: setActivityPriceInputSchema,
  outputSchema: agentResultEnvelopeSchema,
  toModelOutput: forModel,
  approval: ownerOnlyApproval(),
  label: { start: () => "Reprice activity" },
  execute(input, ctx) {
    return setAuthorizedActivityPrice(ctx, input);
  },
});
