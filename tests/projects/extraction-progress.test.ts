import assert from "node:assert/strict";
import { describe, test } from "vitest";

import {
  formatCharacterCount,
  formatDuration,
  isFilledExtractionValue,
  summariseExtraction,
} from "@/lib/projects/extraction-progress";
import {
  createEmptyProjectExtractionData,
  projectExtractionSections,
} from "@/types/project-extraction";

describe("extraction progress", () => {
  test("an empty extraction fills nothing, out of every reviewed field", () => {
    const summary = summariseExtraction(createEmptyProjectExtractionData());
    const reviewed = projectExtractionSections.reduce(
      (sum, section) => sum + section.fields.length,
      0,
    );
    assert.equal(summary.filled, 0);
    assert.equal(summary.total, reviewed);
    assert.equal(summary.sections.length, projectExtractionSections.length);
  });

  test("counts filled fields per section", () => {
    const summary = summariseExtraction({
      ...createEmptyProjectExtractionData(),
      projectName: "Granny flat",
      projectType: "  ",
      commercialsAndClaimsTotalContractSum: 412_000,
      commercialsAndClaimsGstIncluded: false,
    });
    const overview = summary.sections.find(
      (section) => section.title === "Project Overview",
    );
    const commercials = summary.sections.find(
      (section) => section.title === "Commercials and Claims",
    );
    assert.equal(overview?.filled, 1);
    assert.equal(commercials?.filled, 2);
    assert.equal(summary.filled, 3);
  });

  test("a value is filled when the office has something to review", () => {
    assert.equal(isFilledExtractionValue(""), false);
    assert.equal(isFilledExtractionValue("   "), false);
    assert.equal(isFilledExtractionValue(null), false);
    assert.equal(isFilledExtractionValue(Number.NaN), false);
    assert.equal(isFilledExtractionValue([]), false);
    assert.equal(isFilledExtractionValue("x"), true);
    assert.equal(isFilledExtractionValue(0), true);
    assert.equal(isFilledExtractionValue(false), true);
    assert.equal(isFilledExtractionValue(["slab"]), true);
  });

  test("formats sizes and durations for the progress list", () => {
    assert.equal(formatCharacterCount(850), "850 characters");
    assert.equal(formatCharacterCount(12_400), "12.4k characters");
    assert.equal(formatDuration(4_400), "4s");
    assert.equal(formatDuration(75_000), "1m 15s");
    assert.equal(formatDuration(-10), "0s");
  });
});
