export const DEFAULT_LENS_MEMORY_BUDGET_MB: number;

export interface RawProcessEntry {
  pid: number;
  ppid?: number;
  rssKb?: number;
  swapKb?: number;
  hwmKb?: number;
  pssKb?: number | null;
  comm?: string;
  args?: string;
}

export interface ProcMemoryKb {
  rssKb: number;
  swapKb: number;
  hwmKb: number;
  anonKb: number;
  pssKb?: number | null;
}

export interface ProcessClassification {
  role: string;
  excluded: boolean;
}

export interface RoleAggregate {
  count: number;
  rssMb: number;
  swapMb: number;
  totalMb: number;
  pssMb: number | null;
}

export interface ProcessMemoryRecord {
  pid: number;
  ppid: number;
  comm?: string;
  role: string;
  excluded: boolean;
  rssKb: number;
  swapKb: number;
  totalKb: number;
  hwmKb: number;
  pssKb: number | null;
  rssMb: number;
  swapMb: number;
  totalMb: number;
  pssMb: number | null;
  args: string;
}

export interface LensMemorySnapshot {
  rootPid: number;
  countedProcessCount: number;
  totalRssMb: number;
  totalSwapMb: number;
  totalRssPlusSwapMb: number;
  totalPssMb: number | null;
  totalPssPlusSwapMb: number | null;
  excludedWebviewCount: number;
  excludedWebviewMb: number;
  byRole: Record<string, RoleAggregate>;
  processes: ProcessMemoryRecord[];
  excludedWebviews: ProcessMemoryRecord[];
}

export interface MemoryBudgetReport extends LensMemorySnapshot {
  ok: boolean;
  budgetMb: number;
  metricUsed: "pss+swap" | "rss+swap";
  measuredMb: number;
  headroomMb: number;
  summaryTable: string;
}

export function classifyLensProcess(
  proc: RawProcessEntry,
  rootPid?: number | null,
): ProcessClassification;

export function parseProcStatusKb(text: string): Omit<ProcMemoryKb, "pssKb">;
export function parseSmapsRollupPssKb(text: string): number | null;
export function readLinuxProcMemoryKb(pid: number): ProcMemoryKb | null;
export function readSystemProcessList(): RawProcessEntry[];

export function collectLensMemorySnapshot(options?: {
  rootPid?: number;
  includeLensMcp?: boolean;
  mcpPids?: number[] | null;
  procs?: RawProcessEntry[] | null;
  readMemKb?: ((pid: number) => ProcMemoryKb | null) | null;
}): LensMemorySnapshot;

export function formatBreakdownTable(report: Omit<MemoryBudgetReport, "summaryTable">): string;
export function evaluateMemoryBudget(
  snapshot: LensMemorySnapshot,
  options?: { budgetMb?: number; metric?: "auto" | "pss" | "rss" },
): MemoryBudgetReport;
