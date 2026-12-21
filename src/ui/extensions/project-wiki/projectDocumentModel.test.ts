import { describe, expect, it } from "vitest";
import {
  addPluginToSource,
  bodyWithoutTitle,
  checklistProgress,
  documentOutline,
  extraHeaderEntries,
  formatUpdated,
  insertBlockAtLine,
  pageBlockAnchors,
  pageCommentsEnabled,
  pageFallbackOwner,
  pageSourceOf,
  stageTrack,
} from "./projectDocumentModel";

const BODY = `# Control Center

The per-project surface.

## Context

### What exists \`today\`

\`\`\`md
## not a heading inside code
- [ ] not a task inside code
\`\`\`

## Tasks

- [x] Combine the audits
- [ ] Turn the gap list into phases
1. [X] Rename
`;

describe("document reading model", () => {
  it("outlines ## and ### headings outside code fences, in rendered order", () => {
    expect(documentOutline(BODY)).toEqual([
      { level: 2, text: "Context", index: 0 },
      { level: 3, text: "What exists today", index: 1 },
      { level: 2, text: "Tasks", index: 2 },
    ]);
  });

  it("drops the first title line only when the header already shows it", () => {
    expect(bodyWithoutTitle(BODY, "Control Center").startsWith("\nThe per-project surface.")).toBe(true);
    expect(bodyWithoutTitle(BODY, "Another title")).toBe(BODY);
  });

  it("counts ticked of total task boxes, preferring the indexer's count", () => {
    expect(checklistProgress({ body: BODY })).toEqual({ done: 2, total: 3 });
    expect(checklistProgress({ checklist_done: 9, checklist_total: 10, body: BODY })).toEqual({ done: 9, total: 10 });
    expect(checklistProgress({ body: "No tasks." })).toBeNull();
  });

  it("shows header keys it has no mark for as written", () => {
    expect(
      extraHeaderEntries({
        status: "draft",
        related: ["T-1"],
        supersedes: "wiki-panel",
        topic: ["projects", "documents"],
        empty: "",
      }),
    ).toEqual([
      { key: "supersedes", value: "wiki-panel" },
      { key: "topic", value: "projects, documents" },
    ]);
  });
});

describe("page model (iteration 6)", () => {
  it("reads the whole file when content ends with the body, else the body", () => {
    expect(pageSourceOf({ content: "---\na: b\n---\nBody", body: "Body" })).toBe("---\na: b\n---\nBody");
    expect(pageSourceOf({ content: "Other", body: "Body" })).toBe("Body");
    expect(pageSourceOf({ body: "Body" })).toBe("Body");
  });

  it("adds a plugin to an inline list, a scalar, a dash list, a header without the key, or no header", () => {
    expect(addPluginToSource("---\nplugins: [action-board]\n---\nx", "nexus")).toBe("---\nplugins: [action-board, nexus]\n---\nx");
    expect(addPluginToSource("---\nplugins: action-board\n---\nx", "nexus")).toBe("---\nplugins: [action-board, nexus]\n---\nx");
    expect(addPluginToSource("---\nplugins:\n  - action-board\ntemplate: brief\n---\nx", "nexus")).toBe(
      "---\nplugins:\n  - action-board\n  - nexus\ntemplate: brief\n---\nx",
    );
    expect(addPluginToSource("---\ntemplate: brief\n---\nx", "nexus")).toBe("---\ntemplate: brief\nplugins: [nexus]\n---\nx");
    expect(addPluginToSource("# Title", "nexus")).toBe("---\nplugins: [nexus]\n---\n\n# Title");
    expect(addPluginToSource("---\nplugins: [nexus]\n---\nx", "nexus")).toBe("---\nplugins: [nexus]\n---\nx");
    expect(addPluginToSource("---\r\nplugins: []\r\n---\r\nx", "nexus")).toBe("---\r\nplugins: [nexus]\r\n---\r\nx");
  });

  it("inserts a component on a blank cursor line, else on a new line after it", () => {
    expect(insertBlockAtLine("a\n\nb", 2, "<X />")).toEqual({ source: "a\n<X />\nb", line: 2 });
    expect(insertBlockAtLine("a\nb", 1, "<X />")).toEqual({ source: "a\n<X />\nb", line: 2 });
    expect(insertBlockAtLine("a", 99, "<X />")).toEqual({ source: "a\n<X />", line: 2 });
  });

  it("reads the stage tracker from props, else the header", () => {
    expect(stageTrack({ stages: ["Draft", "Review", "Ship"], stage: "review" })).toEqual({ stages: ["Draft", "Review", "Ship"], current: 1 });
    expect(stageTrack({ stages: "Draft, Ship", stage: "2" })).toEqual({ stages: ["Draft", "Ship"], current: 1 });
    expect(stageTrack({ stages: ["A"] }, { stages: "X, Y, Z", current: "Z" })).toEqual({ stages: ["X", "Y", "Z"], current: 2 });
    expect(stageTrack({})).toBeNull();
  });

  it("turns comments off, picks the owner fallback and says when it was updated", () => {
    expect(pageCommentsEnabled({ comments: "off" })).toBe(false);
    expect(pageCommentsEnabled({})).toBe(true);
    expect(pageFallbackOwner({ author: "triage" })).toBe("triage");
    expect(pageFallbackOwner({ owner: "Planner", author: "triage" })).toBe("Planner");
    const now = Date.parse("2026-12-03T12:00:00Z");
    expect(formatUpdated(now - 30_000, now)).toBe("just now");
    expect(formatUpdated(now - 12 * 60_000, now)).toBe("12m ago");
    expect(formatUpdated(now - 3 * 3_600_000, now)).toBe("3h ago");
    expect(formatUpdated(now - 2 * 86_400_000, now)).toBe("2d ago");
    expect(formatUpdated(0, now)).toBe("not dated");
  });

  it("anchors every top-level part by its lines and first source line", () => {
    const source = "---\nplugins: []\n---\nIntro\n<Decision id=\"D-1\" />";
    expect(
      pageBlockAnchors(
        [
          { type: "markdown", range: { startLine: 4, endLine: 4 } },
          { type: "component", tag: "Decision", range: { startLine: 5, endLine: 5 } },
        ],
        source,
      ),
    ).toEqual([
      { id: "markdown:4-4", kind: "markdown", range: { startLine: 4, endLine: 4 }, anchorText: "Intro" },
      { id: "Decision:5-5", kind: "component", tag: "Decision", range: { startLine: 5, endLine: 5 }, anchorText: "<Decision id=\"D-1\" />" },
    ]);
  });
});
