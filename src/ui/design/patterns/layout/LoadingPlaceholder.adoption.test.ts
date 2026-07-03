import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = process.cwd();

function source(path: string) {
  return readFileSync(join(root, path), "utf8");
}

describe("LoadingPlaceholder adoption", () => {
  it("does not hand-roll text-only loading placeholders in empty-state shells", () => {
    const checks = [
      ["src/ui/extensions/projects-dashboard/ProjectDashboardWidgets.tsx", "<div className=\"lens-projects-empty\">Loading"],
      ["src/ui/extensions/project-wiki/ProjectWikiSurface.tsx", "<div className=\"lens-project-wiki-empty\">Loading"],
      ["src/ui/extensions/projects-dashboard/ProjectCodingPanelsSurface.tsx", "gitLoading ? \"Inspecting repository changes...\""],
      ["src/ui/extensions/projects-dashboard/ProjectCodingPanelsSurface.tsx", "gitLoading ? \"Loading diff...\""],
      ["src/ui/extensions/projects-dashboard/ProjectCodingSurface.tsx", "<div className=\"lens-project-coding-empty\">Loading"],
      ["src/ui/features/app-pages/marketplace/editors/ScaffoldProfilePage.tsx", "<div className=\"lens-market-loading-row\">\n            Loading"],
      ["src/ui/features/app-pages/settings/AgentProfilePage.tsx", "<section className=\"lens-settings-loading-card\">"],
      ["src/ui/workbench/chrome/SessionSearchOverlay.tsx", "body=\"Loading conversations\""],
      ["src/ui/workbench/chrome/header/HeaderScaffoldControls.tsx", "body=\"Loading tools...\""],
    ] as const;

    for (const [path, pattern] of checks) {
      expect(source(path), `${path} still hand-rolls ${pattern}`).not.toContain(
        pattern,
      );
    }
  });
});
