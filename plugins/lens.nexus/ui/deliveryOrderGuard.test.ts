import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const UI_ROOT = path.resolve(__dirname);

function collectNonTestTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectNonTestTsFiles(full));
      continue;
    }
    if (!/\.(ts|tsx)$/.test(entry.name)) continue;
    if (/\.test\.(ts|tsx)$/.test(entry.name)) continue;
    out.push(full);
  }
  return out;
}

describe("static guard: deliveryOrder.ts is the sole conversation-order authority", () => {
  const allFiles = collectNonTestTsFiles(UI_ROOT);
  const nonOrderFiles = allFiles.filter(
    (file) => path.resolve(file) !== path.resolve(UI_ROOT, "deliveryOrder.ts"),
  );

  it("forbids deleted duplicate ordering helpers outside deliveryOrder.ts", () => {
    const forbiddenSymbols = [
      "resolvePrePactInsertIndex",
      "sortRecordedRowsByPactOrder",
      "orderEvidenceIds",
      "suppressedSavedIndices",
      "insertPending",
    ];
    const violations: string[] = [];
    for (const file of nonOrderFiles) {
      const text = fs.readFileSync(file, "utf8");
      for (const sym of forbiddenSymbols) {
        if (new RegExp(`\\b${sym}\\b`).test(text)) {
          violations.push(`${path.relative(UI_ROOT, file)}: references deleted symbol ${sym}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("forbids sorting or splicing conversation rows outside deliveryOrder.ts", () => {
    const forbiddenPatterns: Array<{ name: string; re: RegExp }> = [
      {
        name: "direct conversation row .sort(...)",
        re: /\b(?:rows|savedRows|liveRows|canonicalRows|reconciled|transcriptRows|provedRows|baseRows|projectedRows|mergedRows)\s*\.sort\s*\(/,
      },
      {
        name: "direct conversation row .splice(insertAt, 0, ...)",
        re: /\b(?:rows|messages|reconciled|canonicalRows|transcriptRows)\s*\.splice\s*\([^)]*,\s*0\s*,/,
      },
      {
        name: "direct PACT revision comparison outside deliveryOrder.ts",
        re: /\bentry\.revision\s*-\s*[a-zA-Z0-9_.]+\.revision\b/,
      },
    ];
    const violations: string[] = [];
    for (const file of nonOrderFiles) {
      const text = fs.readFileSync(file, "utf8");
      for (const { name, re } of forbiddenPatterns) {
        const match = text.match(re);
        if (match) {
          violations.push(`${path.relative(UI_ROOT, file)}: ${name} (${match[0]})`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("deliveryOrder.ts never branches on harness name", () => {
    const deliveryOrderSrc = fs.readFileSync(path.join(UI_ROOT, "deliveryOrder.ts"), "utf8");
    // Strip comments so doc comments explaining the architecture do not trigger false positives.
    const withoutComments = deliveryOrderSrc
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/[^\n]*/g, "");
    const harnessBranchRe = /\b(?:claude|codex|antigravity|agy|opencode|hermes)\b/i;
    expect(harnessBranchRe.test(withoutComments)).toBe(false);
  });
});
