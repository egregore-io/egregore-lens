import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = resolve(__dirname, "../../../../..");

const foldedFiles = [
  {
    file: "src/ui/extensions/action-board/ActionBoardSurface.tsx",
    minimumUses: 1,
    oldSnippets: [
      '<h1 className="lens-board-header-title',
      '<span className="lens-board-header-count">',
    ],
  },
  {
    file: "src/ui/extensions/action-board/ActionBoardViews.tsx",
    minimumUses: 3,
    oldSnippets: [
      '<span className="lens-board-triage-head-count">',
      '<h2 className="lens-board-kanban-col-title">',
      '<span className="lens-board-kanban-col-count">',
      '<h2 className="lens-board-cal-month-title">',
      '<span className="lens-board-cal-scheduled-count">',
    ],
  },
  {
    file: "src/ui/features/context-explorer/debugViews.tsx",
    minimumUses: 1,
    oldSnippets: [
      '<div className="lens-explorer-cmp-col-title-row">',
      '<span className="lens-explorer-cmp-col-count">',
    ],
  },
  {
    file: "src/ui/features/context-explorer/runtimeViews.tsx",
    minimumUses: 1,
    oldSnippets: [
      '<div className="lens-explorer-vars-group-header">',
      '<h3 className="lens-explorer-vars-group-name">',
      '<p className="lens-explorer-vars-group-count">',
    ],
  },
];

describe("SectionHeaderCount adoption", () => {
  it("keeps section title/count rows on the shared primitive", () => {
    for (const { file, minimumUses, oldSnippets } of foldedFiles) {
      const source = readFileSync(resolve(repoRoot, file), "utf8");
      const uses = source.match(/<SectionHeaderCount\b/g)?.length ?? 0;

      expect(uses, file).toBeGreaterThanOrEqual(minimumUses);
      for (const snippet of oldSnippets) {
        expect(source, `${file} still hand-rolls ${snippet}`).not.toContain(
          snippet,
        );
      }
    }
  });
});
