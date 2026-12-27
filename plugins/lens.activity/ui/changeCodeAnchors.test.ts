import { describe, expect, it } from "vitest";
import type { CommentThreadView } from "@/ports/comments/CommentsPort";
import {
  buildDiffLinePlacement,
  placeFileThreadsOnDiff,
  resolveChangeFilePath,
  type ChangeFileThread,
} from "./changeCodeAnchors";
import type { FileDiff } from "./changesStore";

function makeThread(
  id: string,
  alias: string,
  anchor: string,
  startLine: number,
  endLine = startLine,
  state: "placed" | "edited" | "drifted" = "placed",
): ChangeFileThread {
  const thread: CommentThreadView = {
    id,
    alias,
    state: "open",
    title: null,
    subjectAlias: null,
    projectId: "proj-1",
    entryCount: 2,
    createdAt: 1_800_000_000_000,
    closedAt: null,
    location: {
      path: "/repo/src/queue.ts",
      startLine,
      endLine,
      placedStartLine: startLine,
      placedEndLine: endLine,
      block: "code",
      anchor,
      state,
      changeAlias: null,
    },
  };
  return {
    thread,
    latest: {
      id: `e-${id}`,
      alias: `${alias}#2`,
      number: 2,
      threadId: id,
      author: { kind: "agent", label: "Maker", id: "a_maker" },
      provenance: "relay",
      body: "Good catch, fixed.",
      createdAt: 1_800_000_010_000,
      delivery: [],
    },
  };
}

function makeFileDiff(lines: FileDiff["hunks"][number]["lines"]): FileDiff {
  return {
    path: "src/queue.ts",
    name: "queue.ts",
    directory: "src",
    isTest: false,
    binary: false,
    movedLines: 0,
    truncated: false,
    hunks: [{ oldStart: 1, newStart: 1, truncated: false, lines }],
  };
}

describe("changeCodeAnchors", () => {
  it("resolves canonical repo file paths and refuses traversal or relative roots", () => {
    expect(resolveChangeFilePath("/workspace/repo/", "src/./queue.ts")).toBe(
      "/workspace/repo/src/queue.ts",
    );
    expect(resolveChangeFilePath("/workspace/repo", "../secret.txt")).toBeNull();
    expect(resolveChangeFilePath("relative/repo", "src/queue.ts")).toBeNull();
    expect(resolveChangeFilePath("/workspace/repo", "/abs/file.ts")).toBeNull();
  });

  it("moves a thread to the new line number when code shifts or moves in a later commit", () => {
    const file = makeFileDiff([
      { kind: "add", oldLine: null, newLine: 20, text: "  // inserted header" },
      { kind: "add", oldLine: null, newLine: 21, text: "  const limit = 30;" },
      { kind: "moved_to", oldLine: null, newLine: 22, text: "  flushQueue();" },
    ]);

    const shifted = makeThread("t1", "TH-1", "  const limit = 30;", 11);
    const moved = makeThread("t2", "TH-2", "  flushQueue();", 8);

    const placed = placeFileThreadsOnDiff("src/queue.ts", "/repo/src/queue.ts", file, [
      shifted,
      moved,
    ]);

    expect(placed.byNewLine.get(21)?.[0]).toMatchObject({
      line: 21,
      state: "moved",
      movedFrom: 11,
      note: "Moved from line 11",
    });
    expect(placed.byNewLine.get(22)?.[0]).toMatchObject({
      line: 22,
      state: "moved",
      movedFrom: 8,
      note: "Moved from line 8",
    });
    expect(placed.unanchored).toHaveLength(0);
  });

  it("keeps a thread attached as edited when its line text is lightly rewritten", () => {
    const file = makeFileDiff([
      { kind: "context", oldLine: 10, newLine: 10, text: "export function enqueueMessage(batchSize: number) {" },
      { kind: "add", oldLine: null, newLine: 11, text: "  const maxBatchLimit = Math.min(batchSize, 60);" },
      { kind: "context", oldLine: 12, newLine: 12, text: "  return maxBatchLimit;" },
    ]);

    const thread = makeThread(
      "t-edit",
      "TH-5",
      "  const maxBatchLimit = Math.min(batchSize, 30);",
      11,
    );

    const placed = placeFileThreadsOnDiff("src/queue.ts", "/repo/src/queue.ts", file, [thread]);
    expect(placed.byNewLine.get(11)?.[0]).toMatchObject({
      line: 11,
      state: "edited",
      note: "Its text was edited",
    });
    expect(placed.unanchored).toHaveLength(0);
  });

  it("keeps threads when a line is deleted in this diff or disappears completely", () => {
    const file = makeFileDiff([
      { kind: "del", oldLine: 14, newLine: null, text: "  legacyDispatch(payload);" },
      { kind: "add", oldLine: null, newLine: 14, text: "  scheduleCoalescedRead();" },
    ]);

    const deletedHere = makeThread("t-del", "TH-9", "  legacyDispatch(payload);", 14);
    const totallyGone = makeThread("t-gone", "TH-10", "  removedInPriorCommit();", 99, 99, "drifted");

    const placed = placeFileThreadsOnDiff("src/queue.ts", "/repo/src/queue.ts", file, [
      deletedHere,
      totallyGone,
    ]);

    expect(placed.byRemovedLine.get(14)?.[0]).toMatchObject({
      placement: "removed_line",
      line: 14,
      state: "gone",
      note: "Line removed in this change",
      quote: "legacyDispatch(payload);",
    });

    expect(placed.unanchored).toHaveLength(1);
    expect(placed.unanchored[0]).toMatchObject({
      placement: "unanchored",
      line: 99,
      state: "gone",
      note: "Its text changed or is gone",
      quote: "removedInPriorCommit();",
    });
    expect(placed.all).toHaveLength(2);
  });

  it("builds exact multi-line placements and refuses blank lines", () => {
    const file = makeFileDiff([
      { kind: "context", oldLine: 10, newLine: 10, text: "export function enqueue() {" },
      { kind: "add", oldLine: null, newLine: 11, text: "  const limit = 30;" },
      { kind: "add", oldLine: null, newLine: 12, text: "   " },
    ]);

    const ok = buildDiffLinePlacement(file, 10, 11);
    expect(ok.refusal).toBeNull();
    expect(ok.placement).toEqual({
      startLine: 10,
      endLine: 11,
      block: "code",
      anchor: "export function enqueue() {\n  const limit = 30;",
    });

    const blank = buildDiffLinePlacement(file, 12, 12);
    expect(blank.placement).toBeNull();
    expect(blank.refusal).toContain("Blank lines");
  });
});
