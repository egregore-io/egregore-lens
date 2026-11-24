// Where file-reader comments are placed (crit's model) and which rendered
// block an existing comment belongs to.
import { describe, expect, it } from "vitest";
import type { CommentThreadView } from "@/ports/comments/CommentsPort";
import {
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
  "| Build | Alpha |",
].join("\r\n"));

describe("file comment placement", () => {
  it("anchors a block on its full source lines", () => {
    expect(blockPlacement(DOC, { start: 6, end: 8, kind: "table" })).toEqual({
      startLine: 6,
      endLine: 8,
      block: "table",
      anchor: "| Step | Owner |\n| ---- | ----- |\n| Build | Alpha |",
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
