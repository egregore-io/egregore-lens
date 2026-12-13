import { describe, expect, it } from "vitest";
import { documentKindForPath, documentPresentation } from "./documentChip";

describe("file chip document hints", () => {
  it.each([
    ["repro.md", "repro"],
    ["/internal-docs/specs/admission.md", "spec"],
    ["C:\\plans\\release.md", "plan"],
    ["2026-12-13-brief-release.md", "brief"],
    ["close-brief.md", "close"],
    ["/records/T-1311-report.md", "report"],
    ["/specs/a-decision.md", "decision"],
    ["ticket-mockups/index.html", "mockup"],
    ["handOff.md", "handoff"],
    ["/reviews/R2.md", "review"],
    ["T-1311-receipt.md", "receipt"],
    ["/research/notes.md", "research"],
    ["T-10-rca.md", "rca"],
    ["test-log.txt", "log"],
    ["plans/script.ts", "file"],
    ["records/notes.md", "file"],
    ["planning.md", "file"],
  ])("%s → %s", (path, expected) => {
    expect(documentKindForPath(path)).toBe(expected);
  });

  it("never guesses the verdict and lets known metadata override names", () => {
    expect(documentPresentation("/reviews/pass.md", {})?.verdict).toBeUndefined();
    expect(documentPresentation("plan.md", { documentKind: "file" })).toBeNull();
    expect(documentPresentation("plan.md", { documentKind: "report", verdict: "HOLD" })?.verdict).toBeUndefined();
  });
});
