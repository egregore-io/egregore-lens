import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = process.cwd();
const SOURCE_EXTENSIONS = new Set([".css", ".ts", ".tsx"]);

const auditedRoots = [
  "src/app",
  "src/ui/design",
  "src/ui/extensions/action-board",
  "src/ui/features/projects",
];

const foundationRoots = ["src/ui/design/foundations"];
const legacySemanticAliasRoots = ["src"];
const legacySemanticAliases = [
  "background",
  "foreground",
  "card",
  "card-foreground",
  "popover",
  "popover-foreground",
  "primary",
  "primary-foreground",
  "secondary",
  "secondary-foreground",
  "muted",
  "muted-foreground",
  "accent",
  "accent-foreground",
  "destructive",
  "destructive-foreground",
  "border",
  "input",
  "ring",
  "panel",
  "panel-foreground",
  "radius",
];
const legacySemanticAliasPattern = new RegExp(
  `(?:var\\(--(?:${legacySemanticAliases.join("|")})\\)|["']--(?:${legacySemanticAliases.join("|")})["']\\s*:|--(?:${legacySemanticAliases.join("|")})\\s*:)`,
);

const literalStylePatterns = [
  {
    label: "literal color",
    pattern: /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/,
  },
  {
    label: "arbitrary literal color utility",
    pattern:
      /\b(?:bg|text|border|shadow|ring|from|via|to|fill|stroke)-\[(?!var\()[^\]]*(?:#|rgb|hsl)[^\]]*\]/,
  },
  {
    label: "arbitrary radius utility",
    pattern: /\brounded-\[(?!var\()[^\]]+\]/,
  },
  {
    label: "literal radius declaration",
    pattern: /border-radius:\s*(?!var\(|calc\(|clamp\()[0-9.]+(?:px|rem)/,
  },
  {
    label: "arbitrary spacing utility",
    pattern: /\b(?:p|px|py|pt|pr|pb|pl|m|mx|my|mt|mr|mb|ml|gap|gap-x|gap-y)-\[(?!var\()[^\]]+\]/,
  },
];

const failures = [];

for (const root of auditedRoots) {
  for (const file of walk(join(ROOT, root))) {
    const relativeFile = normalize(relative(ROOT, file));
    if (isInsideAny(relativeFile, foundationRoots)) continue;
    const lines = readFileSync(file, "utf8").split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      const previous = lines[index - 1] ?? "";
      if (line.includes("lens-style-allow") || previous.includes("lens-style-allow")) {
        continue;
      }
      for (const { label, pattern } of literalStylePatterns) {
        if (!pattern.test(line)) continue;
        failures.push(`${relativeFile}:${index + 1} ${label}: ${line.trim()}`);
      }
    }
  }
}

for (const root of legacySemanticAliasRoots) {
  for (const file of walk(join(ROOT, root))) {
    const relativeFile = normalize(relative(ROOT, file));
    const lines = readFileSync(file, "utf8").split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      const previous = lines[index - 1] ?? "";
      if (line.includes("lens-style-allow") || previous.includes("lens-style-allow")) {
        continue;
      }
      if (!legacySemanticAliasPattern.test(line)) continue;
      failures.push(`${relativeFile}:${index + 1} legacy semantic alias: ${line.trim()}`);
    }
  }
}

if (failures.length > 0) {
  console.error("UI style audit failed:");
  for (const failure of failures) console.error(`- ${failure}`);
  console.error(
    "\nMove values to src/ui/design/foundations or add a one-line lens-style-allow note for a true localized override.",
  );
  process.exit(1);
}

console.log("UI style audit passed.");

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

function extensionOf(file) {
  if (file.endsWith(".tsx")) return ".tsx";
  if (file.endsWith(".ts")) return ".ts";
  if (file.endsWith(".css")) return ".css";
  return "";
}

function isInsideAny(path, roots) {
  return roots.some((root) => path === root || path.startsWith(`${root}/`));
}

function normalize(path) {
  return path.split("\\").join("/");
}
