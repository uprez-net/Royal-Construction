import { reportWorkflowError } from "@/lib/workflow/report-failure";
import { processPDFWithMistral } from "@/lib/ocr";
import {
  handleTenderExtractionGeneration,
  type TenderExtractionChunkInput,
  type TenderExtractionChunkResult,
} from "@/lib/agent/tenderExtractionAgent";
import {
  createEmptyProjectExtractionData,
  projectExtractionSchema,
  type ProjectExtractionData,
} from "@/types/project-extraction";
import {
  EXTRACTION_PROGRESS,
  formatCharacterCount,
  formatDuration,
  isFilledExtractionValue,
  summariseExtraction,
  type ExtractionActivity,
  type ExtractionStage,
} from "@/lib/projects/extraction-progress";
import { getStepMetadata, getWritable, sleep } from "workflow";
import { findLeadById } from "@/lib/data/leads";
import { ObjectToMarkdown } from "@/utils/converter";
import {
  isBlankExtractedOwner,
  mergeExtractedOwners,
} from "@/lib/projects/extracted-owners";
import pLimit from "p-limit";
import type { OCRPageObject } from "@mistralai/mistralai/models/components";

const CHUNK_CONCURRENCY = 4;
const limit = pLimit(CHUNK_CONCURRENCY);

const OCR_TIMEOUT_MS = 75_000;
const OCR_MAX_RETRIES = 3;
const MODEL_CHUNK_CHAR_LIMIT = 40_000;
// The model call has its own timeout (TENDER_EXTRACTION_TIMEOUT_MS). One retry
// covers a call that stalled; the default three would keep the office waiting
// four timeouts on a part before the review opens.
const CHUNK_MAX_RETRIES = 1;

// Everything written to the client stream goes through this union so the
// consumer only ever has to switch on `type`.
export type TenderExtractionWorkflowStreamEvent =
  | { type: "stage"; stage: ExtractionStage; index: number; total: number }
  | { type: "activity"; activity: ExtractionActivity }
  | { type: "result"; result: TenderExtractionResult }
  | { type: "error"; message: string };

export type TenderExtractionInput = {
  tenderUrl: string;
  contractUrl: string;
  tenderFileName: string;
  contractFileName: string;
  leadId: number;
};

export type TenderExtractionResult = {
  status: "success" | "partial" | "error";
  extracted: ProjectExtractionData;
  message: string;
  error?: string;
  autoFilledCount: number;
  totalFields: number;
};

// ---------------------------------------------------------------------------
// Pure helpers — deterministic, no I/O, safe to run directly inside the
// workflow function body (no 'use step' needed).
// ---------------------------------------------------------------------------

function normalizePageMarkdown(page: OCRPageObject, index: number) {
  let pageInfo = `\n\n--- PAGE ${index + 1} ---\n\n${page.markdown.trim()}\n\n`;
  //append table data and image anotations
  pageInfo +=
    page.tables
      ?.map((table) => `\n\n--- TABLE ---\n\n${table.content.trim()}\n\n`)
      .join("") ?? "";
  pageInfo +=
    page.images
      ?.map(
        (image) => `\n\n--- IMAGE ---\n\n${image.imageAnnotation ?? ""}\n\n`,
      )
      .join("") ?? "";

  return pageInfo;
}

function pageBlocksToMarkdown(pages: OCRPageObject[]) {
  const pageArray = Array.isArray(pages) ? pages : pages ? [pages] : [];
  return pageArray
    .map((page, index) => normalizePageMarkdown(page, index))
    .join("\n");
}

function chunkMarkdown(markdown: string, maxChars: number) {
  if (markdown.length <= maxChars) {
    return [markdown];
  }
  const chunks: string[] = [];
  let start = 0;
  while (start < markdown.length) {
    let end = Math.min(start + maxChars, markdown.length);
    if (end < markdown.length) {
      const newline = markdown.lastIndexOf("\n", end);
      if (newline > start + Math.floor(maxChars / 2)) {
        end = newline;
      }
    }
    chunks.push(markdown.slice(start, end).trim());
    start = end;
  }
  return chunks.filter(Boolean);
}

function mergeExtraction(
  base: ProjectExtractionData,
  next: Partial<ProjectExtractionData>,
) {
  const merged: ProjectExtractionData = { ...base };
  for (const [key, value] of Object.entries(next) as Array<
    [
      keyof ProjectExtractionData,
      ProjectExtractionData[keyof ProjectExtractionData],
    ]
  >) {
    // Not "last answer wins": a later chunk's owners are usually the parties
    // on its signature page — the builder among them. See extracted-owners.ts.
    if (key === "legalAdministrationOwners") {
      merged.legalAdministrationOwners = mergeExtractedOwners(
        merged.legalAdministrationOwners,
        (value as ProjectExtractionData["legalAdministrationOwners"]) ?? [],
      );
      continue;
    }
    if (Array.isArray(value)) {
      if (value.length > 0) merged[key] = value as never;
      continue;
    }
    if (typeof value === "string") {
      if (value.trim().length > 0) merged[key] = value as never;
      continue;
    }
    if (typeof value === "number") {
      if (Number.isFinite(value)) merged[key] = value as never;
      continue;
    }
    if (typeof value === "boolean") {
      merged[key] = value as never;
    }
  }
  return merged;
}

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(
        new Error(`${label} timed out after ${Math.ceil(timeoutMs / 1000)}s.`),
      );
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function sectionStats(extracted: Partial<ProjectExtractionData>) {
  return summariseExtraction(extracted)
    .sections.filter((section) => section.filled > 0)
    .map((section) => `${section.title} ${section.filled}/${section.total}`);
}

// ---------------------------------------------------------------------------
// Steps — every side-effecting/non-deterministic operation (OCR calls, model
// calls, stream writes) lives in a 'use step' function so it's checkpointed
// and replay-safe.
// ---------------------------------------------------------------------------

async function writeEvent(data: TenderExtractionWorkflowStreamEvent) {
  const writer = getWritable<TenderExtractionWorkflowStreamEvent>().getWriter();
  try {
    await writer.write(data);
  } finally {
    writer.releaseLock();
  }
}

// Called from inside a step, so a progress line costs no extra step. A line
// that fails to write must not fail the work it describes.
async function reportActivity(activity: ExtractionActivity) {
  try {
    await writeEvent({ type: "activity", activity });
  } catch (error) {
    console.warn(`Failed to write extraction progress: ${errorText(error)}`);
  }
}

async function ocrDocument(
  url: string,
  label: string,
  stage: ExtractionStage,
  fileName: string,
) {
  "use step";
  const { attempt } = getStepMetadata();
  const startedAt = Date.now();
  const activity = {
    id: `ocr-${stage}`,
    stage,
    label: `OCR ${fileName}`,
  };
  await reportActivity({
    ...activity,
    state: "running",
    startedAt: new Date(startedAt).toISOString(),
    detail:
      attempt > 1
        ? `Attempt ${attempt} of ${OCR_MAX_RETRIES + 1}`
        : "Sending the PDF to OCR",
  });
  try {
    const pages = await withTimeout(
      processPDFWithMistral(url),
      OCR_TIMEOUT_MS,
      label,
    );
    const markdown = pageBlocksToMarkdown(pages);
    const pageList = Array.isArray(pages) ? pages : [];
    const tables = pageList.reduce(
      (sum, page) => sum + (page.tables?.length ?? 0),
      0,
    );
    const images = pageList.reduce(
      (sum, page) => sum + (page.images?.length ?? 0),
      0,
    );
    const durationMs = Date.now() - startedAt;
    await reportActivity({
      ...activity,
      state: markdown.trim() ? "done" : "failed",
      durationMs,
      detail: markdown.trim()
        ? `Read in ${formatDuration(durationMs)}`
        : "OCR returned no readable text",
      stats: [
        `${pageList.length} page${pageList.length === 1 ? "" : "s"}`,
        formatCharacterCount(markdown.length),
        ...(tables > 0 ? [`${tables} table${tables === 1 ? "" : "s"}`] : []),
        ...(images > 0 ? [`${images} image${images === 1 ? "" : "s"}`] : []),
      ],
    });
    return markdown;
  } catch (error) {
    const willRetry = attempt <= OCR_MAX_RETRIES;
    await reportActivity({
      ...activity,
      state: willRetry ? "retrying" : "failed",
      durationMs: Date.now() - startedAt,
      detail: `Attempt ${attempt} failed: ${errorText(error)}${willRetry ? " — retrying" : ""}`,
    });
    throw error;
  }
}
ocrDocument.maxRetries = OCR_MAX_RETRIES;

async function runChunkedExtraction(
  chunkInput: TenderExtractionChunkInput,
  part: number,
  partCount: number,
) {
  "use step";
  const { attempt } = getStepMetadata();
  const startedAt = Date.now();
  const activity = {
    id: `part-${part}`,
    stage: "Running structured extraction" as const,
    label:
      partCount > 1
        ? `Extracting part ${part} of ${partCount}`
        : "Extracting fields",
  };
  const inputStats = [
    chunkInput.tenderMarkdown
      ? `Tender ${formatCharacterCount(chunkInput.tenderMarkdown.length)}`
      : "",
    chunkInput.contractMarkdown
      ? `Contract ${formatCharacterCount(chunkInput.contractMarkdown.length)}`
      : "",
    chunkInput.leadInfo
      ? `Lead ${formatCharacterCount(chunkInput.leadInfo.length)}`
      : "",
  ].filter(Boolean);
  await reportActivity({
    ...activity,
    state: "running",
    startedAt: new Date(startedAt).toISOString(),
    detail:
      attempt > 1
        ? `Attempt ${attempt} of ${CHUNK_MAX_RETRIES + 1}`
        : "Waiting for the model",
    stats: inputStats,
  });
  try {
    const result = await handleTenderExtractionGeneration(chunkInput);
    const durationMs = Date.now() - startedAt;
    // Counted as the merge will count them: a row with nothing in it is
    // nobody, so it is neither an owner nor a filled field here.
    const partOwners = (
      result.extraction.legalAdministrationOwners ?? []
    ).filter((owner) => !isBlankExtractedOwner(owner));
    const counted = {
      ...result.extraction,
      legalAdministrationOwners: partOwners,
    };
    const found = summariseExtraction(counted);
    const owners = partOwners.length;
    await reportActivity({
      ...activity,
      state: result.ok ? "done" : "warning",
      durationMs,
      detail: result.ok
        ? `${found.filled} field${found.filled === 1 ? "" : "s"} found in ${formatDuration(durationMs)}`
        : `The model's answer was incomplete after ${formatDuration(durationMs)}; fields from this part may be missing`,
      stats: [
        ...(owners > 0 ? [`${owners} owner${owners === 1 ? "" : "s"}`] : []),
        ...sectionStats(counted),
      ],
    });
    return result;
  } catch (error) {
    const willRetry = attempt <= CHUNK_MAX_RETRIES;
    await reportActivity({
      ...activity,
      state: willRetry ? "retrying" : "failed",
      durationMs: Date.now() - startedAt,
      detail: `Attempt ${attempt} failed: ${errorText(error)}${willRetry ? " — retrying" : ""}`,
      stats: inputStats,
    });
    throw error;
  }
}
runChunkedExtraction.maxRetries = CHUNK_MAX_RETRIES;

async function writeToStream(data: TenderExtractionWorkflowStreamEvent) {
  "use step";
  // Stream operations must happen in steps
  await writeEvent(data);
}

async function closeWorkflowStream() {
  "use step";
  try {
    await getWritable<TenderExtractionWorkflowStreamEvent>().close();
  } catch (error) {
    console.warn("Failed to close workflow stream", error);
  }
}

// A plain function in the workflow body, not a step: it calls steps and the
// workflow's own sleep, neither of which runs inside a step.
async function failWorkflow(message: string) {
  console.error(`Workflow failed: ${message}`);
  try {
    await writeToStream({ type: "error", message });
  } catch (error) {
    console.error(`Error in failWorkflow: ${errorText(error)}`);
  }
  await sleep(5000); // Give the client time to receive the error message
  await closeWorkflowStream();
}

// A progress line written from the workflow body. Like reportActivity, a line
// that cannot be written, retries spent, is logged and the extraction goes on:
// losing a progress line must not lose the fields.
async function writeActivity(activity: ExtractionActivity) {
  try {
    await writeToStream({ type: "activity", activity });
  } catch (error) {
    console.warn(
      `Failed to write extraction progress (${activity.id}): ${errorText(error)}`,
    );
  }
}

async function emitStage(stage: ExtractionStage) {
  const index = EXTRACTION_PROGRESS.indexOf(stage);
  await writeToStream({
    type: "stage",
    stage,
    index,
    total: EXTRACTION_PROGRESS.length,
  });
}

async function getLeadInfo(leadId: number) {
  "use step";
  const startedAt = Date.now();
  const activity = {
    id: "lead",
    stage: "Running structured extraction" as const,
    label: "Loading the lead's details",
  };
  const lead = await findLeadById(leadId);
  if (!lead) {
    await reportActivity({
      ...activity,
      state: "failed",
      detail: `Lead ${leadId} was not found`,
    });
    throw new Error(`Lead with ID ${leadId} not found.`);
  }
  const markdown = ObjectToMarkdown(lead as unknown as Record<string, unknown>);
  await reportActivity({
    ...activity,
    state: "done",
    durationMs: Date.now() - startedAt,
    detail: `Lead #${leadId}`,
    stats: [formatCharacterCount(markdown.length)],
  });
  return markdown;
}

// ---------------------------------------------------------------------------
// Workflow
// ---------------------------------------------------------------------------

export const extractTenderAndContractDocuments = async (
  input: TenderExtractionInput,
): Promise<TenderExtractionResult> => {
  "use workflow";
  try {
    return await runExtractTenderAndContractDocuments(input);
  } catch (error) {
    await reportWorkflowError("extractTenderAndContractDocuments", error);
    throw error;
  }
};

// The body, split out so the workflow function above can report a run that
// fails once its steps are out of retries. A plain function: it runs in the
// same sandbox and calls its steps exactly as before.
const runExtractTenderAndContractDocuments = async (
  input: TenderExtractionInput,
): Promise<TenderExtractionResult> => {
  try {
    await emitStage("Uploading documents");

    await emitStage("Reading tender PDF");
    const tenderMarkdownPromise = ocrDocument(
      input.tenderUrl,
      "Tender OCR",
      "Reading tender PDF",
      input.tenderFileName,
    );

    await emitStage("Reading contract PDF");
    const contractMarkdownPromise = ocrDocument(
      input.contractUrl,
      "Contract OCR",
      "Reading contract PDF",
      input.contractFileName,
    );

    const [tenderMarkdown, contractMarkdown] = await Promise.all([
      tenderMarkdownPromise,
      contractMarkdownPromise,
    ]);

    if (!tenderMarkdown.trim() || !contractMarkdown.trim()) {
      const result: TenderExtractionResult = {
        status: "error",
        extracted: createEmptyProjectExtractionData(),
        message:
          "OCR completed, but one or both documents produced no readable markdown.",
        error: "Unable to read one or both uploaded PDFs.",
        autoFilledCount: 0,
        totalFields: Object.keys(projectExtractionSchema.parse({})).length,
      };
      await writeToStream({ type: "result", result });
      await sleep(2000);
      await closeWorkflowStream();
      return result;
    }

    await emitStage("Running structured extraction");

    const leadInfo = await getLeadInfo(input.leadId);
    const tenderChunks = chunkMarkdown(tenderMarkdown, MODEL_CHUNK_CHAR_LIMIT);
    const contractChunks = chunkMarkdown(
      contractMarkdown,
      MODEL_CHUNK_CHAR_LIMIT,
    );
    const leadChunks = chunkMarkdown(leadInfo, MODEL_CHUNK_CHAR_LIMIT);
    const chunkCount = Math.max(
      tenderChunks.length,
      contractChunks.length,
      leadChunks.length,
    );

    await writeActivity({
      id: "plan",
      stage: "Running structured extraction",
      label: `Split into ${chunkCount} part${chunkCount === 1 ? "" : "s"}`,
      state: "done",
      detail:
        chunkCount > CHUNK_CONCURRENCY
          ? `${CHUNK_CONCURRENCY} run at a time; the rest wait their turn`
          : "All parts run at once",
      stats: [
        `Tender ${tenderChunks.length}`,
        `Contract ${contractChunks.length}`,
        `Lead ${leadChunks.length}`,
      ],
    });

    const chunkAt = (arr: string[], index: number) => arr[index] ?? "";

    const chunkResults = await Promise.all(
      Array.from({ length: chunkCount }, (_, i) =>
        limit(() =>
          runChunkedExtraction(
            {
              tenderMarkdown: chunkAt(tenderChunks, i),
              contractMarkdown: chunkAt(contractChunks, i),
              tenderFileName: input.tenderFileName,
              contractFileName: input.contractFileName,
              leadInfo: chunkAt(leadChunks, i),
            },
            i + 1,
            chunkCount,
          ).catch((error: unknown): TenderExtractionChunkResult => {
            // One part of the documents failing, retry included, should not
            // throw away the fields every other part found. The review opens
            // as partial and says which part to check by hand; the step has
            // already marked the part failed in the progress list.
            console.error(
              `Tender extraction: part ${i + 1} of ${chunkCount} failed: ${errorText(error)}`,
            );
            return {
              extraction: createEmptyProjectExtractionData(),
              message: `Part ${i + 1} of ${chunkCount} of the documents could not be read; check the fields from that part by hand.`,
              ok: false,
            };
          }),
        ),
      ),
    );

    let merged = createEmptyProjectExtractionData();
    const messages: string[] = [];
    let hadPartial = false;

    for (const chunkResult of chunkResults) {
      merged = mergeExtraction(merged, chunkResult.extraction);
      messages.push(chunkResult.message);
      hadPartial ||= !chunkResult.ok;
    }

    await emitStage("Preparing review");

    const extracted = projectExtractionSchema.parse(merged);
    const totalFields = Object.keys(extracted).length;
    const autoFilledCount = Object.values(extracted).filter(
      isFilledExtractionValue,
    ).length;
    const failedParts = chunkResults.filter((chunk) => !chunk.ok).length;
    const owners = extracted.legalAdministrationOwners.length;
    const missingKeyFields = [
      !isFilledExtractionValue(extracted.legalAdministrationSiteAddress)
        ? "site address"
        : "",
      !isFilledExtractionValue(extracted.commercialsAndClaimsTotalContractSum)
        ? "contract sum"
        : "",
      owners === 0 ? "owners" : "",
    ].filter(Boolean);

    await writeActivity({
      id: "merge",
      stage: "Preparing review",
      label: `${autoFilledCount} of ${totalFields} fields filled`,
      state:
        failedParts > 0 || missingKeyFields.length > 0 ? "warning" : "done",
      detail: [
        failedParts > 0
          ? `${failedParts} of ${chunkCount} part${chunkCount === 1 ? "" : "s"} could not be read`
          : `Merged ${chunkCount} part${chunkCount === 1 ? "" : "s"}`,
        missingKeyFields.length > 0
          ? `Not found: ${missingKeyFields.join(", ")}`
          : "",
      ]
        .filter(Boolean)
        .join(". "),
      stats: [
        `${owners} owner${owners === 1 ? "" : "s"}`,
        ...summariseExtraction(extracted).sections.map(
          (section) => `${section.title} ${section.filled}/${section.total}`,
        ),
      ],
    });

    const result: TenderExtractionResult = {
      status: hadPartial ? "partial" : "success",
      extracted,
      message:
        [...new Set(messages.filter(Boolean))].join(" ")
        || "Extraction completed.",
      autoFilledCount,
      totalFields,
    };

    await writeToStream({ type: "result", result });
    await sleep(2000);
    await closeWorkflowStream();
    return result;
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Extraction failed.";
    await failWorkflow(message);
    throw new Error(`Failed to extract tender/contract documents: ${message}`);
  }
};
