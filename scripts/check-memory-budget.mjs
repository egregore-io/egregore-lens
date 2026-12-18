#!/usr/bin/env node
/**
 * Measured Lens memory budget qualification gate (T-662).
 *
 * Scope: Electron main + renderer + GPU + utilities + zygotes, the Lens Python
 * bridge, and lens-mcp helpers together (RSS + Swap). Browser `<webview>` guest
 * pages are explicitly excluded.
 *
 * Usage:
 *   node scripts/check-memory-budget.mjs --pid <electronMainPid> [--budget-mb 750] [--no-mcp] [--json] [--json-out path]
 */
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import {
  DEFAULT_LENS_MEMORY_BUDGET_MB,
  collectLensMemorySnapshot,
  evaluateMemoryBudget,
} from "./lib/memoryBudget.mjs";

function parseArgs(argv) {
  const opts = {
    pid: null,
    budgetMb: DEFAULT_LENS_MEMORY_BUDGET_MB,
    metric: "auto",
    includeLensMcp: true,
    mcpPids: null,
    asJson: false,
    jsonOut: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--pid" && argv[i + 1]) {
      opts.pid = Number(argv[++i]);
    } else if (arg === "--budget-mb" && argv[i + 1]) {
      opts.budgetMb = Number(argv[++i]);
    } else if (arg === "--metric" && argv[i + 1]) {
      opts.metric = argv[++i];
    } else if (arg === "--no-mcp") {
      opts.includeLensMcp = false;
    } else if (arg === "--mcp-pids" && argv[i + 1]) {
      opts.mcpPids = argv[++i]
        .split(",")
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isFinite(n) && n > 0);
    } else if (arg === "--json") {
      opts.asJson = true;
    } else if (arg === "--json-out" && argv[i + 1]) {
      opts.jsonOut = argv[++i];
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: node scripts/check-memory-budget.mjs --pid <electronMainPid> [--budget-mb 750] [--no-mcp] [--mcp-pids 1,2] [--json] [--json-out file]",
      );
      process.exit(0);
    }
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
if (!Number.isFinite(opts.pid) || opts.pid <= 0) {
  console.error("check-memory-budget: --pid <electronMainPid> is required");
  process.exit(2);
}

const snapshot = collectLensMemorySnapshot({
  rootPid: opts.pid,
  includeLensMcp: opts.includeLensMcp,
  mcpPids: opts.mcpPids,
});
const report = evaluateMemoryBudget(snapshot, {
  budgetMb: opts.budgetMb,
  metric: opts.metric,
});

if (opts.jsonOut) {
  const outPath = path.resolve(opts.jsonOut);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2) + "\n", "utf8");
}

if (opts.asJson) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(report.summaryTable);
}

process.exit(report.ok ? 0 : 1);
