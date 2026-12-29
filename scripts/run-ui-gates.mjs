#!/usr/bin/env node
/**
 * Runs Lens UI / architecture / boundary gates independently so an earlier
 * failure never masks later gates. Exits non-zero if any gate fails.
 */
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const UI_ARCHITECTURE_GATES = [
  { id: "ui-architecture", command: process.execPath, args: ["scripts/check-ui-architecture.mjs"] },
  { id: "runtime-boundary", command: process.execPath, args: ["scripts/check-runtime-boundary.mjs"] },
  { id: "ui-styles", command: process.execPath, args: ["scripts/check-ui-styles.mjs"] },
  { id: "no-internal-ids", command: process.execPath, args: ["scripts/check-no-internal-ids.mjs"] },
  { id: "fallback-ledger", command: process.execPath, args: ["scripts/check-fallback-ledger.mjs"] },
];

export const ALL_STATIC_GATES = [
  ...UI_ARCHITECTURE_GATES,
  { id: "plugin-schema", command: process.execPath, args: ["scripts/generate-plugin-schema.mjs", "--check"] },
  { id: "plugin-data-boundary", command: process.execPath, args: ["scripts/check-plugin-data-boundary.mjs"] },
];

export function runGates(gates, options = {}) {
  const { cwd = process.cwd(), stdio = "inherit" } = options;
  const results = [];
  for (const gate of gates) {
    if (stdio === "inherit") {
      console.log(`\n=== Gate: ${gate.id} ===`);
    }
    const res = spawnSync(gate.command, gate.args, { cwd, stdio });
    const exitCode = typeof res.status === "number" ? res.status : 1;
    results.push({
      id: gate.id,
      ok: exitCode === 0,
      exitCode,
      error: res.error ? res.error.message : null,
    });
  }
  return {
    ok: results.every((r) => r.ok),
    results,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const all = process.argv.includes("--all");
  const gates = all ? ALL_STATIC_GATES : UI_ARCHITECTURE_GATES;
  const { ok, results } = runGates(gates);

  console.log("\n=== Gate summary (all gates executed independently) ===");
  for (const result of results) {
    const mark = result.ok ? "PASS" : "FAIL";
    console.log(`  [${mark}] ${result.id} (exit ${result.exitCode})`);
  }
  process.exit(ok ? 0 : 1);
}
