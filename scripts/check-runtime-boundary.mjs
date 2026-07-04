import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = process.cwd();
const SOURCE_EXTENSIONS = new Set([".ts", ".tsx"]);

const failures = [];
const importPattern =
  /from\s+["'](@\/lib\/ipc(?:\/domain)?|@\/transport\/bridge\/[^"']+)["']|import\s*\(\s*["'](@\/lib\/ipc(?:\/domain)?|@\/transport\/bridge\/[^"']+)["']\s*\)/g;
const rawHelperNames = "invokeBackend/tauriListen/nativeListen/hasBackendBridge";
const rawHelperPattern = /\b(invokeBackend|tauriListen|nativeListen|hasBackendBridge)\b/;
const runtimeTransportImportPattern =
  /from\s+["'](@\/runtime\/transports\/[^"']+)["']|import\s*\(\s*["'](@\/runtime\/transports\/[^"']+)["']\s*\)/g;
const runtimeImplementationImportPattern =
  /from\s+["'](@\/runtime\/implementations\/[^"']+)["']|import\s*\(\s*["'](@\/runtime\/implementations\/[^"']+)["']\s*\)/g;
const globalRuntimeGetterPattern = /\bgetLensRuntime\b/;

const allowedImportPrefixes = ["src/runtime/"];

// The plugin backend-invoke door is a POLICED second transport seam: verbs
// are namespace-derived and unforgeable (conformanceGate.ts) and the wire id
// is gated by the wire-naming contract (C4 I3). It and its conformance test
// are allowed by name — a closed list, not a prefix.
const allowedRawHelperFiles = new Set([
  "src/plugin/runtime/backendInvoke.ts",
  "src/plugin/runtime/__tests__/backendInvoke.test.ts",
]);
const allowedRuntimeTransportImportFiles = allowedRawHelperFiles;

// Prime-law burn-down ratchet (same semantics as check-ui-architecture.mjs):
// known pre-existing violations, warned not failed; new violations fail; an
// entry that stops violating fails until deleted. The list only shrinks.
const GRANDFATHERED_VIOLATIONS = new Set([
  "runtime boundary transport import violation: src/stores/session/sessions/runtime/useGlobalAguiBridge.ts imports @/runtime/transports/nativeEvents",
  "runtime boundary transport import violation: src/stores/session/sessions/runtime/useSessionRuntimeEventSubscriptions.ts imports @/runtime/transports/nativeEvents",
  "runtime boundary transport import violation: src/stores/workbench/windows/nativeDesktop.ts imports @/runtime/transports/nativeDesktop",
]);
const grandfatheredHits = new Set();
const warnings = [];

function report(key) {
  if (GRANDFATHERED_VIOLATIONS.has(key)) {
    grandfatheredHits.add(key);
    warnings.push(key);
    return;
  }
  failures.push(key);
}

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

  runtimeTransportImportPattern.lastIndex = 0;
  let hasRuntimeTransportImport = false;
  while ((match = runtimeTransportImportPattern.exec(source)) !== null) {
    if (isInsideAny(relativeFile, allowedImportPrefixes)) continue;
    if (allowedRuntimeTransportImportFiles.has(relativeFile)) continue;
    hasRuntimeTransportImport = true;
    report(
      `runtime boundary transport import violation: ${relativeFile} imports ${match[1] ?? match[2]}`,
    );
  }

  if (
    rawHelperPattern.test(source) &&
    !hasRuntimeTransportImport &&
    !isInsideAny(relativeFile, allowedRawHelperPrefixes) &&
    !allowedRawHelperFiles.has(relativeFile)
  ) {
    report(
      `runtime boundary raw helper violation: ${relativeFile} references ${rawHelperNames}`,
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
      report(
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
    `Runtime boundary: ${warnings.length} grandfathered violation(s) remain ` +
      "(burn-down list in this script):",
  );
  for (const warning of warnings) console.warn(`  ~ ${warning}`);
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
