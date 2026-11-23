import { describe, expect, it } from "vitest";
import type { CommentThreadView } from "@/ports/comments/CommentsPort";
import { codeLineFocus, codeLineThreads } from "./codeLineComments";
import { threadInBlock } from "./fileComments";
import type { FileCommentMark } from "./useFileComments";

const PATH = "/home/user/.claude/statusline-command.sh";
const CONTENTS = ["#!/usr/bin/env bash", "# statusline", "", "input=$(cat)", "", "cwd=$(jq .cwd)", "model=$(jq .model)"].join("\n");

function mark(alias: string, location: Partial<NonNullable<CommentThreadView["location"]>> | null, state: "open" | "closed" = "open"): FileCommentMark {
  return {
    thread: {
      id: alias,
      alias,
      state,
      location: location
        ? {
            path: PATH, startLine: 1, endLine: 1, block: "code", anchor: "x", state: "placed",
            placedStartLine: 1, placedEndLine: 1, changeAlias: null, ...location,
          }
        : null,
    } as CommentThreadView,
    latest: null,
  };
}

describe("code line comments", () => {
  it("places a new thread on the chosen lines, their text as the anchor", () => {
    const focus = codeLineFocus({ path: PATH, contents: CONTENTS, range: { start: 6, end: 7 }, marks: [] });
    expect(focus).toMatchObject({ kind: "place", path: PATH, block: { start: 6, end: 7, kind: "code" } });
    expect(focus.placement).toEqual({
      startLine: 6, endLine: 7, block: "code", anchor: "cwd=$(jq .cwd)\nmodel=$(jq .model)",
    });
  });

  it("a single line, a reversed or out-of-file range stays within the file", () => {
    expect(codeLineFocus({ path: PATH, contents: CONTENTS, range: { start: 4, end: 4 }, marks: [] }).placement)
      .toMatchObject({ startLine: 4, endLine: 4, anchor: "input=$(cat)" });
    expect(codeLineFocus({ path: PATH, contents: CONTENTS, range: { start: 6, end: 99 }, marks: [] }).block)
      .toMatchObject({ start: 6, end: 7 });
  });

  it("the panel for chosen lines shows the threads that start inside them, and no others", () => {
    const marks = [
      mark("TH-1", { startLine: 6, endLine: 7 }),
      mark("TH-2", { startLine: 2, endLine: 2 }),
      mark("TH-3", { startLine: 7, endLine: 7, state: "edited" }),
    ];
    const focus = codeLineFocus({ path: PATH, contents: CONTENTS, range: { start: 5, end: 7 }, marks, threadAlias: "TH-1" });
    const shown = marks.filter((each) => threadInBlock(each.thread, focus.block, focus.blocks)).map((each) => each.thread.alias);
    expect(shown).toEqual(["TH-1", "TH-3"]);
    expect(focus.threadAlias).toBe("TH-1");
  });

  it("draws each thread where its comment is now, with its edited or drifted state", () => {
    const threads = codeLineThreads([
      // Lines were inserted above: the backend relocated it from 2-3 to 5-6.
      mark("TH-1", { startLine: 5, endLine: 6, placedStartLine: 2, placedEndLine: 3, state: "edited" }),
      mark("TH-2", { startLine: 4, endLine: 4, state: "drifted" }, "closed"),
      mark("TH-3", null),
    ]);
    expect(threads.map(({ alias, start, end, state, drift }) => ({ alias, start, end, state, drift }))).toEqual([
      { alias: "TH-1", start: 5, end: 6, state: "open", drift: "edited" },
      { alias: "TH-2", start: 4, end: 4, state: "resolved", drift: "drifted" },
    ]);
    expect(threads[1]!.label).toContain("its text changed or is gone");
  });
});
