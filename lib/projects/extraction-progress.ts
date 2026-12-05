import {
  projectExtractionSections,
  type ProjectExtractionData,
} from "@/types/project-extraction";

/**
 * What project-creation extraction reports while it runs.
 *
 * One copy for both ends: the workflow (lib/workflow/project.ts) writes these
 * events and the create-project modal reads them. Pure and client-safe — no
 * I/O, nothing from the workflow runtime.
 */

export const EXTRACTION_PROGRESS = [
  "Uploading documents",
  "Reading tender PDF",
  "Reading contract PDF",
  "Running structured extraction",
  "Preparing review",
] as const;

export type ExtractionStage = (typeof EXTRACTION_PROGRESS)[number];

export type ExtractionActivityState =
  | "running"
  | "retrying"
  | "done"
  | "warning"
  | "failed";

/**
 * One line in a stage's detail list. The same `id` is written again as the
 * work moves on (running → done, or running → retrying → running → failed),
 * and the client keeps only the latest write for each id.
 */
export type ExtractionActivity = {
  id: string;
  stage: ExtractionStage;
  label: string;
  state: ExtractionActivityState;
  detail?: string;
  /** When the current attempt started (ISO), for a live elapsed time. */
  startedAt?: string;
  /** How long the finished attempt took. */
  durationMs?: number;
  /** Short facts shown beside the line: "12 pages", "14 fields". */
  stats?: string[];
};

export function isFilledExtractionValue(value: unknown) {
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value === "boolean") return true;
  return typeof value === "string" && value.trim().length > 0;
}

export type ExtractionSummary = {
  filled: number;
  total: number;
  sections: Array<{ title: string; filled: number; total: number }>;
};

/** How many fields an extraction filled, overall and per review section. */
export function summariseExtraction(
  extracted: Partial<ProjectExtractionData>,
): ExtractionSummary {
  const record = extracted as Record<string, unknown>;
  const sections = projectExtractionSections.map((section) => ({
    title: section.title,
    filled: section.fields.filter((field) =>
      isFilledExtractionValue(record[field]),
    ).length,
    total: section.fields.length,
  }));
  return {
    filled: sections.reduce((sum, section) => sum + section.filled, 0),
    total: sections.reduce((sum, section) => sum + section.total, 0),
    sections,
  };
}

/** "12.4k characters" — a size the office can compare between documents. */
export function formatCharacterCount(count: number) {
  if (count < 1000) return `${count} characters`;
  return `${(count / 1000).toFixed(1)}k characters`;
}

export function formatDuration(ms: number) {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
}
