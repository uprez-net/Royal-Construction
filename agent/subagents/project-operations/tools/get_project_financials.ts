import { defineTool } from "eve/tools";
import { agentResultEnvelopeSchema } from "@/agent/lib/result-contracts";
import { getProjectFinancialsInputSchema } from "@/agent/lib/project-contracts";
import { getAuthorizedProjectFinancials } from "@/agent/lib/project-operations";
import { forModel } from "@/agent/lib/model-output";

export default defineTool({
  description:
    "Read a project's financials, as the project's Financials section shows them — how the job is tracking: the contract value and each stage's claim and client payments, what every trade package, supplier order and project cost has committed, billed and paid, forecast profit, cash today and its lowest point (funding gap), upcoming payments in and out, bills waiting for approval or unmatched, materials, and the checks that need attention. Contract and profit ex GST; cash inc GST where the source states its tax. Administrators only.",
  inputSchema: getProjectFinancialsInputSchema,
  outputSchema: agentResultEnvelopeSchema,
  toModelOutput: forModel,
  execute(input, ctx) {
    return getAuthorizedProjectFinancials(ctx, input);
  },
});
