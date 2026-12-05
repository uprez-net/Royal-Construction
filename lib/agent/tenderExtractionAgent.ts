import {
  generateText,
  NoObjectGeneratedError,
  Output,
  TypeValidationError,
  NoOutputGeneratedError,
} from "ai";
import { gateway, TEXT_MODEL_ID } from "@/lib/model";
import { BUILDER_IDENTITY } from "@/lib/domain/identity/builder";
import { withoutBuilderDetails } from "@/lib/domain/projects/owners";
import {
  projectExtractionSchema,
  type ProjectExtractionData,
} from "@/types/project-extraction";
import {
  buildTenderExtractionPrompt,
  TENDER_EXTRACTION_SYSTEM_PROMPT,
} from "./tender-extraction-prompts";

/**
 * The longest one chunk's model call may run before it is abandoned.
 *
 * Without it a stalled gateway request held its workflow step open until the
 * function itself was killed, so project creation sat on "Running structured
 * extraction" for a quarter of an hour and more. A chunk is at most
 * MODEL_CHUNK_CHAR_LIMIT characters of each document (lib/workflow/project.ts);
 * on TEXT_MODEL_ID that is well under a minute, so this only ends a call that
 * has stopped. The step retries a timed-out call once.
 */
export const TENDER_EXTRACTION_TIMEOUT_MS = 180_000;

export type TenderExtractionChunkInput = {
  tenderMarkdown: string;
  contractMarkdown: string;
  tenderFileName: string;
  contractFileName: string;
  leadInfo?: string;
};

export type TenderExtractionChunkResult = {
  extraction: ProjectExtractionData;
  message: string;
  ok: boolean;
};

export async function handleTenderExtractionGeneration(
  input: TenderExtractionChunkInput,
): Promise<TenderExtractionChunkResult> {
  try {
    const { output } = await generateText({
      model: gateway(TEXT_MODEL_ID),
      timeout: TENDER_EXTRACTION_TIMEOUT_MS,
      system: TENDER_EXTRACTION_SYSTEM_PROMPT,
      output: Output.object({ schema: projectExtractionSchema }),
      prompt: buildTenderExtractionPrompt(input),
    });

    const extraction = projectExtractionSchema.parse(output);
    // The prompt says the builder is never an owner; this is the check that
    // does not depend on the model having listened.
    const owners = withoutBuilderDetails(extraction.legalAdministrationOwners);
    const notes = [
      owners.droppedRows > 0
        ? `Left ${BUILDER_IDENTITY.tradingName} out of the owners — it is the builder, not a client.`
        : "",
      owners.clearedDetails > 0
        ? `Cleared ${owners.clearedDetails} builder contact detail${owners.clearedDetails === 1 ? "" : "s"} from the owners; fill in each owner's own.`
        : "",
    ].filter(Boolean);

    return {
      extraction: { ...extraction, legalAdministrationOwners: owners.owners },
      message: [
        "Tender and contract fields extracted successfully.",
        ...notes,
      ].join(" "),
      ok: true,
    };
  } catch (error) {
    if (
      NoObjectGeneratedError.isInstance(error)
      || TypeValidationError.isInstance(error)
      || NoOutputGeneratedError.isInstance(error)
    ) {
      return {
        extraction: projectExtractionSchema.parse({}),
        message: `Structured extraction was incomplete: ${error.message}`,
        ok: false,
      };
    }

    throw error;
  }
}
