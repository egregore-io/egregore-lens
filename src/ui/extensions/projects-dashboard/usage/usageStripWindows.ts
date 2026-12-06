import type { UsageAccount, UsageWindow } from "@/ports/usage/UsagePort";
import { isWindowElapsed } from "./usagePresentation";

const windows = [
  { kind: "week", label: "1 week", canonical: "seven_day" },
  { kind: "five-hours", label: "5 hours", canonical: "five_hour" },
] as const;
const UNDATED_MAX_AGE_SECONDS = 300;

export interface UsageStripWindow {
  kind: typeof windows[number]["kind"];
  label: string;
  status: "current" | "last-known" | "awaiting" | "unreported";
  percent: number | null;
  lastKnownPercent: number | null;
  window: UsageWindow | undefined;
}

function isFiveHours(account: UsageAccount, window: UsageWindow): boolean {
  if (window.weekly) return false;
  if (window.key === "five_hour") return true;
  // These are duration witnesses emitted by the native Codex reader and the
  // connected Antigravity bucket reader. Arbitrary short buckets aren't 5h.
  if (account.provider === "codex" && (window.key === "primary" || window.key === "secondary")) {
    return window.label === "5-hour limit";
  }
  return account.provider === "agy" && /^bucket_[1-9]\d*$/.test(window.key) &&
    window.label.endsWith(" 5-hour");
}

function reportedPercent(window: UsageWindow): number | null {
  const value = window.percent_left;
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
}

function choose(
  candidates: UsageWindow[], canonical: string, now: number, observedAt: number | null,
): UsageWindow | undefined {
  const rank = (window: UsageWindow) => {
    if (isWindowElapsed(window, now)) return 2;
    if (window.resets_at === null && !currentUndated(observedAt, now)) return 1;
    return 0;
  };
  return candidates.sort((a, b) =>
    rank(a) - rank(b) ||
    Number(reportedPercent(a) === null) - Number(reportedPercent(b) === null) ||
    Number(b.key === canonical) - Number(a.key === canonical) ||
    (reportedPercent(a) ?? Infinity) - (reportedPercent(b) ?? Infinity) ||
    a.key.localeCompare(b.key) ||
    (a.resets_at ?? Infinity) - (b.resets_at ?? Infinity) ||
    a.label.localeCompare(b.label),
  )[0];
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
  return windows.map(({ kind, label, canonical }) => {
    const candidate = account.auth_state === "ok" && account.enabled
      ? choose(account.windows.filter((window) =>
        kind === "week" ? window.weekly : isFiveHours(account, window)), canonical, now, account.observed_at)
      : undefined;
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
