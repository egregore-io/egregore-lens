#!/usr/bin/env node
// Build guard: refuses any second @mention autocomplete implementation outside
// `src/ui/features/mentions/`.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const UI_ROOT = path.join(ROOT, "src", "ui");
const PLUGINS_ROOT = path.join(ROOT, "plugins");
const SCAN_ROOTS = [UI_ROOT, PLUGINS_ROOT];
const ALLOWED_DIR = path.join(UI_ROOT, "features", "mentions") + path.sep;
const ALLOWED_SHIMS = new Set([
  path.join(UI_ROOT, "features", "comments", "CommentMentions.tsx"),
]);

const FORBIDDEN_FILES = [
  path.join(UI_ROOT, "features", "chat", "composer", "ChatMentions.tsx"),
];

const FORBIDDEN_PATTERNS = [
  { name: "duplicate mention query regex", re: /\bMENTION_QUERY\s*=/ },
  { name: "duplicate mentionQueryAt definition", re: /\bfunction\s+mentionQueryAt\b/ },
  { name: "duplicate insertMention definition", re: /\bfunction\s+insertMention\b/ },
  { name: "duplicate mentionSpans definition", re: /\bfunction\s+mentionSpans\b/ },
];

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "__tests__") continue;
      walk(full, out);
    } else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\.(ts|tsx)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

const failures = [];
for (const forbidden of FORBIDDEN_FILES) {
  if (fs.existsSync(forbidden)) {
    failures.push(`${path.relative(ROOT, forbidden)}: forbidden duplicate mentions file`);
  }
}
for (const scanRoot of SCAN_ROOTS) {
  if (!fs.existsSync(scanRoot)) continue;
  for (const file of walk(scanRoot)) {
    if (file.startsWith(ALLOWED_DIR) || ALLOWED_SHIMS.has(file)) continue;
    const text = fs.readFileSync(file, "utf8");
    for (const { name, re } of FORBIDDEN_PATTERNS) {
      if (re.test(text)) {
        failures.push(`${path.relative(ROOT, file)}: ${name}`);
      }
    }
  }
}

if (failures.length) {
  console.error("Second @mention implementation detected outside src/ui/features/mentions/:");
  for (const line of failures) console.error(`  - ${line}`);
  process.exit(1);
}
console.log("check-mentions-single-module: OK");
