#!/usr/bin/env node
/**
 * C24 / Plugin Data Layer boundary gate.
 *
 * Enforces that ONLY `src-tauri/src-python/lens/plugin/data/engine.py` owns raw
 * SQLite (`sqlite3` / `better-sqlite3`) for plugin data, while explicitly
 * separating and verifying:
 *   1. `exceptionAndTypeImports`  — exception/type-only sqlite3 imports (no connect, no writes)
 *   2. `readOnlyExternalSources`  — core host strictly `?mode=ro` external readers (no writes)
 *   3. `hostOwnedSqliteStores`    — core Lens kernel/domain-owned stores (never under `plugins/`)
 *   4. `allowedLegacyFiles`       — frozen legacy ratchet list awaiting migration
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const defaultRepoRoot = path.resolve(__dirname, "..");

const SOLE_SQLITE_OWNER = "src-tauri/src-python/lens/plugin/data/engine.py";
const HOST_PREFIX = "src-tauri/src-python/lens/";
const SCAN_ROOTS = ["plugins", "src-tauri/src-python/lens", "src", "scripts"];
const CODE_EXTENSIONS = new Set([".py", ".ts", ".tsx", ".js", ".mjs", ".cjs"]);
const SQLITE_RE = /\b(?:import\s+sqlite3|from\s+sqlite3\b|sqlite3\.connect|better-sqlite3)\b/;
const FROM_SQLITE_CONNECT_RE = /\bfrom\s+sqlite3\s+import\b[^#\n]*\bconnect\b/;
const SQL_WRITE_RE =
  /\b(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|UPDATE\s+[a-zA-Z0-9_"`]+\s+SET|DELETE\s+FROM|CREATE\s+(?:TEMP\s+|TEMPORARY\s+)?(?:TABLE|INDEX|VIRTUAL\s+TABLE|TRIGGER|VIEW)|DROP\s+(?:TABLE|INDEX|TRIGGER|VIEW)|ALTER\s+TABLE|REPLACE\s+INTO)\b/i;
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
    relPath === "scripts/check-plugin-data-boundary.mjs" ||
    relPath === "scripts/check-hot-paths.py"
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

/** Extract all `sqlite3.connect(...)` call argument slices (multiline-safe). */
function extractSqliteConnectCalls(content) {
  const calls = [];
  const marker = "sqlite3.connect(";
  let pos = 0;
  while (pos < content.length) {
    const idx = content.indexOf(marker, pos);
    if (idx === -1) break;
    let depth = 0;
    let cursor = idx + marker.length - 1;
    while (cursor < content.length) {
      const ch = content[cursor];
      if (ch === "(") depth += 1;
      else if (ch === ")") {
        depth -= 1;
        if (depth === 0) {
          cursor += 1;
          break;
        }
      }
      cursor += 1;
    }
    calls.push(content.slice(idx, cursor));
    pos = cursor;
  }
  return calls;
}

function entryFile(entry) {
  return typeof entry === "string" ? entry : String(entry?.file ?? "");
}

export function checkPluginDataBoundary(repoRoot = defaultRepoRoot, allowlistPath = null) {
  const legacyFile =
    allowlistPath ?? path.join(repoRoot, "scripts", "plugin-data-boundary-legacy.json");
  const config = fs.existsSync(legacyFile)
    ? JSON.parse(fs.readFileSync(legacyFile, "utf8"))
    : {};

  const exceptionEntries = config.exceptionAndTypeImports ?? [];
  const readOnlyEntries = config.readOnlyExternalSources ?? [];
  const hostOwnedEntries = config.hostOwnedSqliteStores ?? [];
  const legacyEntries = config.allowedLegacyFiles ?? [];

  const categoryOf = new Map();
  const entryMeta = new Map();
  const categoryViolations = [];

  const registerCategory = (entries, category) => {
    for (const raw of entries) {
      const rel = entryFile(raw);
      if (!rel) continue;
      if (categoryOf.has(rel)) {
        categoryViolations.push(
          `${rel}: listed in multiple categories (${categoryOf.get(rel)} and ${category})`,
        );
        continue;
      }
      categoryOf.set(rel, category);
      entryMeta.set(rel, raw);
    }
  };

  registerCategory(exceptionEntries, "exceptionAndTypeImports");
  registerCategory(readOnlyEntries, "readOnlyExternalSources");
  registerCategory(hostOwnedEntries, "hostOwnedSqliteStores");
  registerCategory(legacyEntries, "allowedLegacyFiles");

  const files = [];
  for (const root of SCAN_ROOTS) {
    walk(path.join(repoRoot, root), repoRoot, files);
  }

  const violations = [];
  const matched = new Set();

  for (const { rel, full } of files) {
    const content = fs.readFileSync(full, "utf8");
    if (!SQLITE_RE.test(content)) continue;
    if (rel === SOLE_SQLITE_OWNER) continue;

    const category = categoryOf.get(rel);
    if (!category) {
      violations.push(rel);
      continue;
    }
    matched.add(rel);

    const connectCalls = extractSqliteConnectCalls(content);
    const importsConnectDirectly = FROM_SQLITE_CONNECT_RE.test(content);
    const hasSqlWrite = SQL_WRITE_RE.test(content);

    if (category === "exceptionAndTypeImports") {
      if (connectCalls.length > 0 || importsConnectDirectly) {
        categoryViolations.push(
          `${rel} (exceptionAndTypeImports): opens or imports sqlite3.connect`,
        );
      }
      if (hasSqlWrite) {
        categoryViolations.push(
          `${rel} (exceptionAndTypeImports): executes SQL write/DDL statements`,
        );
      }
    } else if (category === "readOnlyExternalSources") {
      if (!rel.startsWith(HOST_PREFIX)) {
        categoryViolations.push(
          `${rel} (readOnlyExternalSources): must reside under ${HOST_PREFIX}`,
        );
      }
      if (importsConnectDirectly) {
        categoryViolations.push(
          `${rel} (readOnlyExternalSources): use explicit sqlite3.connect(..., mode=ro, uri=True) instead of bare connect import`,
        );
      }
      for (const call of connectCalls) {
        if (!/mode=ro/.test(call) || !/uri\s*=\s*True/.test(call)) {
          categoryViolations.push(
            `${rel} (readOnlyExternalSources): sqlite3.connect() must open with mode=ro and uri=True`,
          );
        }
      }
      if (hasSqlWrite) {
        categoryViolations.push(
          `${rel} (readOnlyExternalSources): contains SQL write/DDL statements`,
        );
      }
    } else if (category === "hostOwnedSqliteStores") {
      if (!rel.startsWith(HOST_PREFIX)) {
        categoryViolations.push(
          `${rel} (hostOwnedSqliteStores): plugin or non-host paths cannot be classified as host-owned SQLite stores`,
        );
      }
      const meta = entryMeta.get(rel);
      if (typeof meta !== "object" || !meta?.contract || !meta?.store) {
        categoryViolations.push(
          `${rel} (hostOwnedSqliteStores): must declare non-empty contract and store metadata`,
        );
      }
    }
  }

  const staleAllowlist = [...categoryOf.keys()].filter((rel) => !matched.has(rel)).sort();
  return {
    ok:
      violations.length === 0 &&
      staleAllowlist.length === 0 &&
      categoryViolations.length === 0,
    violations: violations.sort(),
    staleAllowlist,
    categoryViolations: categoryViolations.sort(),
    counts: {
      exceptionAndTypeImports: exceptionEntries.length,
      readOnlyExternalSources: readOnlyEntries.length,
      hostOwnedSqliteStores: hostOwnedEntries.length,
      allowedLegacyFiles: legacyEntries.length,
    },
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
    if (result.categoryViolations.length > 0) {
      console.error("[c24-boundary] Ownership category invariant violations:");
      for (const msg of result.categoryViolations) {
        console.error(`  - ${msg}`);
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
  const c = result.counts;
  console.log(
    `[c24-boundary] OK — zero unauthorized raw SQLite files ` +
      `(exception/type: ${c.exceptionAndTypeImports}, read-only sources: ${c.readOnlyExternalSources}, ` +
      `host-owned stores: ${c.hostOwnedSqliteStores}, legacy ratchet: ${c.allowedLegacyFiles}).`,
  );
}
