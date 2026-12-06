import type { UsageAccount, UsageWindow } from "@/ports/usage/UsagePort";
import { isWindowElapsed } from "./usagePresentation";

const windows = [
  { kind: "week", label: "1 week" },
  { kind: "five-hours", label: "5 hours" },
] as const;
const UNDATED_MAX_AGE_SECONDS = 300;
const CONNECTED_AGY_BUCKET = /^bucket_[1-9]\d*$/;

export interface UsageStripWindow {
  kind: typeof windows[number]["kind"];
  label: string;
  status: "current" | "last-known" | "awaiting" | "unreported";
  percent: number | null;
  lastKnownPercent: number | null;
  window: UsageWindow | undefined;
}

function isWeek(account: UsageAccount, window: UsageWindow): boolean {
  // Claude's model-scoped 7-day limits are not its account-wide allowance.
  // Use the provider's canonical key even if a stored weekly flag is absent.
  return account.provider === "claude" ? window.key === "seven_day" : window.weekly;
}

function isFiveHours(account: UsageAccount, window: UsageWindow): boolean {
  if (window.weekly) return false;
  if (window.key === "five_hour") return true;
  // These are duration witnesses emitted by the native Codex reader and the
  // connected Antigravity bucket reader. Arbitrary short buckets aren't 5h.
  if (account.provider === "codex" && (window.key === "primary" || window.key === "secondary")) {
    return window.label === "5-hour limit";
  }
  return account.provider === "agy" && (
    CONNECTED_AGY_BUCKET.test(window.key)
      ? window.label.endsWith(" 5-hour")
      : /(?:^|-)5h$/.test(window.key) && /(?:^| )5h$/i.test(window.label)
  );
}

function reportedPercent(window: UsageWindow): number | null {
  const value = window.percent_left;
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
}

function timingRank(window: UsageWindow, now: number, observedAt: number | null): number {
  if (isWindowElapsed(window, now)) return 2;
  if (window.resets_at === null && !currentUndated(observedAt, now)) return 1;
  return 0;
}

function choose(
  candidates: UsageWindow[], canonical: string, now: number, observedAt: number | null,
): UsageWindow | undefined {
  return candidates.sort((a, b) =>
    timingRank(a, now, observedAt) - timingRank(b, now, observedAt) ||
    Number(reportedPercent(a) === null) - Number(reportedPercent(b) === null) ||
    Number(b.key === canonical) - Number(a.key === canonical) ||
    (reportedPercent(a) ?? Infinity) - (reportedPercent(b) ?? Infinity) ||
    a.key.localeCompare(b.key) ||
    (a.resets_at ?? Infinity) - (b.resets_at ?? Infinity) ||
    a.label.localeCompare(b.label),
  )[0];
}

/** A quota bar cannot overlap two unrelated Antigravity model pools. */
function selectAntigravityWindows(
  weekly: UsageWindow[], short: UsageWindow[], now: number, observedAt: number | null,
): readonly (UsageWindow | undefined)[] {
  const pools = new Map<string | UsageWindow, [UsageWindow[], UsageWindow[]]>();
  for (const [index, candidates] of [[0, weekly], [1, short]] as const) {
    for (const window of candidates) {
      // The connected reader appends a standardized period to the sanitized
      // group name. The native reader normalizes its bucket labels similarly.
      const poolName = /^(.+) (?:weekly|week|7d|5-hour|5h)$/i.exec(window.label)?.[1].toLowerCase();
      const key = poolName ?? window;
      const pool: [UsageWindow[], UsageWindow[]] = pools.get(key) ?? [[], []];
      pool[index].push(window);
      pools.set(key, pool);
    }
  }
  const live = (selection: readonly (UsageWindow | undefined)[]) => selection.filter(
    window => window && timingRank(window, now, observedAt) === 0 && reportedPercent(window) !== null,
  ).length;
  const recorded = (selection: readonly (UsageWindow | undefined)[]) => selection.filter(
    window => window && reportedPercent(window) !== null,
  ).length;
  const tighter = (selection: readonly (UsageWindow | undefined)[]) => Math.min(...selection.map(
    window => window && timingRank(window, now, observedAt) < 2 ? reportedPercent(window) ?? Infinity : Infinity,
  ));
  return [...pools.values()].map(([weeks, shorts]) => [
    choose(weeks, "seven_day", now, observedAt), choose(shorts, "five_hour", now, observedAt),
  ]).sort((a, b) =>
    live(b) - live(a) ||
    recorded(b) - recorded(a) ||
    tighter(a) - tighter(b) ||
    (a[0]?.key ?? "").localeCompare(b[0]?.key ?? "") ||
    (a[1]?.key ?? "").localeCompare(b[1]?.key ?? "") ||
    (a[0]?.label ?? "").localeCompare(b[0]?.label ?? "") ||
    (a[1]?.label ?? "").localeCompare(b[1]?.label ?? ""),
  )[0] ?? [];
}

function currentUndated(observedAt: number | null, now: number): boolean {
  return observedAt !== null && Number.isFinite(observedAt) &&
    observedAt <= now && now - observedAt <= UNDATED_MAX_AGE_SECONDS;
}

/** Classify freshness independently of how the provider reports a value. */
export function usageStripWindowFreshness(
  window: UsageWindow, account: UsageAccount, now: number, readFailed: boolean,
): UsageStripWindow["status"] {
  if (isWindowElapsed(window, now)) return "awaiting";
  if (account.stale || readFailed || (window.resets_at === null && !currentUndated(account.observed_at, now))) {
    return account.observed_at !== null && Number.isFinite(account.observed_at) && account.observed_at <= now
      ? "last-known"
      : "unreported";
  }
  return "current";
}

/** The v23 quick view and rail share the two proved durations and one freshness rule. */
export function projectUsageStripWindows(
  account: UsageAccount, now: number, readFailed: boolean,
): readonly UsageStripWindow[] {
  const available = account.auth_state === "ok" && account.enabled ? account.windows : [];
  const weekly = available.filter((window) => isWeek(account, window));
  const short = available.filter((window) => isFiveHours(account, window));
  const selected = account.provider === "agy"
    ? selectAntigravityWindows(weekly, short, now, account.observed_at)
    : [choose(weekly, "seven_day", now, account.observed_at), choose(short, "five_hour", now, account.observed_at)];
  return windows.map(({ kind, label }, index) => {
    const candidate = selected[index];
    const reported = candidate ? reportedPercent(candidate) : null;
    const empty = { kind, label, window: candidate, percent: null, lastKnownPercent: null };
    if (!candidate) return { ...empty, status: "unreported" };
    const status = usageStripWindowFreshness(candidate, account, now, readFailed);
    if (status === "awaiting") return { ...empty, status };
    if (reported === null || status === "unreported") return { ...empty, status: "unreported" };
    return status === "last-known"
      ? { ...empty, status, lastKnownPercent: reported }
      : { ...empty, status, percent: reported };
  });
}
