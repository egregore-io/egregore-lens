// @vitest-environment jsdom
// Every window and what it puts into the two rails while it is large. A new window has to be added here, and no
// window may reach the rails past the shared parts in this folder.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import "@/app/bundledExtensions";
import "@/ui/scaffolds";
import { listRegisteredExtensionSurfaces } from "@/stores/extensions/extensionHost";
import { listPaneContributions } from "@/ui/workbench/protocol";

type Large = { left?: string[]; right?: string[] } | "list in the left rail" | "one page" | "stays small" | "part of another window";

/** "list in the left rail": its list stands there in both sizes, with Workspace beside it.
 * "one page": it has neither a list nor tools of its own, so it stands alone between Workspace and the rail. */
const windows: Record<string, Large> = {
  "agents": "one page",
  "aux_lane": "stays small",
  "browser": { left: ["sites"] },
  "chat": "stays small",
  "context_explorer": "one page",
  "extensions": "one page",
  "files": { left: ["files", "outline", "pdf", "slides"], right: ["comments", "notes", "versions", "history", "marks"] },
  "internal_notes": "one page",
  "lens.action-board/action-board": "list in the left rail",
  "lens.action-board/action-board-decision": "list in the left rail",
  "lens.action-board/action-board-detail": "list in the left rail",
  "lens.action-board/action-board-new": "list in the left rail",
  "lens.action-board/action-board-settings": "list in the left rail",
  "lens.action-board/action-board-task": { right: ["ticket"] },
  "lens.action-board/jira-routing": "list in the left rail",
  "lens.activity/change-detail": { left: ["files"], right: ["comments"] },
  "lens.activity/change-diff": { left: ["files"], right: ["comments"] },
  "lens.activity/changes": "one page",
  "lens.activity/commit-window": "one page",
  "lens.activity/ticket-activity": "part of another window",
  "lens.activity/ticket-activity-card": "part of another window",
  "lens.activity/ticket-activity-mark": "part of another window",
  "lens.nexus/nexus": { left: ["lists"], right: ["agent", "harness", "ram"] },
  "lens.nexus/nexus-agent-brief": "stays small",
  "lens.nexus/nexus-agents": { left: ["lists"], right: ["agent", "harness", "ram"] },
  "lens.nexus/nexus-archived-threads": "one page",
  "lens.nexus/nexus-channels": "one page",
  "lens.nexus/nexus-context": "one page",
  "lens.nexus/nexus-conversation": "stays small",
  "lens.nexus/nexus-jobs": { left: ["lists"], right: ["job"] },
  "lens.nexus/nexus-mcps": "one page",
  "lens.nexus/nexus-pane": "one page",
  "lens.nexus/nexus-settings": "one page",
  "lens.nexus/nexus-skills": "one page",
  "lens.nexus/nexus-thread-brief": "stays small",
  "lens.projects/project-coding": { left: ["files"], right: ["changes"] },
  "lens.projects/project-coding-files": "part of another window",
  "lens.projects/project-coding-panels": "part of another window",
  "lens.projects/project-document": { left: ["contents"], right: ["comments"] },
  "lens.projects/project-wiki": { left: ["contents"], right: ["comments"] },
  "lens.projects/projects-dashboard": "list in the left rail",
  "lens.projects/projects-home-item": "one page",
  "lens.projects/projects-preferences": "list in the left rail",
  "lens.video/video": { left: ["media"], right: ["changes"] },
  "lens.video/video-settings": "one page",
  "logs": "one page",
  "mockups": { left: ["mockups"], right: ["edit", "notes"] },
  "new_pane": "one page",
  "profiles": "one page",
  "projects": "one page",
  "scaffolds": "one page",
  "session_brief": "stays small",
  "settings": { left: ["lists"] },
  "settings_nav": "part of another window",
  "shell": "one page",
  "task_list": "one page",
  "terminal": "one page",
};

const root = process.cwd();
const sources = ["src", "plugins"].flatMap((top) => readdirSync(join(root, top), { recursive: true, encoding: "utf8" })
  .filter((file) => /\.tsx?$/.test(file) && !/\.test\.|__tests__|node_modules/.test(file)).map((file) => join(top, file)));

describe("large windows", () => {
  it("says for every window what stands in its rails", () => {
    const known = [
      ...listRegisteredExtensionSurfaces().map(({ extension, surface }) => `${extension.id}/${surface.id}`),
      ...listPaneContributions().map((pane) => pane.id),
    ].sort();
    expect(known).toEqual(Object.keys(windows).sort());
  });

  it("lets a window reach the rails only through the shared parts", () => {
    const own = sources.filter((file) => !file.includes("wholeScreen/") &&
      !/workbench\/(layout|chrome)\/|features\/left-rail\//.test(file) &&
      /wholeScreen\/surfaceSlots|lens-ws-(left|right)-slot|data-whole-screen-(left|right)-tab|createPortal\([^;]*(data-region|lens-tiled-rail)/.test(readFileSync(join(root, file), "utf8")));
    expect(own).toEqual([]);
  });

  it("names every list and side a window hands over", () => {
    const named = new Set(Object.values(windows).flatMap((one) => typeof one === "string" ? [] : [...one.left ?? [], ...one.right ?? []]));
    const used = sources.flatMap((file) => [...readFileSync(join(root, file), "utf8")
      .matchAll(/<(?:WindowSide|WholeScreen(?:Left|Right)Tab)\s+id="([^"]+)"|<WindowList\s+kind="([^"]+)"/g)].map((match) => match[1] ?? match[2]!));
    expect([...new Set(used)].filter((id) => !named.has(id))).toEqual([]);
  });
});
