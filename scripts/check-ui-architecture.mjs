import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = process.cwd();
const SOURCE_EXTENSIONS = new Set([".ts", ".tsx"]);

const checks = [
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
];

const failures = [];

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

function extensionOf(file) {
  if (file.endsWith(".tsx")) return ".tsx";
  if (file.endsWith(".ts")) return ".ts";
  return "";
}

function normalize(path) {
  return path.split("\\").join("/");
}
