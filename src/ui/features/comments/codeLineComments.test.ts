import { describe, expect, it } from "vitest";
import type { CommentThreadView } from "@/ports/comments/CommentsPort";
import {
  CODE_LINE_REFUSALS,
  codeLineFocus,
  codeLineRefusal,
  codeLineThreads,
  syncedCodeLineFocus,
} from "./codeLineComments";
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

  it("keeps the selected text the lines were chosen from as the new comment's words, never on opened threads", () => {
    const focus = codeLineFocus({ path: PATH, contents: CONTENTS, range: { start: 6, end: 7 }, marks: [], quote: " jq .cwd)\nmodel " });
    expect(focus.placement).toEqual({
      startLine: 6, endLine: 7, block: "code", anchor: "cwd=$(jq .cwd)\nmodel=$(jq .model)", quote: "jq .cwd)\nmodel",
    });
    const opened = codeLineFocus({
      path: PATH, contents: CONTENTS, range: { start: 6, end: 6 }, marks: [mark("TH-1", { startLine: 6, endLine: 6 })],
      threadAliases: ["TH-1"], quote: "cwd",
    });
    expect(opened.placement.quote).toBeUndefined();
    // Lines cut to the file are not the lines the words were selected on.
    expect(codeLineFocus({ path: PATH, contents: CONTENTS, range: { start: 6, end: 99 }, marks: [], quote: "cwd" }).placement.quote)
      .toBeUndefined();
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
    const focus = codeLineFocus({ path: PATH, contents: CONTENTS, range: { start: 5, end: 7 }, marks });
    const shown = marks.filter((each) => threadInBlock(each.thread, focus.block, focus.blocks)).map((each) => each.thread.alias);
    expect(shown).toEqual(["TH-1", "TH-3"]);
    expect(focus.exact).toBe(true);
  });

  it("opening a thread uses where its comment is now in the saved file, never the clicked coordinates", () => {
    // The click came from a mark moved by unsaved lines (draft line 9).
    const marks = [mark("TH-1", { startLine: 6, endLine: 7 })];
    const focus = codeLineFocus({ path: PATH, contents: CONTENTS, range: { start: 9, end: 10 }, marks, threadAlias: "TH-1" });
    expect(focus.block).toMatchObject({ start: 6, end: 7 });
    expect(focus.placement.anchor).toBe("cwd=$(jq .cwd)\nmodel=$(jq .model)");
    expect(focus.threadAlias).toBe("TH-1");
    expect(threadInBlock(marks[0]!.thread, focus.block, focus.blocks)).toBe(true);
  });
});

describe("open and create intents", () => {
  it("opening several threads spans their saved lines and keeps their identities; creating says so", () => {
    const marks = [mark("TH-1", { startLine: 2, endLine: 2 }), mark("TH-3", { startLine: 6, endLine: 7 })];
    const open = codeLineFocus({ path: PATH, contents: CONTENTS, range: { start: 1, end: 9 }, marks, threadAliases: ["TH-1", "TH-3"] });
    expect(open).toMatchObject({ intent: "open", threadAlias: "TH-1", threadAliases: ["TH-1", "TH-3"], block: { start: 2, end: 7 } });
    const create = codeLineFocus({ path: PATH, contents: CONTENTS, range: { start: 4, end: 4 }, marks });
    expect(create.intent).toBe("create");
    expect(create.threadAliases).toBeUndefined();
  });
});

describe("a truthful anchor", () => {
  it("keeps a leading blank line, so an unchanged file does not move the comment", () => {
    const placement = codeLineFocus({ path: PATH, contents: CONTENTS, range: { start: 3, end: 4 }, marks: [] }).placement;
    expect(placement).toMatchObject({ startLine: 3, endLine: 4, anchor: "\ninput=$(cat)" });
    expect(codeLineRefusal(CONTENTS, placement)).toBeNull();
  });

  it("blank, over-long or unstorable lines get no anchor, and the reason why", () => {
    const blank = codeLineFocus({ path: PATH, contents: CONTENTS, range: { start: 3, end: 3 }, marks: [] }).placement;
    expect(blank.anchor).toBe("");
    expect(codeLineRefusal(CONTENTS, blank)).toBe(CODE_LINE_REFUSALS.blank);

    const long = `${"x".repeat(12_000)}\nshort`;
    const one = codeLineFocus({ path: PATH, contents: long, range: { start: 1, end: 1 }, marks: [] }).placement;
    expect(one.anchor).toBe("");
    expect(codeLineRefusal(long, one)).toBe(CODE_LINE_REFUSALS.lineTooLong);
    const many = Array.from({ length: 200 }, (_, index) => `line ${index} ${"y".repeat(40)}`).join("\n");
    const lots = codeLineFocus({ path: PATH, contents: many, range: { start: 1, end: 200 }, marks: [] }).placement;
    expect(codeLineRefusal(many, lots)).toBe(CODE_LINE_REFUSALS.tooManyLines);

    const control = "a\u0007bell\nok";
    const bell = codeLineFocus({ path: PATH, contents: control, range: { start: 1, end: 1 }, marks: [] }).placement;
    expect(bell.anchor).toBe("");
    expect(codeLineRefusal(control, bell)).toBe(CODE_LINE_REFUSALS.unstorable);
  });

  it("a truncated file's last line is incomplete, so it is not exact source", () => {
    const shown = ["one", "two", "thr"].join("\n"); // "three…" cut by the preview limit
    const last = codeLineFocus({ path: PATH, contents: shown, range: { start: 2, end: 3 }, marks: [], truncated: true }).placement;
    expect(last.anchor).toBe("");
    expect(codeLineRefusal(shown, last, { truncated: true })).toBe(CODE_LINE_REFUSALS.truncated);
    const earlier = codeLineFocus({ path: PATH, contents: shown, range: { start: 1, end: 2 }, marks: [], truncated: true }).placement;
    expect(earlier.anchor).toBe("one\ntwo");
    expect(codeLineRefusal(shown, earlier, { truncated: true })).toBeNull();
  });

  it("refuses a new comment once the saved file changed under the chosen lines", () => {
    const placement = codeLineFocus({ path: PATH, contents: CONTENTS, range: { start: 6, end: 6 }, marks: [] }).placement;
    expect(codeLineRefusal(CONTENTS, placement)).toBeNull();
    const changed = CONTENTS.replace("cwd=$(jq .cwd)", "cwd=$PWD");
    expect(codeLineRefusal(changed, placement)).toBe(CODE_LINE_REFUSALS.changed);
    expect(codeLineRefusal("one line", placement)).toBe(CODE_LINE_REFUSALS.changed);
  });
});

describe("keeping the open panel on its thread", () => {
  const kind = "code" as const;

  it("turns a request for a thread (from the change log) into its lines", () => {
    const marks = [mark("TH-1", { startLine: 6, endLine: 7 })];
    const next = syncedCodeLineFocus({ focus: { kind: "thread", path: PATH, threadAlias: "TH-1" }, path: PATH, contents: CONTENTS, marks, kind });
    expect(next).toMatchObject({ kind: "place", block: { start: 6, end: 7 }, threadAlias: "TH-1", exact: true });
    // Not known yet, or another file: nothing to do.
    expect(syncedCodeLineFocus({ focus: { kind: "thread", path: PATH, threadAlias: "TH-9" }, path: PATH, contents: CONTENTS, marks, kind })).toBeNull();
    expect(syncedCodeLineFocus({ focus: { kind: "thread", path: "/other", threadAlias: "TH-1" }, path: PATH, contents: CONTENTS, marks, kind })).toBeNull();
  });

  it("follows its thread when the backend relocates it, and leaves it alone otherwise", () => {
    const before = [mark("TH-1", { startLine: 4, endLine: 4 })];
    const open = codeLineFocus({ path: PATH, contents: CONTENTS, range: { start: 4, end: 4 }, marks: before, threadAlias: "TH-1" });
    expect(syncedCodeLineFocus({ focus: open, path: PATH, contents: CONTENTS, marks: before, kind })).toBeNull();
    const moved = `# added\n# added\n${CONTENTS}`;
    const after = [mark("TH-1", { startLine: 6, endLine: 6 })];
    expect(syncedCodeLineFocus({ focus: open, path: PATH, contents: moved, marks: after, kind })).toMatchObject({
      block: { start: 6, end: 6 }, placement: { startLine: 6, endLine: 6, anchor: "input=$(cat)" }, threadAlias: "TH-1",
    });
    // A new placement (no thread yet) is never moved: it is refused if stale.
    const fresh = codeLineFocus({ path: PATH, contents: CONTENTS, range: { start: 6, end: 6 }, marks: [] });
    expect(syncedCodeLineFocus({ focus: fresh, path: PATH, contents: moved, marks: after, kind })).toBeNull();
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

it("keeps a drifted (outdated) list item visible on Source lines and opens its thread from the change log", () => {
  const marks = [mark("TH-1", { block: "list_item", state: "drifted" }), mark("TH-2", { block: "list" })];
  const threads = codeLineThreads(marks);
  expect(threads.map(thread => thread.alias)).toEqual(["TH-1", "TH-2"]);
  expect(threads[0]!.label).toContain("outdated");
  expect(syncedCodeLineFocus({ focus: { kind: "thread", path: PATH, threadAlias: "TH-1" },
    path: PATH, contents: CONTENTS, marks, kind: "block" })).toMatchObject({ kind: "place", threadAlias: "TH-1" });
});

it("does not place revision-anchored comments onto working-tree gutter lines in the ordinary file view", () => {
  const marks = [
    mark("TH-1", { startLine: 2, endLine: 2 }),
    mark("TH-2", { startLine: 4, endLine: 4, revision: { commit: "abcdef123456", branch: "feat/demo" } }),
  ];
  expect(codeLineThreads(marks).map((t) => t.alias)).toEqual(["TH-1"]);
});
