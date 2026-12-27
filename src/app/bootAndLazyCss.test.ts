/**
 * regression guard: every shell/chrome/tab/rail/dock stylesheet must
 * stay reachable from the boot entry graph (so cold start renders styled chrome
 * before any lazy surface loads), and every lazy surface chunk must statically
 * reach the stylesheets for its own rendered markup without freeloading on
 * another lazy chunk.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = process.cwd();

const STATIC_IMPORT_RE =
  /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/gm;
const TYPE_ONLY_RE = /(?:^|\n)\s*(?:import|export)\s+type\s+/;
const CSS_IMPORT_RE = /@import\s+(?:url\()?['"]([^'"]+)['"]\)?/g;

function resolveModule(fromFile: string, specifier: string): string | null {
  let base: string;
  if (specifier.startsWith("@/")) {
    base = resolve(ROOT, "src", specifier.slice(2));
  } else if (specifier.startsWith(".")) {
    base = resolve(dirname(fromFile), specifier);
  } else {
    return null;
  }
  if (base.endsWith(".css")) {
    return existsSync(base) ? base : null;
  }
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.js`,
    `${base}.jsx`,
    resolve(base, "index.ts"),
    resolve(base, "index.tsx"),
    resolve(base, "index.js"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return null;
}

function collectReachableCss(entries: readonly string[]): Set<string> {
  const visitedCode = new Set<string>();
  const cssQueue: string[] = [];
  const codeStack = entries.map((entry) => resolve(ROOT, entry));

  while (codeStack.length > 0) {
    const file = codeStack.pop()!;
    if (visitedCode.has(file) || !existsSync(file)) continue;
    visitedCode.add(file);
    const source = readFileSync(file, "utf8");
    STATIC_IMPORT_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = STATIC_IMPORT_RE.exec(source)) !== null) {
      if (TYPE_ONLY_RE.test(match[0])) continue;
      const target = resolveModule(file, match[1]);
      if (!target) continue;
      if (target.endsWith(".css")) {
        cssQueue.push(target);
      } else if (!visitedCode.has(target)) {
        codeStack.push(target);
      }
    }
  }

  const visitedCss = new Set<string>();
  while (cssQueue.length > 0) {
    const cssFile = cssQueue.pop()!;
    if (visitedCss.has(cssFile) || !existsSync(cssFile)) continue;
    visitedCss.add(cssFile);
    const source = readFileSync(cssFile, "utf8");
    CSS_IMPORT_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = CSS_IMPORT_RE.exec(source)) !== null) {
      const target = resolveModule(cssFile, match[1]);
      if (target?.endsWith(".css") && !visitedCss.has(target)) {
        cssQueue.push(target);
      }
    }
  }

  return visitedCss;
}

function rel(absPath: string): string {
  return absPath.slice(ROOT.length + 1).replace(/\\/g, "/");
}

describe("boot and lazy chunk CSS reachability", () => {
  it("loads all workbench chrome, tab, rail, dock, and boot-control CSS at cold start", () => {
    const bootCss = new Set(
      Array.from(collectReachableCss(["src/app/entry.ts", "src/app/main.tsx"]), rel),
    );

    const requiredBootStylesheets = [
      "src/app/layer-order.css",
      "src/app/styles/shell-base.css",
      "src/ui/workbench/chrome/chrome.css",
      "src/ui/workbench/chrome/header/header-controls.css",
      "src/ui/workbench/layout/paneTabs.css",
      "src/ui/workbench/layout/tiling.css",
      "src/ui/workbench/layout/plates.css",
      "src/ui/workbench/frame/surfaceFrame.css",
      "src/ui/workbench/overlays/overlays.css",
      "src/ui/workbench/windows/windowRail.css",
      "src/ui/features/projects/projects-rail.css",
      "src/ui/features/projects/rail/WorkspaceRail.css",
      "src/ui/features/projects/rail/WorkspaceDock.css",
      "src/ui/features/projects/rail/WorkspaceTheme.css",
      "src/ui/extensions/action-board/action-board-rail.css",
      "src/ui/extensions/action-board/action-board-list.css",
      "src/ui/features/chat/chat-shell-chrome.css",
    ];

    for (const stylesheet of requiredBootStylesheets) {
      expect(bootCss.has(stylesheet), `${stylesheet} must be in boot CSS`).toBe(true);
    }

    // Heavy feature surface CSS must remain out of boot so cold start stays fast.
    expect(bootCss.has("src/ui/extensions/action-board/action-board.css")).toBe(false);
    expect(bootCss.has("src/ui/extensions/projects-dashboard/projects-dashboard.css")).toBe(false);
    expect(bootCss.has("src/ui/features/chat/chat-shell.css")).toBe(false);
  });

  it("ensures split lazy feature chunks reach their own stylesheets directly", () => {
    const expectations: ReadonlyArray<readonly [string, readonly string[]]> = [
      [
        "src/ui/extensions/action-board/ActionBoardRail.tsx",
        ["src/ui/extensions/action-board/action-board-rail.css"],
      ],
      [
        "src/ui/extensions/action-board/ActionBoardDecisionSurface.tsx",
        [
          "src/ui/extensions/action-board/action-board.css",
          "src/ui/extensions/action-board/action-board-mobile.css",
          "src/ui/extensions/action-board/ticketPage.css",
        ],
      ],
      [
        "src/ui/extensions/action-board/ActionBoardTaskOpen.tsx",
        [
          "src/ui/extensions/action-board/action-board.css",
          "src/ui/extensions/action-board/action-board-mobile.css",
          "src/ui/extensions/action-board/ticketPage.css",
          "src/ui/extensions/action-board/TicketStoryStrip.css",
          "src/ui/extensions/action-board/ticketConversation.css",
        ],
      ],
      [
        "src/ui/extensions/action-board/ActionBoardDashboardWidget.tsx",
        [
          "src/ui/extensions/action-board/action-board.css",
        ],
      ],
      [
        "src/ui/extensions/projects-dashboard/ProjectsHomeItem.tsx",
        ["src/ui/extensions/projects-dashboard/ProjectsHome.css"],
      ],
      [
        "src/ui/extensions/projects-dashboard/ProjectDashboardWidgets.tsx",
        ["src/ui/extensions/projects-dashboard/projects-dashboard.css"],
      ],
      [
        "src/ui/extensions/projects-dashboard/OverviewActionables.tsx",
        [
          "src/ui/extensions/projects-dashboard/projects-dashboard.css",
          "src/ui/extensions/projects-dashboard/control-center-tabs.css",
          "src/ui/extensions/project-wiki/components/documentDecision.css",
        ],
      ],
      [
        "src/ui/extensions/projects-dashboard/ProjectNeedsYouPanel.tsx",
        [
          "src/ui/extensions/projects-dashboard/projects-dashboard.css",
          "src/ui/extensions/projects-dashboard/control-center-tabs.css",
          "src/ui/extensions/project-wiki/components/documentDecision.css",
        ],
      ],
      [
        "src/ui/extensions/projects-dashboard/ProjectCodingSurface.tsx",
        [
          "src/ui/extensions/projects-dashboard/projects-dashboard.css",
          "src/ui/extensions/projects-dashboard/project-sections.css",
          "src/ui/extensions/projects-dashboard/projectDeco.css",
        ],
      ],
      [
        "src/ui/extensions/projects-dashboard/ProjectCodingFilesSurface.tsx",
        [
          "src/ui/extensions/projects-dashboard/projects-dashboard.css",
          "src/ui/extensions/projects-dashboard/project-sections.css",
          "src/ui/extensions/projects-dashboard/projectDeco.css",
        ],
      ],
      [
        "src/ui/extensions/projects-dashboard/ProjectCodingPanelsSurface.tsx",
        [
          "src/ui/extensions/projects-dashboard/projects-dashboard.css",
          "src/ui/extensions/projects-dashboard/project-sections.css",
          "src/ui/extensions/projects-dashboard/projectDeco.css",
        ],
      ],
      [
        "src/ui/extensions/project-wiki/PageHistory.tsx",
        [
          "src/ui/extensions/project-wiki/components.css",
          "src/ui/extensions/project-wiki/page.css",
          "src/ui/extensions/project-wiki/DirectoryCover.css",
          "src/ui/extensions/project-wiki/nerve-home.css",
          "src/ui/extensions/project-wiki/HistoryComparison.css",
        ],
      ],
      [
        "src/ui/extensions/project-wiki/DocumentationCoverage.tsx",
        [
          "src/ui/extensions/project-wiki/DocumentationCoverage.css",
          "src/ui/extensions/project-wiki/components.css",
          "src/ui/extensions/project-wiki/page.css",
          "src/ui/extensions/project-wiki/reader.css",
        ],
      ],
      [
        "src/ui/extensions/project-wiki/components/DecisionBlock.tsx",
        [
          "src/ui/extensions/project-wiki/components.css",
          "src/ui/extensions/project-wiki/components/documentDecision.css",
          "src/ui/extensions/projects-dashboard/projects-dashboard.css",
          "src/ui/extensions/projects-dashboard/control-center-tabs.css",
        ],
      ],
      [
        "src/ui/extensions/project-wiki/components/Evidence.tsx",
        ["src/ui/extensions/project-wiki/components.css"],
      ],
      [
        "src/ui/features/app-pages/settings/AppearancePage.tsx",
        ["src/ui/features/app-pages/settings/nativeSettings.css"],
      ],
    ];

    for (const [entry, required] of expectations) {
      const css = new Set(Array.from(collectReachableCss([entry]), rel));
      for (const stylesheet of required) {
        expect(css.has(stylesheet), `${entry} must reach ${stylesheet}`).toBe(true);
      }
    }
  });

  it("lazy boot fallbacks have real CSS classes and non-empty loading states", () => {
    const abRegister = readFileSync(
      resolve(ROOT, "src/ui/extensions/action-board/register.ts"),
      "utf8",
    );
    const abRailCss = readFileSync(
      resolve(ROOT, "src/ui/extensions/action-board/action-board-rail.css"),
      "utf8",
    );
    const scaffoldsIndex = readFileSync(
      resolve(ROOT, "src/ui/scaffolds/index.ts"),
      "utf8",
    );

    // Action Board rail skeleton uses real classes defined in action-board-rail.css.
    for (const cls of [
      "lens-board-rail-wrap",
      "lens-board-rail-heading",
      "lens-board-rail-skeleton-list",
      "lens-board-rail-skeleton-row",
    ]) {
      expect(abRegister).toContain(cls);
      expect(abRailCss).toContain(`.${cls}`);
    }
    expect(abRegister).not.toContain("ab-rail--loading");

    // TrackData renders children with empty tracks / unavailable status while suspended.
    expect(abRegister).toContain("UNAVAILABLE_TRACK_STATUS");
    expect(abRegister).toContain("children({ tracks: EMPTY_ACTION_ITEMS, status: UNAVAILABLE_TRACK_STATUS })");

    // NewPanePicker (and lazy panes) supply an explicit loading state instead of null.
    const surfacePending = readFileSync(
      resolve(ROOT, "src/ui/design/primitives/display/SurfacePending.tsx"),
      "utf8",
    );
    expect(scaffoldsIndex).toContain("Opening pane picker");
    expect(scaffoldsIndex).toContain("SurfacePending");
    expect(surfacePending).toContain('role: "status"');
  });
});
