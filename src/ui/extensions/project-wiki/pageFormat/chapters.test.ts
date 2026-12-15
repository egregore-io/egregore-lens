import { describe, expect, it } from "vitest";
import { pageChapters } from "./chapters";
import { parsePage } from "./parse";
import { pageBlockAnchors } from "../projectDocumentModel";

function derive(source: string) {
  return pageChapters([...parsePage(source).page.nodes]);
}

describe("automatic page chapters", () => {
  it("bounds previews to real prose in the selected section", () => {
    const { entries } = derive(["## Stories", "### One", "~~~", "code", "~~~",
      "### Two", "- **Read** [this](https://example.com) " + "word ".repeat(90),
      "### Three", "Last."].join("\n"));
    expect(entries[1].preview).toBeUndefined();
    expect(entries[2].preview).toMatch(/^Read this (word )*word…$/);
    expect(entries[2].preview!.length).toBeLessThanOrEqual(241);
    expect(entries[3].preview).toBe("Last.");
  });
  it("keeps the opening, code, tables and nested components inside the right chapter", () => {
    const source = ["Intro", "", "## First", "text ".repeat(820), "~~~", "## Literal", "~~~",
      "| Title |", "| --- |", "| ## Value |", "", "<WhatChanged>", "## Inside", "</WhatChanged>",
      "", "## Second", "### Details", "> ## Quote", "One"].join("\n");
    const { entries, nodes, paged } = derive(source);
    expect(paged).toBe(true);
    expect(entries.map(entry => entry.title)).toEqual(["First", "Second", "Details"]);
    expect(entries.map(entry => entry.line)).toEqual([3, 16, 17]);
    expect(nodes[0]).toMatchObject({ markdown: "Intro" });
    expect(nodes[entries[0].end - 1]).toMatchObject({ type: "component", tag: "WhatChanged" });
    expect(entries[0].end).toBe(entries[1].start);
    expect(entries[1].start).toBe(entries[2].start);
    expect(entries[1].end).toBe(nodes.length);
    expect(pageBlockAnchors(nodes, source).at(-1)?.anchorText).toBe("### Details");
  });
  it("keeps a unique destination when earlier text moves and distinguishes repeated headings", () => {
    const before = "## Notes\n\n## Phase **4**\n\n## Notes";
    const after = "Intro\n\n## New\n\n" + before;
    const a = derive(before), b = derive(after);
    expect(a.paged).toBe(false);
    expect(a.entries[1].title).toBe("Phase 4");
    expect(a.entries[1].id).toBe(b.entries[2].id);
    expect(a.entries[0].id).not.toBe(a.entries[2].id);
    expect(b.entries[2].line).toBe(7);
  });
  it("keeps a shared reference definition with its source and avoids fake chapters", () => {
    expect(derive("## One\n[link][doc]\n## Two\n[doc]: plan.md").nodes).toHaveLength(1);
    expect(derive("## One\n\n    ## Code\n\n> ## Quote").entries).toEqual([]);
  });
  it("preserves file coordinates for setext headings and frontmatter", () => {
    const src = "---\ntitle: Doc\n---\nA\n---\n\nB\n---\n";
    expect(derive(src).entries.map(e => [e.title, e.line])).toEqual([["A",4],["B",7]]);
  });
});

it("indexes a long numbered collection without renumbering side notes or changing the anchors", () => {
  const source = [
    "## 1. Introduction", "Long text. ".repeat(380), "## Review notes", "## 2. User stories",
    "Read the stories below.", "#### Story A", "Details", "#### Story B", "Details", "## 3. Scope",
  ].join("\n");
  const { entries, nodes } = derive(source);
  expect(entries.map(e => e.number)).toEqual(["1", "", "2", "2.1", "2.2", "3"]);
  expect(entries[2].label).toBe("User stories");
  expect(entries[3].parentId).toBe(entries[2].id);
  expect(entries[2].end).toBe(entries[3].start);
  expect(entries[3].end).toBe(entries[4].start);
  expect(nodes[entries[4].start].range.startLine).toBe(8);
  expect(entries.at(-1)?.end).toBe(nodes.length);
});
