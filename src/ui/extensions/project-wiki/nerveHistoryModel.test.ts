import { describe, expect, it } from "vitest";

type BylineState =
  | { state: "recorded"; updatedAt: number }
  | { state: "pending"; savedAt: number }
  | { state: "failed"; savedAt: number; reason: string }
  | { state: "unavailable"; savedAt: number }
  | { state: "not_enrolled"; savedAt: number }
  | { state: "partial"; savedAt: number; reason: string }
  | { state: "unknown"; savedAt: number; reason: string }
  | { state: "not_queued"; savedAt: number; reason: string }
  | { state: "held"; savedAt: number; reason: string };

type EntryInput = {
  commit: string;
  recordedAt: number;
  source: "save" | "observed" | "baseline" | "outside_commit";
  writerKind: "local_user" | "unknown" | "claimed";
  writerLabel: string;
  summary: string;
  recordedByLens: boolean;
};

type DiffLine = { kind: "hunk" | "context" | "added" | "removed"; text: string };

type HistoryModel = {
  historyByline(state: BylineState): { text: string; opensHistory: boolean };
  historyEntryLabel(entry: EntryInput): string;
  diffLines(diff: { path: string; text: string }): DiffLine[];
};


async function loadModel(): Promise<HistoryModel> {
  return await import("./nerveHistoryModel");
}

const AT = Date.UTC(2026, 10, 24, 8, 7);

describe("C45 Story 1 history model", () => {
  it("keeps recorded, pending, failed, unavailable and not enrolled apart", async () => {
    const model = await loadModel();
    const recorded = model.historyByline({ state: "recorded", updatedAt: AT });
    const pending = model.historyByline({ state: "pending", savedAt: AT });
    const failed = model.historyByline({ state: "failed", savedAt: AT, reason: "git is not available" });
    const unavailable = model.historyByline({ state: "unavailable", savedAt: AT });
    const notEnrolled = model.historyByline({ state: "not_enrolled", savedAt: AT });
    expect(recorded.text).toMatch(/^updated /);
    expect(pending.text).toMatch(/history pending/);
    expect(failed.text).toMatch(/history not recorded/);
    expect(unavailable.text).toMatch(/history unavailable/);
    expect(new Set([recorded, pending, failed, unavailable, notEnrolled].map((b) => b.text)).size).toBe(5);
    expect(recorded.opensHistory).toBe(true);
    expect(notEnrolled.opensHistory).toBe(false);
  });

  it("never shows anything short of recorded as recorded history", async () => {
    const model = await loadModel();
    for (const state of [
      { state: "pending", savedAt: AT },
      { state: "failed", savedAt: AT, reason: "history is busy" },
      { state: "unavailable", savedAt: AT },
      { state: "not_enrolled", savedAt: AT },
      { state: "partial", savedAt: AT, reason: "git's index still holds the earlier version" },
      { state: "unknown", savedAt: AT, reason: "the evidence cannot decide" },
      { state: "not_queued", savedAt: AT, reason: "history could not be queued" },
      { state: "held", savedAt: AT, reason: "saved while branch other was checked out" },
    ] as BylineState[]) {
      expect(model.historyByline(state).text).not.toMatch(/^updated /);
    }
  });

  it("labels a version by its recorded writer, never as its author", async () => {
    const model = await loadModel();
    const base: EntryInput = {
      commit: "a41c9e2",
      recordedAt: AT,
      source: "observed",
      writerKind: "unknown",
      writerLabel: "Unknown writer",
      summary: "Changed outside the editor",
      recordedByLens: true,
    };
    const observed = model.historyEntryLabel(base);
    const byHand = model.historyEntryLabel({
      ...base,
      source: "outside_commit",
      writerKind: "claimed",
      writerLabel: "navigator (claimed)",
      summary: "edited outside Lens",
      recordedByLens: false,
    });
    expect(observed).toContain("Unknown writer");
    expect(byHand).toContain("navigator (claimed)");
    expect(byHand).toContain("not recorded by Lens");
    for (const label of [observed, byHand]) expect(label).not.toMatch(/\bauthor\b/i);
  });

  it("reads one unified diff of one page into lines", async () => {
    const model = await loadModel();
    const text = [
      "diff --git a/plans/a.md b/plans/a.md",
      "index 1111111..2222222 100644",
      "--- a/plans/a.md",
      "+++ b/plans/a.md",
      "@@ -1,2 +1,2 @@",
      " keep",
      "-old",
      "+new",
    ].join("\n");
    expect(model.diffLines({ path: "plans/a.md", text })).toEqual([
      { kind: "hunk", text: "@@ -1,2 +1,2 @@" },
      { kind: "context", text: "keep" },
      { kind: "removed", text: "old" },
      { kind: "added", text: "new" },
    ]);
  });
});
