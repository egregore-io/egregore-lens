#!/usr/bin/env node
/**
 * C24 / T-1326 Plugin Data Layer boundary gate.
 *
 * Enforces that ONLY `src-tauri/src-python/lens/plugin/data/engine.py` owns raw
 * SQLite (`sqlite3` / `better-sqlite3`) in production code outside the frozen
 * legacy ratchet list (`scripts/plugin-data-boundary-legacy.json`).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const defaultRepoRoot = path.resolve(__dirname, "..");

const SOLE_SQLITE_OWNER = "src-tauri/src-python/lens/plugin/data/engine.py";
const SCAN_ROOTS = ["plugins", "src-tauri/src-python/lens", "src", "scripts"];
const CODE_EXTENSIONS = new Set([".py", ".ts", ".tsx", ".js", ".mjs", ".cjs"]);
const SQLITE_RE = /\b(?:import\s+sqlite3|from\s+sqlite3\b|sqlite3\.connect|better-sqlite3)\b/;
const IGNORE_DIRS = new Set([
  ".git",
  ".venv",
  "__pycache__",
  "node_modules",
  "dist",
  "build",
  "tests",
  "__tests__",
  "fixtures",
]);

function isTestFile(relPath) {
  const base = path.basename(relPath);
  return (
    base.startsWith("test_") ||
    base.endsWith("_test.py") ||
    base.includes(".test.") ||
    base.includes(".spec.") ||
    relPath === "scripts/check-plugin-data-boundary.mjs"
  );
}

function walk(dir, repoRoot, out) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (IGNORE_DIRS.has(entry.name)) continue;
      walk(full, repoRoot, out);
      continue;
    }
    if (!entry.isFile()) continue;
    if (!CODE_EXTENSIONS.has(path.extname(entry.name))) continue;
    const rel = path.relative(repoRoot, full).split(path.sep).join("/");
    if (isTestFile(rel)) continue;
    out.push({ rel, full });
  }
}

export function checkPluginDataBoundary(repoRoot = defaultRepoRoot, allowlistPath = null) {
  const legacyFile =
    allowlistPath ?? path.join(repoRoot, "scripts", "plugin-data-boundary-legacy.json");
  const legacyData = fs.existsSync(legacyFile)
    ? JSON.parse(fs.readFileSync(legacyFile, "utf8"))
    : { allowedLegacyFiles: [] };
  const allowlist = new Set(legacyData.allowedLegacyFiles ?? []);

  const files = [];
  for (const root of SCAN_ROOTS) {
    walk(path.join(repoRoot, root), repoRoot, files);
  }

  const violations = [];
  const matchedLegacy = new Set();

  for (const { rel, full } of files) {
    const content = fs.readFileSync(full, "utf8");
    if (!SQLITE_RE.test(content)) continue;
    if (rel === SOLE_SQLITE_OWNER) continue;
    if (allowlist.has(rel)) {
      matchedLegacy.add(rel);
      continue;
    }
    violations.push(rel);
  }

  const staleAllowlist = [...allowlist].filter((rel) => !matchedLegacy.has(rel)).sort();
  return {
    ok: violations.length === 0 && staleAllowlist.length === 0,
    violations: violations.sort(),
    staleAllowlist,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const rootFlagIdx = process.argv.indexOf("--root");
  const root =
    rootFlagIdx >= 0 && process.argv[rootFlagIdx + 1]
      ? path.resolve(process.argv[rootFlagIdx + 1])
      : defaultRepoRoot;
  const result = checkPluginDataBoundary(root);
  if (!result.ok) {
    if (result.violations.length > 0) {
      console.error("[c24-boundary] New raw SQLite usage outside lens/plugin/data/engine.py:");
      for (const file of result.violations) {
        console.error(`  - ${file} (use BackendHost.data typed API instead)`);
      }
    }
    if (result.staleAllowlist.length > 0) {
      console.error("[c24-boundary] Stale entries in scripts/plugin-data-boundary-legacy.json (remove them):");
      for (const file of result.staleAllowlist) {
        console.error(`  - ${file}`);
      }
    }
    process.exit(1);
  }
  console.log("[c24-boundary] OK — zero unauthorized raw SQLite files.");
}
