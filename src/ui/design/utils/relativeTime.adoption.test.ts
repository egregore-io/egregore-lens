import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = resolve(__dirname, "../../../..");

const foldedFiles = [
  "src/ui/extensions/projects-dashboard/ProjectDashboardWidgets.tsx",
  "src/ui/extensions/action-board/ActionBoardDashboardWidget.tsx",
  "src/ui/extensions/action-board/ActionBoardViews.tsx",
  "src/ui/scaffolds/internal_notes/InternalNotesSurface.tsx",
  "src/ui/features/projects/projectRailUtils.ts",
];

describe("relative time adoption", () => {
  it("keeps relative-time humanizing in the shared utility", () => {
    for (const file of foldedFiles) {
      const source = readFileSync(resolve(repoRoot, file), "utf8");

      expect(source, file).not.toMatch(/function relativeTime(?:Label)?\(/);
      expect(source, file).not.toContain("const diff = Date.now()");
      expect(source, file).not.toContain("const deltaMs = Date.now()");
      expect(source, file).not.toContain("if (diff < 60_000)");
    }
  });
});
