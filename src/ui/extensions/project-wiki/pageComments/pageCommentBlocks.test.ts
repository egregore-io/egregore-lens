import { pageChapters } from "../pageFormat/chapters";
import { parsePage } from "../pageFormat/parse";
import { pageBlockAnchors } from "../projectDocumentModel";
import { describe, expect, it } from "vitest";
import type { CommentFileOwnershipView, CommentThreadView } from "@/ports/comments/CommentsPort";
import type { ParsedPage } from "../pageFormat/types";
import {
  PAGE_COMPONENT_BLOCK_KIND,
  pageBlockPlacement,
  pageCommentBlocks,
  ownerIsPageAuthor,
  pageSelectionPlacement,
  threadsByBlock,
  tightRange,
} from "./pageCommentBlocks";

const PAGE_SOURCE = [
  "---", //                                   1
  "template: close-brief", //                 2
  "author: Planner", //                         3
  "---", //                                   4
  "", //                                      5
  "# Close brief", //                         6
  "", //                                      7
  "Five tickets close today. One needs your word.", // 8
  "", //                                      9
  '<TicketClose id="T-603" allowNote>', //   10
  "  <MessagePM />", //                      11
  "</TicketClose>", //                       12
  "", //                                     13
  '<Decision id="D-112" />', //              14
  "", //                                     15
].join("\n");

const PAGE: ParsedPage = {
  frontmatter: { template: "close-brief", author: "Planner", plugins: [], raw: {} },
  title: "Close brief",
  bodyStartLine: 5,
  nodes: [
    { type: "markdown", markdown: "\n# Close brief\n\nFive tickets close today. One needs your word.\n\n", range: { startLine: 5, endLine: 9 } },
    {
      type: "component",
      tag: "TicketClose",
      props: { id: "T-603", allowNote: "true" },
      children: [],
      range: { startLine: 10, endLine: 12 },
      selfClosing: false,
    },
    { type: "markdown", markdown: "\n", range: { startLine: 13, endLine: 13 } },
    { type: "component", tag: "Decision", props: { id: "D-112" }, children: [], range: { startLine: 14, endLine: 14 }, selfClosing: true },
  ],
};

const LINES = PAGE_SOURCE.split("\n");

function thread(alias: string, start: number, end: number, extra: Partial<NonNullable<CommentThreadView["location"]>> = {}, state: "open" | "closed" = "open"): CommentThreadView {
  return {
    id: `id-${alias}`,
    alias,
    state,
    title: null,
    subjectAlias: null,
    entryCount: 1,
    createdAt: 1,
    closedAt: null,
    location: {
      path: "/nerve/briefs/close.md",
      startLine: start,
      endLine: end,
      placedStartLine: start,
      placedEndLine: end,
      block: "block",
      anchor: "x",
      state: "placed",
      changeAlias: null,
      ...extra,
    },
  };
}

describe("page comment blocks (C-057)", () => {
  it("makes one block per top-level node, trimmed to its text, and skips blank runs", () => {
    const blocks = pageCommentBlocks(PAGE, LINES);
    expect(blocks).toEqual([
      { id: "page-block-0", range: { startLine: 6, endLine: 8 }, kind: "markdown" },
      { id: "page-block-1-TicketClose", range: { startLine: 10, endLine: 12 }, kind: "component", tag: "TicketClose" },
      { id: "page-block-3-Decision", range: { startLine: 14, endLine: 14 }, kind: "component", tag: "Decision" },
    ]);
    expect(tightRange(LINES, { startLine: 13, endLine: 13 })).toBeNull();
  });

  it("anchors a component comment by the tag's own text", () => {
    const [, ticket] = pageCommentBlocks(PAGE, LINES);
    expect(PAGE_COMPONENT_BLOCK_KIND).toBe("component");
    expect(pageBlockPlacement(LINES, ticket)).toEqual({
      startLine: 10,
      endLine: 12,
      block: PAGE_COMPONENT_BLOCK_KIND,
      anchor: '<TicketClose id="T-603" allowNote>\n  <MessagePM />\n</TicketClose>',
    });
  });

  it("anchors selected words to their own line inside a Markdown run, with the words as the quote", () => {
    const [prose] = pageCommentBlocks(PAGE, LINES);
    const placement = pageSelectionPlacement(LINES, prose, "needs your word", "Close brief Five tickets close today. One ");
    expect(placement).toMatchObject({ startLine: 8, endLine: 8, block: "block", quote: "needs your word" });
    expect(placement.anchor).toBe("Five tickets close today. One needs your word.");
  });

  it("counts open threads on the block they show on, and a drifted one on the block nearest it", () => {
    const blocks = pageCommentBlocks(PAGE, LINES);
    const byBlock = threadsByBlock(
      [
        thread("TH-1", 10, 12),
        thread("TH-2", 8, 8, { quote: "needs your word" }),
        thread("TH-3", 14, 14, { state: "drifted" }),
        thread("TH-4", 10, 12, {}, "closed"),
      ],
      blocks,
    );
    expect(byBlock.get("page-block-1-TicketClose")?.map((t) => t.alias)).toEqual(["TH-1"]);
    expect(byBlock.get("page-block-0")?.map((t) => t.alias)).toEqual(["TH-2"]);
    expect(byBlock.get("page-block-3-Decision")?.map((t) => t.alias)).toEqual(["TH-3"]);
  });
});

describe("page owner (C-056)", () => {
  const none: CommentFileOwnershipView = { path: "/p.md", storageKind: "record", owner: null, source: "none", projectId: "proj-1" };

  const coordinator = { kind: "agent" as const, id: "triage", label: "triage", recipient: null };

  it("is the file owner when the file has one, never the author", () => {
    expect(ownerIsPageAuthor({ ...none, owner: coordinator, source: "record" })).toBe(false);
    expect(ownerIsPageAuthor({ ...none, owner: coordinator, source: "mockup_owner" })).toBe(false);
  });

  it("is the header author only when the backend says the author stands in", () => {
    expect(ownerIsPageAuthor({ ...none, owner: { ...coordinator, id: "Planner", label: "Planner" }, source: "page_author" })).toBe(true);
    // A cleared owner (or none ever set, with no author) reads none: nobody stands in.
    expect(ownerIsPageAuthor(none)).toBe(false);
    expect(ownerIsPageAuthor(null)).toBe(false);
  });
});

it("keeps the fourth stage destination and maps a relocated comment to that nested heading after an earlier edit", () => {
  const source = ["## Approach", "Same agent. ".repeat(400), "## Migration", "### Phase 4",
    "Transfer without a rename.", "## Release"].join("\n");
  function project(text: string) {
    const reading = pageChapters([...parsePage(text).page.nodes]);
    const entry = reading.entries.find(e => e.slug === "phase-4")!;
    const blocks = pageBlockAnchors(reading.nodes, text);
    expect(reading.paged).toBe(true);
    expect(reading.entries.find(e => e.slug === "migration")?.start).toBe(entry.start);
    const block = blocks.slice(entry.start, entry.end).find(b => b.range.startLine === entry.line)!;
    return { entry, blocks, block, target: pageSelectionPlacement(text.split("\n"), block, "without a rename") };
  }
  const a = project(source);
  const b = project(source.replace("## Migration", "A new paragraph.\n\n## Migration"));
  expect(a.entry.id).toBe(b.entry.id);
  expect(a.target.startLine).toBe(5);
  expect(b.target.startLine).toBe(7);
  const comment = thread("TH-1", 7, 7, { placedStartLine: 5, placedEndLine: 5, anchor: a.target.anchor });
  expect(threadsByBlock([comment], b.blocks).get(b.block.id)).toEqual([comment]);
});
