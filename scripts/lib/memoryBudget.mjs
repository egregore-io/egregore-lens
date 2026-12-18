import { execFileSync } from "node:child_process";
import fs from "node:fs";

export const DEFAULT_LENS_MEMORY_BUDGET_MB = 750;

/**
 * Classify a process belonging to the Lens runtime tree (T-662).
 * Browser `<webview>` guest pages are explicitly excluded from the Lens budget.
 */
export function classifyLensProcess(proc, rootPid = null) {
  const args = String(proc?.args || "");
  const comm = String(proc?.comm || "");
  const pid = Number(proc?.pid);

  // Browser <webview> guest renderers carry --guest or --guest-instance-id=
  // (never exclude --webview-tag alone, which Electron passes to the host renderer).
  if (
    /(?:^|\s)--guest(?:\s|$)/.test(args) ||
    args.includes("--guest-instance-id=")
  ) {
    return { role: "webview_guest", excluded: true };
  }

  if (args.includes("onnx_embed_worker.py")) {
    return { role: "onnx_worker", excluded: false };
  }
  if (args.includes("lens.electron_bridge")) {
    return { role: "python_bridge", excluded: false };
  }
  if (
    args.includes("lens-mcp") ||
    args.includes("lens.mcp.server") ||
    comm === "lens-mcp"
  ) {
    return { role: "lens_mcp", excluded: false };
  }
  if (args.includes("--type=renderer")) {
    return { role: "electron_renderer", excluded: false };
  }
  if (args.includes("--type=gpu-process")) {
    return { role: "electron_gpu", excluded: false };
  }
  if (args.includes("--type=utility")) {
    return { role: "electron_utility", excluded: false };
  }
  if (args.includes("--type=zygote")) {
    return { role: "electron_zygote", excluded: false };
  }
  if (
    (rootPid !== null && pid === Number(rootPid)) ||
    args.includes("electron/main.cjs")
  ) {
    return { role: "electron_main", excluded: false };
  }
  return { role: "other_child", excluded: false };
}

export function parseProcStatusKb(text) {
  const out = { rssKb: 0, swapKb: 0, hwmKb: 0, anonKb: 0 };
  for (const line of String(text || "").split("\n")) {
    const match = /^(VmRSS|VmSwap|VmHWM|RssAnon):\s+(\d+)\s+kB/.exec(line);
    if (!match) continue;
    const val = Number(match[2]);
    if (!Number.isFinite(val)) continue;
    if (match[1] === "VmRSS") out.rssKb = val;
    else if (match[1] === "VmSwap") out.swapKb = val;
    else if (match[1] === "VmHWM") out.hwmKb = val;
    else if (match[1] === "RssAnon") out.anonKb = val;
  }
  return out;
}

export function parseSmapsRollupPssKb(text) {
  for (const line of String(text || "").split("\n")) {
    const match = /^Pss:\s+(\d+)\s+kB/.exec(line);
    if (match) {
      const val = Number(match[1]);
      if (Number.isFinite(val)) return val;
    }
  }
  return null;
}

export function readLinuxProcMemoryKb(pid) {
  try {
    const statusText = fs.readFileSync(`/proc/${pid}/status`, "utf8");
    const parsed = parseProcStatusKb(statusText);
    let pssKb = null;
    try {
      const rollup = fs.readFileSync(`/proc/${pid}/smaps_rollup`, "utf8");
      pssKb = parseSmapsRollupPssKb(rollup);
    } catch {
      pssKb = null;
    }
    return { ...parsed, pssKb };
  } catch {
    return null;
  }
}

export function readSystemProcessList() {
  const raw = execFileSync("ps", ["-eo", "pid=,ppid=,rss=,comm=,args="], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  const procs = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = /^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(trimmed);
    if (!match) continue;
    procs.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      rssKb: Number(match[3]),
      comm: match[4],
      args: match[5],
    });
  }
  return procs;
}

function kbToMb(kb) {
  return Math.round((kb / 1024) * 10) / 10;
}

/**
 * Collect RSS + Swap across a Lens Electron process tree (rootPid + descendants)
 * plus optional lens-mcp helpers. Excludes `<webview>` guest processes.
 */
export function collectLensMemorySnapshot({
  rootPid,
  includeLensMcp = true,
  mcpPids = null,
  procs = null,
  readMemKb = readLinuxProcMemoryKb,
} = {}) {
  const allProcs = procs ?? readSystemProcessList();
  const byPid = new Map();
  for (const p of allProcs) {
    byPid.set(Number(p.pid), p);
  }

  const root = Number(rootPid);
  const isDescendant = (pid) => {
    if (!Number.isFinite(root) || root <= 0) return false;
    const seen = new Set();
    let cur = pid;
    while (cur > 0 && !seen.has(cur)) {
      if (cur === root) return true;
      seen.add(cur);
      const next = byPid.get(cur);
      cur = next ? Number(next.ppid) : 0;
    }
    return false;
  };

  const explicitMcpSet = Array.isArray(mcpPids)
    ? new Set(mcpPids.map((p) => Number(p)))
    : null;

  const matched = [];
  for (const p of allProcs) {
    const inTree = isDescendant(p.pid);
    const isExplicitMcp = explicitMcpSet !== null && explicitMcpSet.has(p.pid);
    const isAmbientMcp =
      includeLensMcp &&
      explicitMcpSet === null &&
      (String(p.args || "").includes("lens-mcp") ||
        String(p.args || "").includes("lens.mcp.server")) &&
      !String(p.args || "").includes("check-memory-budget");
    if (!inTree && !isExplicitMcp && !isAmbientMcp) continue;

    const { role, excluded } = classifyLensProcess(p, root);
    const detailed = readMemKb ? readMemKb(p.pid) : null;
    const rssKb = detailed ? detailed.rssKb : Number(p.rssKb || 0);
    const swapKb = detailed ? detailed.swapKb : Number(p.swapKb || 0);
    const hwmKb = detailed ? detailed.hwmKb : Number(p.hwmKb || rssKb);
    const pssKb = detailed && detailed.pssKb !== null ? detailed.pssKb : (p.pssKb ?? null);

    matched.push({
      pid: p.pid,
      ppid: p.ppid,
      comm: p.comm,
      role,
      excluded,
      rssKb,
      swapKb,
      totalKb: rssKb + swapKb,
      hwmKb,
      pssKb,
      rssMb: kbToMb(rssKb),
      swapMb: kbToMb(swapKb),
      totalMb: kbToMb(rssKb + swapKb),
      pssMb: pssKb !== null ? kbToMb(pssKb) : null,
      args: String(p.args || "").slice(0, 160),
    });
  }

  const counted = matched.filter((m) => !m.excluded);
  const excludedWebviews = matched.filter((m) => m.excluded);

  const byRoleKb = new Map();
  let totalRssKb = 0;
  let totalSwapKb = 0;
  let totalPssKb = 0;
  let hasAllPss = counted.length > 0;

  for (const m of counted) {
    totalRssKb += m.rssKb;
    totalSwapKb += m.swapKb;
    if (m.pssKb !== null) {
      totalPssKb += m.pssKb;
    } else {
      hasAllPss = false;
    }
    const prev = byRoleKb.get(m.role) || {
      count: 0,
      rssKb: 0,
      swapKb: 0,
      totalKb: 0,
      pssKb: 0,
      hasPss: true,
    };
    prev.count += 1;
    prev.rssKb += m.rssKb;
    prev.swapKb += m.swapKb;
    prev.totalKb += m.totalKb;
    if (m.pssKb !== null) prev.pssKb += m.pssKb;
    else prev.hasPss = false;
    byRoleKb.set(m.role, prev);
  }

  const byRole = {};
  for (const [role, agg] of byRoleKb.entries()) {
    byRole[role] = {
      count: agg.count,
      rssMb: kbToMb(agg.rssKb),
      swapMb: kbToMb(agg.swapKb),
      totalMb: kbToMb(agg.totalKb),
      pssMb: agg.hasPss ? kbToMb(agg.pssKb) : null,
    };
  }

  const excludedKb = excludedWebviews.reduce((sum, m) => sum + m.totalKb, 0);

  const totalPssMb = hasAllPss ? kbToMb(totalPssKb) : null;
  const totalPssPlusSwapMb = hasAllPss ? kbToMb(totalPssKb + totalSwapKb) : null;

  return {
    rootPid: root,
    countedProcessCount: counted.length,
    totalRssMb: kbToMb(totalRssKb),
    totalSwapMb: kbToMb(totalSwapKb),
    totalRssPlusSwapMb: kbToMb(totalRssKb + totalSwapKb),
    totalPssMb,
    totalPssPlusSwapMb,
    excludedWebviewCount: excludedWebviews.length,
    excludedWebviewMb: kbToMb(excludedKb),
    byRole,
    processes: counted.sort((a, b) => b.totalKb - a.totalKb),
    excludedWebviews: excludedWebviews.sort((a, b) => b.totalKb - a.totalKb),
  };
}

export function formatBreakdownTable(report) {
  const metricLabel = report.metricUsed === "pss+swap" ? "PSS+Swap" : "RSS+Swap";
  const lines = [
    `Lens Memory Budget: ${report.ok ? "PASS" : "FAIL"} (${report.measuredMb.toFixed(1)} MB ${metricLabel} vs ${report.budgetMb.toFixed(1)} MB budget; raw RSS+Swap=${report.totalRssPlusSwapMb.toFixed(1)} MB, RSS=${report.totalRssMb.toFixed(1)} MB, Swap=${report.totalSwapMb.toFixed(1)} MB${report.totalPssPlusSwapMb !== null ? `, PSS+Swap=${report.totalPssPlusSwapMb.toFixed(1)} MB` : ""})`,
    `Excluded <webview> guests: ${report.excludedWebviewCount} (${report.excludedWebviewMb.toFixed(1)} MB)`,
    "",
    "Role                 Count   RSS MB   Swap MB  RSS+Swap   PSS MB",
    "----------------------------------------------------------------",
  ];
  const entries = Object.entries(report.byRole).sort(
    (a, b) => b[1].totalMb - a[1].totalMb,
  );
  for (const [role, agg] of entries) {
    const pssStr = agg.pssMb !== null ? agg.pssMb.toFixed(1).padStart(8) : "     n/a";
    lines.push(
      `${role.padEnd(20)} ${String(agg.count).padStart(5)} ${agg.rssMb.toFixed(1).padStart(8)} ${agg.swapMb.toFixed(1).padStart(9)} ${agg.totalMb.toFixed(1).padStart(9)} ${pssStr}`,
    );
  }
  return lines.join("\n");
}

export function evaluateMemoryBudget(
  snapshot,
  { budgetMb = DEFAULT_LENS_MEMORY_BUDGET_MB, metric = "auto" } = {},
) {
  const numericBudget = Number(budgetMb);
  if (!Number.isFinite(numericBudget) || numericBudget <= 0) {
    throw new Error(`Invalid memory budget: ${budgetMb}`);
  }
  if (metric !== "auto" && metric !== "pss" && metric !== "rss") {
    throw new Error(`Invalid memory metric: ${metric} (expected 'auto', 'pss', or 'rss')`);
  }
  const hasPss =
    typeof snapshot.totalPssPlusSwapMb === "number" &&
    Number.isFinite(snapshot.totalPssPlusSwapMb);
  if (metric === "pss" && !hasPss) {
    throw new Error("PSS memory metric requested but PSS data is unavailable for one or more processes");
  }
  const usePss = metric === "pss" || (metric === "auto" && hasPss);
  const metricUsed = usePss ? "pss+swap" : "rss+swap";
  const measuredMb = usePss
    ? snapshot.totalPssPlusSwapMb
    : Number(snapshot.totalRssPlusSwapMb);
  const ok =
    snapshot.countedProcessCount > 0 &&
    Number.isFinite(measuredMb) &&
    measuredMb <= numericBudget;
  const report = {
    ok,
    budgetMb: numericBudget,
    metricUsed,
    measuredMb,
    headroomMb: Math.round((numericBudget - measuredMb) * 10) / 10,
    ...snapshot,
  };
  return {
    ...report,
    summaryTable: formatBreakdownTable(report),
  };
}
