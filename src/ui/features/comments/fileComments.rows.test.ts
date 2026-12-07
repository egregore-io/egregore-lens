// Which rendered section a thread belongs to once a table's rows are their
// own sections: a thread that starts on a row is that row's (a range of rows
// shows on its first row), and a thread over the whole table (starting at its
// header row, several lines) stays the table's, even after rows are added.
import { describe, expect, it } from "vitest";
import type { CommentFileBlockKind, CommentThreadView } from "@/ports/comments/CommentsPort";
import { threadInBlock, type SourceBlock } from "./fileComments";

const PATH = "/repo/docs/plan.md";

const HEADING: SourceBlock = { start: 1, end: 1, kind: "heading" };
const TABLE: SourceBlock = { start: 3, end: 7, kind: "table" };
const HEADER_ROW: SourceBlock = { start: 3, end: 3, kind: "table", row: "header" };
const BUILD_ROW: SourceBlock = { start: 5, end: 5, kind: "table", row: "body" };
const TEST_ROW: SourceBlock = { start: 6, end: 6, kind: "table", row: "body" };
const SHIP_ROW: SourceBlock = { start: 7, end: 7, kind: "table", row: "body" };
const PARAGRAPH: SourceBlock = { start: 9, end: 9, kind: "paragraph" };
const BLOCKS = [HEADING, TABLE, HEADER_ROW, BUILD_ROW, TEST_ROW, SHIP_ROW, PARAGRAPH];

function thread(startLine: number, endLine: number, state: "placed" | "drifted" = "placed"): CommentThreadView {
  return {
    id: `t-${startLine}-${endLine}`, alias: `TH-${startLine}${endLine}`, state: "open", title: null, subjectAlias: null,
    entryCount: 1, createdAt: 1, closedAt: null,
    location: {
      path: PATH, block: "table", anchor: "| x |", startLine, endLine,
      placedStartLine: startLine, placedEndLine: endLine, state, changeAlias: null,
    },
  };
}

function homes(subject: CommentThreadView): SourceBlock[] {
  return BLOCKS.filter((block) => threadInBlock(subject, block, BLOCKS));
}

describe("threads on table rows", () => {
  it("a thread on one row is that row's, not the table's", () => {
    expect(homes(thread(6, 6))).toEqual([TEST_ROW]);
  });

  it("a thread on the header row alone is the header row's", () => {
    expect(homes(thread(3, 3))).toEqual([HEADER_ROW]);
  });

  it("a thread over the whole table stays the table's, also once a row was added after it", () => {
    expect(homes(thread(3, 7))).toEqual([TABLE]);
    // Placed again on the lines it had (a row was appended below): still the table's.
    expect(homes(thread(3, 6))).toEqual([TABLE]);
  });

  it("a range of rows is its first row's, and a range of rows shows the threads that start in it", () => {
    expect(homes(thread(5, 7))).toEqual([BUILD_ROW]);
    const range: SourceBlock = { start: 5, end: 6, kind: "table", row: "body" };
    expect(threadInBlock(thread(6, 6), range, BLOCKS)).toBe(true);
    expect(threadInBlock(thread(5, 7), range, BLOCKS)).toBe(true);
    expect(threadInBlock(thread(7, 7), range, BLOCKS)).toBe(false);
    expect(threadInBlock(thread(3, 7), range, BLOCKS)).toBe(false);
  });

  it("a comment left on the delimiter line is the table's when placed, and unplaced when drifted", () => {
    expect(homes(thread(4, 4, "placed"))).toEqual([TABLE]);
    expect(homes(thread(4, 4, "drifted"))).toEqual([]);
  });

  it("other sections are unchanged", () => {
    expect(homes(thread(9, 9))).toEqual([PARAGRAPH]);
    expect(homes(thread(1, 1))).toEqual([HEADING]);
  });
});

describe("tables inside a quote are sections of their own", () => {
  // > | A | B |      3: first table's header row
  // > | - | - |
  // > | 1 | 2 |      5
  // >
  // > Between.       7
  // >
  // > | C | D |      9: second table's header row
  // > | - | - |
  // > | 3 | 4 |      11
  const QUOTE: SourceBlock = { start: 3, end: 11, kind: "blockquote" };
  const FIRST: SourceBlock = { start: 3, end: 5, kind: "table", inner: true };
  const SECOND: SourceBlock = { start: 9, end: 11, kind: "table", inner: true };
  const NESTED = [
    HEADING, QUOTE,
    FIRST, { start: 3, end: 3, kind: "table", row: "header" }, { start: 5, end: 5, kind: "table", row: "body" },
    SECOND, { start: 9, end: 9, kind: "table", row: "header" }, { start: 11, end: 11, kind: "table", row: "body" },
  ] satisfies SourceBlock[];
  const homesIn = (subject: CommentThreadView) => NESTED.filter((block) => threadInBlock(subject, block, NESTED));

  it("a range from a table's header row is that table's, not the quote's", () => {
    expect(homesIn(thread(3, 5))).toEqual([FIRST]);
    expect(homesIn(thread(9, 10))).toEqual([SECOND]);
    expect(homesIn(thread(9, 11))).toEqual([SECOND]);
  });

  it("a comment over the whole quote stays the quote's, also when the quote starts with a table", () => {
    expect(homesIn(thread(3, 11))).toEqual([QUOTE]);
    expect(homesIn(thread(7, 7))).toEqual([QUOTE]);
  });

  it("rows stay their own", () => {
    expect(homesIn(thread(11, 11))).toEqual([NESTED[7]]);
    expect(homesIn(thread(3, 3))).toEqual([NESTED[3]]);
  });
});

describe("a quote that holds only a table", () => {
  // > | Key | Value |   1
  // > | --- | --- |
  // > | Apple | Red |   3
  // > | Pear | Green |  4
  const QUOTE: SourceBlock = { start: 1, end: 4, kind: "blockquote" };
  const TABLE: SourceBlock = { start: 1, end: 4, kind: "table", inner: true, table: { start: 1, end: 4 } };
  const ONLY = [
    QUOTE, TABLE,
    { start: 1, end: 1, kind: "table", row: "header", table: { start: 1, end: 4 } },
    { start: 3, end: 3, kind: "table", row: "body", table: { start: 1, end: 4 } },
    { start: 4, end: 4, kind: "table", row: "body", table: { start: 1, end: 4 } },
  ] satisfies SourceBlock[];
  const as = (block: CommentFileBlockKind) =>
    (startLine: number, endLine: number): CommentThreadView => {
      const base = thread(startLine, endLine);
      return { ...base, location: { ...base.location!, block } };
    };
  const homesOf = (subject: CommentThreadView) => ONLY.filter((block) => threadInBlock(subject, block, ONLY));

  it("tells a table thread from a whole-quote thread on the same lines by the kind it stored", () => {
    expect(homesOf(as("table")(1, 4))).toEqual([TABLE]);
    expect(homesOf(as("table")(1, 3))).toEqual([TABLE]);
    expect(homesOf(as("blockquote")(1, 4))).toEqual([QUOTE]);
  });

  it("keeps rows their own", () => {
    expect(homesOf(as("table")(3, 3))).toEqual([ONLY[3]]);
  });
});
