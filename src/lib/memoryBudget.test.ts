import { describe, expect, it } from "vitest";
import {
  DEFAULT_LENS_MEMORY_BUDGET_MB,
  classifyLensProcess,
  collectLensMemorySnapshot,
  evaluateMemoryBudget,
  parseProcStatusKb,
  parseSmapsRollupPssKb,
} from "../../scripts/lib/memoryBudget.mjs";

describe("Lens memory budget collector & gate", () => {
  it("excludes <webview> guest renderers while summing RSS + Swap across all Lens processes", () => {
    const procs = [
      { pid: 100, ppid: 1, rssKb: 100_000, comm: "electron", args: "electron electron/main.cjs" },
      { pid: 101, ppid: 100, rssKb: 250_000, comm: "electron", args: "/proc/self/exe --type=renderer --app=lens" },
      { pid: 102, ppid: 100, rssKb: 90_000, comm: "electron", args: "/proc/self/exe --type=gpu-process" },
      { pid: 103, ppid: 100, rssKb: 40_000, comm: "electron", args: "/proc/self/exe --type=utility --utility-sub-type=network" },
      { pid: 104, ppid: 100, rssKb: 130_000, comm: "python", args: "python -m lens.electron_bridge" },
      { pid: 105, ppid: 100, rssKb: 600_000, comm: "electron", args: "/proc/self/exe --type=renderer --webview-tag --guest-instance-id=1" },
      { pid: 200, ppid: 1, rssKb: 30_000, comm: "lens-mcp", args: "python /venv/bin/lens-mcp" },
      { pid: 999, ppid: 1, rssKb: 500_000, comm: "chrome", args: "/usr/bin/google-chrome --type=renderer" },
    ];
    const memMap = new Map([
      [100, { rssKb: 100 * 1024, swapKb: 0, hwmKb: 110 * 1024, anonKb: 60 * 1024, pssKb: 80 * 1024 }],
      [101, { rssKb: 250 * 1024, swapKb: 10 * 1024, hwmKb: 280 * 1024, anonKb: 200 * 1024, pssKb: 220 * 1024 }],
      [102, { rssKb: 90 * 1024, swapKb: 0, hwmKb: 95 * 1024, anonKb: 50 * 1024, pssKb: 70 * 1024 }],
      [103, { rssKb: 40 * 1024, swapKb: 0, hwmKb: 45 * 1024, anonKb: 25 * 1024, pssKb: 35 * 1024 }],
      [104, { rssKb: 130 * 1024, swapKb: 5 * 1024, hwmKb: 140 * 1024, anonKb: 110 * 1024, pssKb: 125 * 1024 }],
      [105, { rssKb: 600 * 1024, swapKb: 50 * 1024, hwmKb: 650 * 1024, anonKb: 550 * 1024, pssKb: 580 * 1024 }],
      [200, { rssKb: 30 * 1024, swapKb: 20 * 1024, hwmKb: 50 * 1024, anonKb: 25 * 1024, pssKb: 28 * 1024 }],
    ]);

    const snapshot = collectLensMemorySnapshot({
      rootPid: 100,
      procs,
      readMemKb: (pid: number) => memMap.get(pid) ?? null,
    });

    // Raw RSS+Swap = 675 MB; deduplicated PSS+Swap = 558 + 35 = 593 MB (webview 650 MB & unrelated chrome 500 MB excluded)
    expect(snapshot.countedProcessCount).toBe(6);
    expect(snapshot.excludedWebviewCount).toBe(1);
    expect(snapshot.excludedWebviewMb).toBe(650);
    expect(snapshot.totalRssMb).toBe(640);
    expect(snapshot.totalSwapMb).toBe(35);
    expect(snapshot.totalRssPlusSwapMb).toBe(675);
    expect(snapshot.totalPssMb).toBe(558);
    expect(snapshot.totalPssPlusSwapMb).toBe(593);
    expect(snapshot.byRole.electron_renderer.totalMb).toBe(260);
    expect(snapshot.byRole.python_bridge.totalMb).toBe(135);
    expect(snapshot.byRole.lens_mcp.totalMb).toBe(50);

    const passReport = evaluateMemoryBudget(snapshot, { budgetMb: DEFAULT_LENS_MEMORY_BUDGET_MB });
    expect(passReport.ok).toBe(true);
    expect(passReport.metricUsed).toBe("pss+swap");
    expect(passReport.measuredMb).toBe(593);
    expect(passReport.headroomMb).toBe(157);
    expect(passReport.summaryTable).toContain("PASS");
    expect(passReport.summaryTable).toContain("python_bridge");

    const failPssReport = evaluateMemoryBudget(snapshot, { budgetMb: 550 });
    expect(failPssReport.ok).toBe(false);
    expect(failPssReport.headroomMb).toBe(-43);
    expect(failPssReport.summaryTable).toContain("FAIL");

    const failRssReport = evaluateMemoryBudget(snapshot, { budgetMb: 600, metric: "rss" });
    expect(failRssReport.ok).toBe(false);
    expect(failRssReport.metricUsed).toBe("rss+swap");
    expect(failRssReport.headroomMb).toBe(-75);
  });

  it("parses /proc status and smaps_rollup accurately and classifies guest vs host flags", () => {
    const parsed = parseProcStatusKb("VmHWM:\t 210000 kB\nVmRSS:\t 150000 kB\nRssAnon:\t 120000 kB\nVmSwap:\t 12000 kB\n");
    expect(parsed).toEqual({ rssKb: 150000, swapKb: 12000, hwmKb: 210000, anonKb: 120000 });
    expect(parseSmapsRollupPssKb("Rss: 150000 kB\nPss: 132000 kB\n")).toBe(132000);
    expect(classifyLensProcess({ pid: 5, args: "electron --type=renderer --guest" }, 1)).toEqual({
      role: "webview_guest",
      excluded: true,
    });
    expect(classifyLensProcess({ pid: 6, args: "electron --type=renderer --guest-instance-id=2" }, 1)).toEqual({
      role: "webview_guest",
      excluded: true,
    });
    // Host Lens renderer with --webview-tag enabled must NOT be excluded from budget.
    expect(classifyLensProcess({ pid: 7, args: "electron --type=renderer --webview-tag" }, 1)).toEqual({
      role: "electron_renderer",
      excluded: false,
    });
  });

  it("fails closed when metric='pss' is requested without PSS data or when metric is invalid", () => {
    const noPssSnapshot = collectLensMemorySnapshot({
      rootPid: 100,
      procs: [
        { pid: 100, ppid: 1, rssKb: 900 * 1024, comm: "electron", args: "electron electron/main.cjs" },
      ],
      readMemKb: () => ({ rssKb: 900 * 1024, swapKb: 0, hwmKb: 900 * 1024, anonKb: 800 * 1024, pssKb: null }),
    });
    expect(noPssSnapshot.totalPssPlusSwapMb).toBeNull();
    // Auto falls back cleanly to RSS+Swap and fails the 750 MB budget.
    const autoReport = evaluateMemoryBudget(noPssSnapshot, { budgetMb: 750, metric: "auto" });
    expect(autoReport.ok).toBe(false);
    expect(autoReport.metricUsed).toBe("rss+swap");
    expect(autoReport.measuredMb).toBe(900);
    // Explicit metric='pss' must fail closed instead of coercing null to 0 MB.
    expect(() => evaluateMemoryBudget(noPssSnapshot, { budgetMb: 750, metric: "pss" })).toThrow(
      /PSS data is unavailable/i,
    );
    // Unknown metric throws explicitly.
    expect(() =>
      evaluateMemoryBudget(noPssSnapshot, { budgetMb: 750, metric: "bogus" as "auto" }),
    ).toThrow(/Invalid memory metric/i);
  });
});
