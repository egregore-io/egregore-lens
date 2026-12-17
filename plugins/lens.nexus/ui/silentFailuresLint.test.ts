// @vitest-environment node
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const UI_ROOT = dirname(fileURLToPath(import.meta.url));
const EMPTY_CATCH_RE = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/g;
const BARE_PROMISE_SWALLOW_RE = /\.catch\(\s*(?:\([^)]*\))?\s*=>\s*\{\s*\}\s*\)/g;

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "__tests__" || entry.name === "node_modules") continue;
      out.push(...walkTsFiles(full));
    } else if (
      (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx"))
      && !entry.name.includes(".test.")
      && !entry.name.includes(".spec.")
    ) {
      out.push(full);
    }
  }
  return out.sort();
}

describe("silent-failure CI lint (plugins/lens.nexus/ui)", () => {
  it("forbids bare empty catch blocks across plugins/lens.nexus/ui production files", () => {
    const violations: string[] = [];
    for (const file of walkTsFiles(UI_ROOT)) {
      const text = readFileSync(file, "utf8");
      for (const m of text.matchAll(EMPTY_CATCH_RE)) {
        const line = text.slice(0, m.index).split("\n").length;
        violations.push(`${relative(UI_ROOT, file)}:${line}: bare empty catch block`);
      }
    }
    expect(violations).toEqual([]);
  });

  it("forbids bare .catch(() => {}) on delivery, hooks, and read-mark modules", () => {
    const criticalModules = [
      "sessionOutgoing.ts",
      "hookRequests.ts",
      "laneInboxReads.ts",
    ];
    const violations: string[] = [];
    for (const rel of criticalModules) {
      const text = readFileSync(join(UI_ROOT, rel), "utf8");
      for (const m of text.matchAll(BARE_PROMISE_SWALLOW_RE)) {
        const line = text.slice(0, m.index).split("\n").length;
        violations.push(`${rel}:${line}: bare .catch(() => {})`);
      }
    }
    expect(violations).toEqual([]);
  });
});
