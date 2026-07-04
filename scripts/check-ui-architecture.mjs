import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = process.cwd();
const SOURCE_EXTENSIONS = new Set([".ts", ".tsx"]);

const checks = [
  {
    name: "source must not import removed shadcn compatibility wrappers",
    root: "src",
    deny: [/@\/ui\/components\/ui/, /@\/components\/ui/, /components\/ui\//],
  },
  {
    name: "features must not import raw bridge or transport",
    root: "src/ui/features",
    deny: [/@\/lib\/ipc/, /@\/transport\/bridge/],
  },
  {
    name: "extension UI must use the extension host boundary",
    root: "src/ui/extensions",
    ignore: ["src/ui/extensions/host.ts"],
    deny: [/@\/stores/, /@\/ui\/features/, /@\/transport/, /@\/lib\/ipc/],
  },
  {
    name: "extension UI must not consume store hook escape hatches",
    root: "src/ui/extensions",
    ignore: ["src/ui/extensions/host.ts"],
    skipTests: true,
    deny: [
      /\buseExtensionSessionStore\b/,
      /\buseScaffoldPort\b/,
      /\buseExplorerSurfaceState\b/,
      /\bLAYOUT_SURFACE_CLOSED_EVENT\b/,
    ],
  },
  {
    name: "extension store opener must not special-case left rail routing",
    root: "src/stores/extensions",
    deny: [
      /\bRAIL_SLOT\b/,
      /slot\s*===\s*["']left["']/,
      /slot\s*!==\s*["']left["']/,
      /preferredSlot\s*===\s*["']left["']/,
      /regionAffinity\s*===\s*["']left["']/,
    ],
  },
  {
    name: "design system must not import app behavior",
    root: "src/ui/design",
    deny: [/@\/stores/, /@\/ui\/features/, /@\/transport/, /@\/lib\/ipc/],
  },
  {
    name: "workbench chrome must not import concrete extension implementations",
    root: "src/ui/workbench",
    // Deny the import specifier (static or dynamic) — a bare /action-board/
    // also matched fixture STRING ids in tests (e.g. the P1-9 grandfathered
    // legacy id), which are not imports of the implementation.
    deny: [/["']@\/ui\/extensions\/action-board/, /from ["'][^"']*action-board/],
  },
  {
    name: "project rail must use generic contributed surface chrome",
    root: "src/ui/features/projects",
    deny: [
      /ExtensionsNavGroup/,
      /extensionsOpen/,
      /setExtensionsOpen/,
      /onOpenExtensions/,
      /activePane\?\.kind === "extension"/,
    ],
  },
  {
    name: "context explorer must not use legacy detached-window state",
    root: "src",
    deny: [
      /canOpenContextExplorerWindow/,
      /setContextExplorerDetached/,
      /isContextExplorerDetached/,
      /subscribeContextExplorerDock/,
      /lensWindow=context_explorer/,
    ],
  },
  {
    // Surface tiling: the generic renderer must stay feature-agnostic. Features
    // are reached only through the injected surface resolver, never imported.
    name: "generic tiling renderer must not import feature components",
    root: "src/ui/workbench/layout",
    deny: [/@\/ui\/features\//],
  },
  {
    // `main` is the only permanent region; no public API may close it.
    name: "no public API may expose closeRegion(\"main\")",
    root: "src",
    ignore: ["src/ports/layout/LayoutPort.ts"],
    deny: [/closeRegion\(\s*["']main["']\s*\)/],
  },
  {
    name: "workbench layout must not revive legacy slot migration",
    root: "src/stores/workbench/layout",
    deny: [
      /migrateLegacyLayout/,
      /LegacyLayoutInput/,
      /LEGACY_WINDOW_STORAGE_KEY/,
      /egregore-lens\.workbench-windows\.v1/,
    ],
  },
];

const failures = [];

// Prime-law burn-down ratchet (closed, enumerated — no factories). These are
// the KNOWN pre-existing extension-host-boundary violations, grandfathered so
// this check can hard-gate in CI today. Rules:
//   - a violation in this set is reported as a warning, not a failure;
//   - a NEW violation (not in this set) fails the check — the boundary is law
//     for all new code;
//   - an entry whose violation no longer occurs fails the check until the
//     entry is deleted — the list only shrinks, never silently grows stale.
const GRANDFATHERED_VIOLATIONS = new Set([
  "extension UI must use the extension host boundary: src/ui/extensions/action-board/ActionBoardDashboardWidget.tsx matches /@\\/stores/",
  "extension UI must use the extension host boundary: src/ui/extensions/action-board/ActionBoardSurface.tsx matches /@\\/stores/",
  "extension UI must use the extension host boundary: src/ui/extensions/chat.tsx matches /@\\/stores/",
  "extension UI must use the extension host boundary: src/ui/extensions/project-wiki/ProjectWikiSurface.test.tsx matches /@\\/stores/",
  "extension UI must use the extension host boundary: src/ui/extensions/project-wiki/ProjectWikiSurface.tsx matches /@\\/stores/",
  "extension UI must use the extension host boundary: src/ui/extensions/projects-dashboard/ProjectCodingSurface.test.tsx matches /@\\/stores/",
  "extension UI must use the extension host boundary: src/ui/extensions/projects-dashboard/ProjectCodingSurface.tsx matches /@\\/stores/",
  "extension UI must use the extension host boundary: src/ui/extensions/projects-dashboard/ProjectDashboardWidgets.tsx matches /@\\/ui\\/features/",
  "extension UI must use the extension host boundary: src/ui/extensions/projects-dashboard/ProjectsDashboardSurface.navigation.test.tsx matches /@\\/stores/",
  "extension UI must use the extension host boundary: src/ui/extensions/projects-dashboard/ProjectsDashboardSurface.tsx matches /@\\/stores/",
  "extension UI must use the extension host boundary: src/ui/extensions/projects-dashboard/projectsDashboardNavigation.ts matches /@\\/stores/",
]);
const grandfatheredHits = new Set();
const warnings = [];

const removedCompatibilityTrees = ["src/ui/components/ui"];

for (const tree of removedCompatibilityTrees) {
  if (exists(join(ROOT, tree))) {
    failures.push(`removed compatibility tree must not exist: ${tree}`);
  }
}

for (const check of checks) {
  for (const file of walk(join(ROOT, check.root))) {
    const relativeFile = normalize(relative(ROOT, file));
    if (check.ignore?.includes(relativeFile)) continue;
    if (check.skipTests && isTest(relativeFile)) continue;
    const source = readFileSync(file, "utf8");
    for (const pattern of check.deny) {
      if (!pattern.test(source)) continue;
      const key = `${check.name}: ${relativeFile} matches ${pattern}`;
      if (GRANDFATHERED_VIOLATIONS.has(key)) {
        grandfatheredHits.add(key);
        warnings.push(key);
        continue;
      }
      failures.push(key);
    }
  }
}

requireSourceIncludes(
  "src/ports/extensions/ExtensionPort.ts",
  [
    "preferredChrome: SlotChrome",
    "preferredSlot: WorkbenchSlotId",
    "ExtensionCommandContribution",
    "ExtensionModalContribution",
    "ExtensionToastContribution",
    "ExtensionChipContribution",
    "ExtensionDockItemContribution",
  ],
  "extension surfaces must target panes through the shared workbench protocol",
);

requireSourceIncludes(
  "src/stores/extensions/extensionHost.ts",
  ["unregisterExtension", "windows.closePane", "createCapabilityRegistry"],
  "extension host must own typed capability registration and unload cleanup",
);

// --- Surface tiling multiplexer contracts ---------------------------------

requireSourceIncludes(
  "src/stores/workbench/layout/persistence.ts",
  ["egregore-lens.surface-tiling-layout.v1", "schemaVersion !== 2"],
  "tiling persistence must use the dedicated v1 key and reject non-v2 payloads",
);

requireSourceIncludes(
  "src/ui/workbench/protocol/layoutReducer.ts",
  ["ensureMainInvariant", "removeUnreferencedSurfaces", "closePolicy === \"locked\""],
  "tiling reducer must enforce the main invariant, GC surfaces, and honor locked surfaces",
);

requireSourceIncludes(
  "src/ports/layout/LayoutPort.ts",
  ["OptionalRegionId", "maximizeSurface", "restoreMaximizedSurface"],
  "LayoutPort must scope region commands to optional regions and own maximize",
);

// The tiled workbench is the structural-layout owner. The old slot renderer has
// been removed, so this check intentionally rejects reviving the flag path.
requireSourceIncludes(
  "src/ui/workbench/TiledWorkbench.tsx",
  ["useLayoutPort", "TiledLayout", "resolveSurface"],
  "TiledWorkbench must render regions from LayoutPort via the shared TiledLayout",
);

requireSourceIncludes(
  "src/ui/workbench/layout/TiledLayout.tsx",
  ["RegionFrame", "MaximizedSurfaceLayer", "FloatingSurfaceLayer", "resizeRegion"],
  "TiledLayout must compose the generic region/maximize/floating renderers",
);

requireSourceIncludes(
  "src/ui/workbench/chrome/WorkbenchShell.tsx",
  ["LayoutStoreProvider", "TiledWorkbench", "SettingsProvider"],
  "shell must mount the tiled workbench under layout/settings providers",
);

requireSourceExcludes(
  "src/ui/workbench/index.ts",
  ["WorkbenchRoot", "isTiledWorkbenchEnabled"],
  "workbench index must not export legacy slot renderer or tiling flag",
);

requireTypeBlockFieldExcludes(
  "src/ui/workbench/protocol/tiling.ts",
  "SurfaceInstance",
  [
    "actionItems",
    "chat",
    "content",
    "doc",
    "draft",
    "file",
    "files",
    "messages",
    "projectDetail",
    "provider",
    "rows",
    "runtime",
    "scaffoldState",
    "scaffolds",
    "snapshot",
    "toolCalls",
  ],
  "SurfaceInstance must remain structural and not carry feature state",
);

requireTypeBlockFieldExcludes(
  "src/ui/workbench/protocol/tiling.ts",
  "RegionLayout",
  [
    "actionItems",
    "chat",
    "content",
    "doc",
    "draft",
    "file",
    "files",
    "messages",
    "projectDetail",
    "provider",
    "rows",
    "runtime",
    "scaffoldState",
    "scaffolds",
    "snapshot",
    "toolCalls",
  ],
  "RegionLayout must remain structural and not carry feature state",
);

for (const entry of GRANDFATHERED_VIOLATIONS) {
  if (!grandfatheredHits.has(entry)) {
    failures.push(
      `grandfathered violation no longer occurs — delete its entry (the ` +
        `burn-down list only shrinks): ${entry}`,
    );
  }
}

if (warnings.length > 0) {
  console.warn(
    `UI architecture: ${warnings.length} grandfathered prime-law violation(s) ` +
      "remain (burn-down list in this script):",
  );
  for (const warning of warnings) console.warn(`  ~ ${warning}`);
}

if (failures.length > 0) {
  console.error("UI architecture check failed:");
  for (const failure of failures) console.error(`- ${failure}`);
  process.exit(1);
}

console.log("UI architecture check passed.");

function* walk(path) {
  for (const entry of readdirSync(path)) {
    const fullPath = join(path, entry);
    const stat = statSync(fullPath);
    if (stat.isDirectory()) {
      yield* walk(fullPath);
      continue;
    }
    if (SOURCE_EXTENSIONS.has(extensionOf(entry))) yield fullPath;
  }
}

function exists(path) {
  try {
    statSync(path);
    return true;
  } catch {
    return false;
  }
}

function extensionOf(file) {
  if (file.endsWith(".tsx")) return ".tsx";
  if (file.endsWith(".ts")) return ".ts";
  return "";
}

function isTest(file) {
  return /\.test\.[cm]?[tj]sx?$/.test(file) || file.includes("/__tests__/");
}

function normalize(path) {
  return path.split("\\").join("/");
}

function requireSourceIncludes(file, needles, message) {
  const source = readFileSync(join(ROOT, file), "utf8");
  for (const needle of needles) {
    if (source.includes(needle)) continue;
    failures.push(`${message}: ${file} is missing ${needle}`);
  }
}

function requireSourceExcludes(file, needles, message) {
  const source = readFileSync(join(ROOT, file), "utf8");
  for (const needle of needles) {
    if (!source.includes(needle)) continue;
    failures.push(`${message}: ${file} still contains ${needle}`);
  }
}

function requireTypeBlockFieldExcludes(file, typeName, fields, message) {
  const source = readFileSync(join(ROOT, file), "utf8");
  const block = typeBlock(source, typeName);
  if (!block) {
    failures.push(`${message}: ${file} is missing type ${typeName}`);
    return;
  }
  const fieldPattern = new RegExp(
    `^\\s*(${fields.map(escapeRegExp).join("|")})\\??\\s*:`,
    "m",
  );
  const match = fieldPattern.exec(block);
  if (match) {
    failures.push(`${message}: ${file} ${typeName} includes ${match[1]}`);
  }
}

function typeBlock(source, typeName) {
  const marker = `export type ${typeName} = {`;
  const start = source.indexOf(marker);
  if (start < 0) return "";
  let braceDepth = 0;
  let seenOpen = false;
  for (let index = start; index < source.length; index += 1) {
    const char = source[index];
    if (char === "{") {
      braceDepth += 1;
      seenOpen = true;
    } else if (char === "}") {
      braceDepth -= 1;
      if (seenOpen && braceDepth === 0) {
        return source.slice(start, index + 1);
      }
    }
  }
  return "";
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
