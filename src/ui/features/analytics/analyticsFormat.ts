/**
 * Formatting for the analytics surfaces (T-1632). Every figure on these
 * surfaces is a count, a duration or an estimated cost from the `analytics.*`
 * contract; nothing here invents a value. An unpriced cost (costUsd null) is
 * always the em dash, never $0.00.
 */
import type {
  ActiveTimeSource,
  AnalyticsSourcesInfo,
  BudgetEvaluation,
  UsageTotals,
} from "@/runtime";

export const DASH = "—";

/** 50M, 3.11M, 18K, 912. */
export function formatTokens(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return DASH;
  const abs = Math.abs(n);
  if (abs >= 1e9) return trim((n / 1e9).toFixed(1)) + "B";
  if (abs >= 1e6) return trim((n / 1e6).toFixed(abs >= 1e7 ? 1 : 2)) + "M";
  if (abs >= 1e3) return trim((n / 1e3).toFixed(abs >= 1e4 ? 0 : 1)) + "K";
  return String(Math.round(n));
}

function trim(value: string): string {
  return value.includes(".") ? value.replace(/\.?0+$/, "") : value;
}

/** $412.80, $1,204; null (unpriced) is the em dash. */
export function formatUsd(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return DASH;
  if (Math.abs(v) >= 1000) {
    return "$" + v.toLocaleString("en-US", { maximumFractionDigits: 0 });
  }
  return "$" + v.toFixed(2);
}

/** Whole dollars for compact figures ($268). */
export function formatUsdShort(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return DASH;
  return "$" + Math.round(v).toLocaleString("en-US");
}

/** 43h 20m, 7m, 0m. */
export function formatDuration(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return DASH;
  const minutes = Math.round(ms / 60000);
  if (minutes >= 60) {
    return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
  }
  return `${minutes}m`;
}

/** Hours only, for the compact project figure (31h). */
export function formatHours(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return DASH;
  const hours = ms / 3_600_000;
  return hours >= 10 ? `${Math.round(hours)}h` : hours >= 1 ? `${trim(hours.toFixed(1))}h` : formatDuration(ms);
}

export function formatCount(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

export function formatPercent(value: number, digits = 0): string {
  if (!Number.isFinite(value)) return DASH;
  return `${value.toFixed(digits)}%`;
}

/** "3.11M in · 1.4M out · 45.5M cache" */
export function tokenSplit(t: Pick<UsageTotals, "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheCreationTokens">): string {
  return `${formatTokens(t.inputTokens)} in · ${formatTokens(t.outputTokens)} out · ${formatTokens(t.cacheReadTokens + t.cacheCreationTokens)} cache`;
}

/** "1.9% errors · avg. 4.1s" (latency omitted when the proxy has none). */
export function requestSummary(t: UsageTotals): string {
  const errors = t.requests > 0 ? (100 * t.errorRequests) / t.requests : 0;
  const parts = [`${errors.toFixed(1)}% errors`];
  if (t.avgLatencyMs != null) parts.push(`avg. ${(t.avgLatencyMs / 1000).toFixed(1)}s`);
  return parts.join(" · ");
}

/** What the active-time figure is measured from. */
export function activeTimeNote(source: ActiveTimeSource): string {
  switch (source) {
    case "pact_and_proxy":
      return "Across active turns";
    case "proxy_latency":
      return "From request latency";
    default:
      return "No turn timing recorded";
  }
}

export function activeTimeValue(t: Pick<UsageTotals, "activeTimeMs" | "activeTimeSource">): string {
  return t.activeTimeSource === "none" && !t.activeTimeMs ? DASH : formatDuration(t.activeTimeMs);
}

/** A source flag for the sources line. `available` false is a missing source, not an empty one. */
export type SourceFlag = { key: "proxy" | "pact" | "board"; label: string; available: boolean };

export function sourceFlags(sources: AnalyticsSourcesInfo): SourceFlag[] {
  return [
    { key: "proxy", label: "Proxy", available: sources.nexusLogsDbAvailable },
    { key: "pact", label: "PACT", available: sources.pactIndexAvailable },
    { key: "board", label: "Action Board", available: sources.boardDbAvailable },
  ];
}

export type StatusTone = "good" | "warn" | "bad" | "none";

export function budgetTone(status: BudgetEvaluation["status"]): StatusTone {
  return status === "exceeded" ? "bad" : status === "warning" ? "warn" : "good";
}

export function budgetStatusLabel(b: Pick<BudgetEvaluation, "status" | "utilizationPct">): string {
  return b.status === "exceeded" ? "Over" : `${Math.round(b.utilizationPct)}%`;
}

const SCOPE_LABEL: Record<BudgetEvaluation["scopeKind"], string> = {
  global: "All usage",
  project: "Project",
  agent: "Agent",
  role: "Role",
  team: "Team",
};

export function scopeLabel(kind: BudgetEvaluation["scopeKind"]): string {
  return SCOPE_LABEL[kind] ?? kind;
}

export function periodLabel(period: BudgetEvaluation["period"]): string {
  return period === "daily" ? "daily" : "weekly";
}

/** Short weekday for a day bucket (Th, Fr, …) in the reader's locale calendar. */
export function bucketDayLabel(bucketStartMs: number): string {
  return new Date(bucketStartMs).toLocaleDateString("en-GB", { weekday: "short" }).slice(0, 2);
}

/** Day of month for a 30-day axis. */
export function bucketDateLabel(bucketStartMs: number): string {
  return String(new Date(bucketStartMs).getDate());
}

/** Start of a week bucket on a 90-day axis ("18 Sep"). */
export function bucketWeekLabel(bucketStartMs: number): string {
  return new Date(bucketStartMs).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
}

/** A week bucket's days ("18 Sep – 24 Sep"); the current week ends today. */
export function bucketWeekRange(bucketStartMs: number, nowMs = Date.now()): string {
  const end = Math.min(bucketStartMs + 6 * 86_400_000, nowMs);
  return `${bucketWeekLabel(bucketStartMs)} – ${bucketWeekLabel(end)}`;
}

export function bucketLongLabel(bucketStartMs: number, hourly: boolean): string {
  const d = new Date(bucketStartMs);
  if (hourly) {
    const h = d.getHours();
    return `${String(h).padStart(2, "0")}:00–${String((h + 1) % 24).padStart(2, "0")}:00`;
  }
  return d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });
}

/** Model share of an agent's tokens, largest first. */
export function shares<T>(rows: T[], value: (row: T) => number): Array<{ row: T; share: number }> {
  const total = rows.reduce((sum, row) => sum + Math.max(0, value(row)), 0);
  return rows
    .map((row) => ({ row, share: total > 0 ? Math.max(0, value(row)) / total : 0 }))
    .sort((a, b) => b.share - a.share);
}

/** Last 4 characters of an opaque id, for compact labels ("Episode · 4c1e"). */
export function shortId(id: string): string {
  const clean = id.replace(/[^a-z0-9]/gi, "");
  return clean.slice(-4) || id;
}
