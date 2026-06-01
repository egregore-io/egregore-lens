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
    name: "design system must not import app behavior",
    root: "src/ui/design",
    deny: [/@\/stores/, /@\/ui\/features/, /@\/transport/, /@\/lib\/ipc/],
  },
  {
    name: "workbench chrome must not import concrete extension implementations",
    root: "src/ui/workbench",
    deny: [/@\/ui\/extensions\/action-board/, /action-board/],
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
    name: "context explorer must use workbench floating panes instead of detached windows",
    root: "src",
    deny: [
      /openContextExplorerWindow/,
      /canOpenContextExplorerWindow/,
      /setContextExplorerDetached/,
      /isContextExplorerDetached/,
      /subscribeContextExplorerDock/,
      /lensWindow=context_explorer/,
    ],
  },
];

const failures = [];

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
    const source = readFileSync(file, "utf8");
    for (const pattern of check.deny) {
      if (!pattern.test(source)) continue;
      failures.push(`${check.name}: ${relativeFile} matches ${pattern}`);
    }
  }
}

requireSourceIncludes(
  "src/ui/workbench/protocol/panes.ts",
  [
    "floating?: boolean",
    "floatingBounds?: Partial<WindowBounds>",
    '"floating"',
  ],
  "workbench pane protocol must support direct floating placement",
);

requireSourceIncludes(
  "src/stores/workbench/windows/windowStore.tsx",
  [
    'input.chrome === "floating"',
    "removePaneFromSlots(slots, paneId)",
    "addOrReplaceFloatingPane",
    "addOrReplaceFloatingWindow",
  ],
  "WindowPort openPane must own docked and floating pane placement",
);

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
