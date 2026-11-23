import { describe, expect, it } from "vitest";
import {
  bodyWithoutTitle,
  checklistProgress,
  documentOutline,
  extraHeaderEntries,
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
