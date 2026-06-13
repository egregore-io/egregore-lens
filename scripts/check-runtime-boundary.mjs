import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = process.cwd();
const SOURCE_EXTENSIONS = new Set([".ts", ".tsx"]);

const failures = [];
const importPattern =
  /from\s+["'](@\/lib\/ipc(?:\/domain)?|@\/transport\/bridge\/[^"']+)["']|import\s*\(\s*["'](@\/lib\/ipc(?:\/domain)?|@\/transport\/bridge\/[^"']+)["']\s*\)/g;
const rawHelperPattern = /\b(invokeBackend|tauriListen|hasBackendBridge)\b/;
const runtimeImplementationImportPattern =
  /from\s+["'](@\/runtime\/implementations\/[^"']+)["']|import\s*\(\s*["'](@\/runtime\/implementations\/[^"']+)["']\s*\)/g;
const globalRuntimeGetterPattern = /\bgetLensRuntime\b/;

const allowedImportPrefixes = ["src/runtime/"];

const allowedRawHelperPrefixes = ["src/runtime/"];
const featureSurfaceRoots = ["src/ui/features", "src/ui/extensions"];

for (const file of walk(join(ROOT, "src"))) {
  const relativeFile = normalize(relative(ROOT, file));
  const source = readFileSync(file, "utf8");

  importPattern.lastIndex = 0;
  let match;
  while ((match = importPattern.exec(source)) !== null) {
    if (isInsideAny(relativeFile, allowedImportPrefixes)) continue;
    failures.push(
      `runtime boundary import violation: ${relativeFile} imports ${match[1] ?? match[2]}`,
    );
  }

  if (
    rawHelperPattern.test(source) &&
    !isInsideAny(relativeFile, allowedRawHelperPrefixes)
  ) {
    failures.push(
      `runtime boundary raw helper violation: ${relativeFile} references invokeBackend/tauriListen/hasBackendBridge`,
    );
  }
}

for (const root of featureSurfaceRoots) {
  for (const file of walk(join(ROOT, root))) {
    const relativeFile = normalize(relative(ROOT, file));
    if (isTest(relativeFile)) continue;
    const source = readFileSync(file, "utf8");

    runtimeImplementationImportPattern.lastIndex = 0;
    let match;
    while ((match = runtimeImplementationImportPattern.exec(source)) !== null) {
      failures.push(
        `feature runtime implementation import violation: ${relativeFile} imports ${match[1] ?? match[2]}`,
      );
    }

    if (globalRuntimeGetterPattern.test(source)) {
      failures.push(
        `feature runtime getter violation: ${relativeFile} references getLensRuntime`,
      );
    }
  }
}

if (failures.length > 0) {
  console.error("Runtime boundary check failed:");
  for (const failure of failures) console.error(`- ${failure}`);
  process.exit(1);
}

console.log("Runtime boundary check passed.");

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
  const index = file.lastIndexOf(".");
  return index >= 0 ? file.slice(index) : "";
}

function isInsideAny(file, prefixes) {
  return prefixes.some((prefix) => file === prefix || file.startsWith(prefix));
}

function normalize(path) {
  return path.split("\\").join("/");
}

function isTest(file) {
  return /\.test\.[cm]?[tj]sx?$/.test(file) || file.includes("/__tests__/");
}
