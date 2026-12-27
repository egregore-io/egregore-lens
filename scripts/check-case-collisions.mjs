#!/usr/bin/env node
/**
 * Build guard: refuses pairs of files whose paths or module stems differ only
 * in letter case, which collide on Windows and macOS case-insensitive
 * filesystems or TypeScript/Vite module resolution.
 */

import { readdirSync } from "node:fs";
import { basename, extname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SKIP_DIRS = new Set([
  ".git",
  ".venv",
  "__pycache__",
  "build",
  "coverage",
  "data",
  "dist",
  "node_modules",
  "out",
  "release",
  "target",
  "test-results",
]);

const MODULE_EXTS = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
]);

function walk(dir, relPrefix = "", out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const nextRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      walk(join(dir, entry.name), nextRel, out);
    } else if (entry.isFile()) {
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      out.push(rel);
    }
  }
  return out;
}

const files = walk(ROOT);
const byExactLower = new Map();
const byModuleStem = new Map();

for (const rel of files) {
  const exactKey = rel.toLowerCase();
  const exactGroup = byExactLower.get(exactKey) ?? [];
  exactGroup.push(rel);
  byExactLower.set(exactKey, exactGroup);

  const ext = extname(rel).toLowerCase();
  if (MODULE_EXTS.has(ext)) {
    const dir = posix.dirname(rel).toLowerCase();
    const base = basename(rel);
    const stem = base.slice(0, base.length - ext.length);
    const stemKey = `${dir}/${stem.toLowerCase()}`;
    const stemGroup = byModuleStem.get(stemKey) ?? [];
    stemGroup.push({ rel, stem });
    byModuleStem.set(stemKey, stemGroup);
  }
}

const problems = [];

for (const group of byExactLower.values()) {
  if (group.length > 1) {
    problems.push(`Path case collision: ${group.sort().join("  <->  ")}`);
  }
}

for (const group of byModuleStem.values()) {
  if (group.length < 2) continue;
  const distinctStems = new Set(group.map((entry) => entry.stem));
  if (distinctStems.size > 1) {
    const paths = group.map((entry) => entry.rel).sort();
    problems.push(`Module stem case collision: ${paths.join("  <->  ")}`);
  }
}

if (problems.length > 0) {
  console.error(
    `Case-collision check failed (${problems.length} colliding pair${problems.length === 1 ? "" : "s"}):`,
  );
  for (const line of problems.sort()) {
    console.error(`  - ${line}`);
  }
  console.error(
    "Rename one file in each pair by what it does so Windows and case-insensitive imports never collide.",
  );
  process.exit(1);
}

console.log(`Case-collision check passed (${files.length} files scanned).`);
