// Where file-reader comments are placed (crit's model) and which rendered
// block an existing comment belongs to.
import { describe, expect, it } from "vitest";
import { formatCommentRelativeTime, fullTime, isoTime } from "./commentFormat";
import type { CommentThreadView } from "@/ports/comments/CommentsPort";
import {
  anchorMatchesShownLines,
  comparableText,
  ANCHOR_MAX_CHARS,
  anchorText,
  blockForLine,
  blockPlacement,
  lineLabel,
  selectionPlacement,
  sourceLines,
  threadInBlock,
} from "./fileComments";

const DOC = sourceLines([
  "# Plan",
  "",
  "This paragraph explains **why** we ship",
  "the [reader](./reader.md) first.",
  "",
  "| Step | Owner |",
  "| ---- | ----- |",
  "| Build | Ace |",
].join("\r\n"));

describe("file comment placement", () => {
  it("anchors a block on its full source lines", () => {
    expect(blockPlacement(DOC, { start: 6, end: 8, kind: "table" })).toEqual({
      startLine: 6,
      endLine: 8,
      block: "table",
      anchor: "| Step | Owner |\n| ---- | ----- |\n| Build | Ace |",
    });
  });

  it("narrows a highlight to the lines holding the words, through markup", () => {
    const block = { start: 3, end: 4, kind: "paragraph" as const };
    expect(selectionPlacement(DOC, block, "the reader first")).toEqual({
      startLine: 4,
      endLine: 4,
      block: "paragraph",
      anchor: "the [reader](./reader.md) first.",
      quote: "the reader first",
    });
    expect(selectionPlacement(DOC, block, "why we ship the reader")).toMatchObject({ startLine: 3, endLine: 4 });
  });

  it("places words that hold mark characters of their own, entities, links and inline HTML", () => {
    const lines = sourceLines([
      "after_receipt runs `Map<K, V>` once", // 1
      "Fish &amp; chips at [the pier](https://example.com/pier).", // 2
      "one<br>two | three", // 3
    ].join("\n"));
    const block = { start: 1, end: 3, kind: "paragraph" as const };
    expect(selectionPlacement(lines, block, "after_receipt runs Map<K, V>")).toMatchObject({ startLine: 1, endLine: 1 });
    expect(selectionPlacement(lines, block, "Fish & chips at the pier")).toMatchObject({ startLine: 2, endLine: 2 });
    expect(selectionPlacement(lines, block, "one\ntwo | three")).toMatchObject({ startLine: 3, endLine: 3 });
  });

  it("places words in a code block on its own lines, as shown (a # or - line too)", () => {
    const lines = sourceLines(["```sh", "# install it", "- removed line", "```"].join("\n"));
    const block = { start: 1, end: 4, kind: "code" as const };
    expect(selectionPlacement(lines, block, "# install it")).toMatchObject({ startLine: 2, endLine: 2 });
    expect(selectionPlacement(lines, block, "- removed")).toMatchObject({ startLine: 3, endLine: 3 });
  });

  it("places repeated words on the copy after the text before the selection", () => {
    const lines = sourceLines(["We ship it.", "Then we **ship it** again."].join("\n"));
    const block = { start: 1, end: 2, kind: "paragraph" as const };
    expect(selectionPlacement(lines, block, "ship it")).toMatchObject({ startLine: 1, endLine: 1 });
    expect(selectionPlacement(lines, block, "ship it", "We ship it.\nThen we ")).toMatchObject({ startLine: 2, endLine: 2 });
  });

  it("places words across sections on the lines from the first word to the last, past list and quote markers", () => {
    const lines = sourceLines(["Question: keep both?", "- a. Only the Gateway.", "", "> Host: a."].join("\n"));
    const block = { start: 1, end: 4, kind: "paragraph" as const };
    expect(selectionPlacement(lines, block, "keep both?\n\na. Only")).toMatchObject({ startLine: 1, endLine: 2 });
    expect(selectionPlacement(lines, block, "Gateway.\nHost")).toMatchObject({ startLine: 2, endLine: 4 });
  });

  it("keeps the quote on the whole block when the words cannot be placed", () => {
    const block = { start: 3, end: 4, kind: "paragraph" as const };
    expect(selectionPlacement(DOC, block, "words that are not there")).toMatchObject({
      startLine: 3,
      endLine: 4,
      quote: "words that are not there",
    });
  });

  it("cuts a long anchor on a line boundary", () => {
    const long = Array.from({ length: 200 }, (_, n) => `row ${n} ${"x".repeat(60)}`);
    const anchor = anchorText(long, 1, 200);
    expect(anchor.length).toBeLessThanOrEqual(ANCHOR_MAX_CHARS);
    expect(long).toContain(anchor.split("\n").at(-1));
  });

  it("keeps a leading blank line in the anchor (it is part of the lines' text)", () => {
    expect(anchorText(["one", "", "selected", "four"], 2, 3)).toBe("\nselected");
    expect(anchorText(["", "", "x"], 1, 3)).toBe("\n\nx");
  });

  it("labels lines compactly", () => {
    expect([lineLabel(3, 3), lineLabel(3, 9)]).toEqual(["L3", "L3–9"]);
  });
});

describe("words a comment was made on", () => {
  it("are compared without the marks of a highlight", () => {
    expect(comparableText("be ==ever==.")).toBe(comparableText("be ever."));
  });
});

describe("the item a comment was made on", () => {
  it("is the same whether its box is ticked or not, and another when its words differ", () => {
    const on = (line: string) => anchorMatchesShownLines([line], { startLine: 1, endLine: 1, anchor: "- [ ] one", block: "list_item" });
    expect([on("- [x] one"), on("- [X]  one"), on("- [x] two"), on("[x] one")]).toEqual([true, true, false, false]);
  });
});

describe("comments and rendered blocks", () => {
  const blocks = [
    { start: 1, end: 1 },
    { start: 3, end: 4 },
    { start: 6, end: 8 },
  ];

  it("puts a line in its block, else the next block, else the last", () => {
    expect(blockForLine(blocks, 4)).toBe(blocks[1]);
    expect(blockForLine(blocks, 5)).toBe(blocks[2]);
    expect(blockForLine(blocks, 40)).toBe(blocks[2]);
  });

  it("matches a thread to the block its text is in now", () => {
    const thread = {
      id: "t", alias: "TH-1", state: "open", title: null, subjectAlias: null, entryCount: 1, createdAt: 1, closedAt: null,
      location: {
        path: "/p.md", block: "paragraph", anchor: "x", startLine: 7, endLine: 7, placedStartLine: 3, placedEndLine: 3,
        state: "placed", changeAlias: null,
      },
    } satisfies CommentThreadView;
    expect(threadInBlock(thread, blocks[2], blocks)).toBe(true);
    expect(threadInBlock(thread, blocks[1], blocks)).toBe(false);
    expect(threadInBlock({ ...thread, location: null }, blocks[2], blocks)).toBe(false);
  });
});

describe("comment timestamp formatting", () => {
  const now = Date.UTC(2026, 11, 3, 12, 0, 0);

  it("formats valid epoch-ms timestamps as compact relative times", () => {
    expect(formatCommentRelativeTime(now - 14 * 60_000, now)).toBe("14m");
    expect(formatCommentRelativeTime(now - 2 * 3_600_000, now)).toBe("2h");
    expect(fullTime(now - 14 * 60_000)).not.toBe("");
    expect(isoTime(now - 14 * 60_000)).toMatch(/^2026-12-03T/);
  });

  it("hides unknown, zero, or pre-2000 timestamps instead of rendering 20768d", () => {
    for (const bad of [0, -1, 1, 1_796_227_200, Number.NaN]) {
      expect(formatCommentRelativeTime(bad, now)).toBe("");
      expect(fullTime(bad)).toBe("");
      expect(isoTime(bad)).toBeUndefined();
    }
  });
});
