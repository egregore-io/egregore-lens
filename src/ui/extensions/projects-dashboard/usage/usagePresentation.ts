import { useEffect, useState } from "react";
import type { UsageAccount, UsageProvider, UsageWindow, useUsage } from "@/ports/usage/UsagePort";
import type { ViewRef } from "@/ui/extensions/host";

export type UsageData = ReturnType<typeof useUsage>;
export type ProxySection = "accounts" | "usage";
export const profiles: Record<UsageProvider, { name: string; mark: string; source: string }> = {
  claude: { name: "Claude", mark: "C", source: "Claude subscription" },
  codex: { name: "Codex", mark: "cx", source: "Codex subscription" },
  agy: { name: "agy", mark: "ag", source: "Antigravity subscription" },
  "opencode-go": { name: "OpenCode Go", mark: "O", source: "OpenCode Go usage" },
  glm: { name: "GLM", mark: "G", source: "Z.ai Coding Plan usage" },
};
export const authLabels = {
  ok: "Signed in", expired: "Login expired", no_access: "No access on this plan", not_seen: "Not seen yet",
};
/** A failed refresh can only describe a last-known reading when one was recorded. */
export function readingStatus(account: UsageAccount, readFailed = false) {
  if (!account.stale && !readFailed) return authLabels[account.auth_state];
  const recorded = account.observed_at !== null && (account.windows.length > 0 || account.reset_credits !== null);
  return recorded ? "Last known" : "Usage unavailable";
}
export function proxyView(section: ProxySection): ViewRef {
  return {
    kind: "extension-surface", extensionId: "lens.projects", extensionSurfaceId: "cli-proxy", params: { section },
  };
}
export function useUsageClock() {
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const tick = window.setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1000);
    return () => window.clearInterval(tick);
  }, []);
  return now;
}
export function duration(seconds: number) {
  const n = Math.max(0, Math.floor(seconds));
  if (n >= 86400) return `${Math.floor(n / 86400)}d ${Math.floor((n % 86400) / 3600)}h`;
  if (n >= 3600) return `${Math.floor(n / 3600)}h ${Math.floor((n % 3600) / 60)}m`;
  if (n >= 60) return `${Math.floor(n / 60)}m ${n % 60}s`;
  return n + "s";
}
export function resetTime(w: UsageWindow, now: number) {
  if (w.resets_at === null) return "Reset time unavailable";
  if (w.resets_at <= now) return "Awaiting an update";
  return duration(w.resets_at - now);
}
export function amount(w: UsageWindow) {
  if (w.percent_left !== null) return Math.round(w.percent_left) + "%";
  if (w.remaining_amount !== null) return w.remaining_amount.toLocaleString() + " left";
  return "Unavailable";
}
export function tone(value: number | null, usage: UsageData) {
  if (value === null) return "neutral";
  if (value < usage.alert) return "alert";
  if (value < usage.warn) return "warn";
  return "neutral";
}
export function sortedWindows(a: UsageAccount) {
  return a.auth_state === "ok" ? [...a.windows].sort((x, y) => (x.percent_left ?? Infinity) - (y.percent_left ?? Infinity)) : [];
}
export function weeklyWarning(a: UsageAccount, usage: UsageData, now: number) {
  if (!a.enabled || a.stale || usage.readFailed || a.auth_state !== "ok" || a.observed_at === null) return null;
  const weekly = sortedWindows(a).find(w => w.weekly && w.percent_left !== null && (w.resets_at === null || w.resets_at > now));
  if (!weekly || weekly.percent_left === null || weekly.percent_left >= usage.warn) return null;
  return weekly.resets_at === null && now - a.observed_at > 300 ? null : weekly;
}

export function localLabel(a: UsageAccount, usage: UsageData) {
  return usage.accounts.some(other => other.provider === a.provider && other.slot !== a.slot)
    ? "Account " + a.slot : "Account";
}
export function profileName(a: UsageAccount, usage: UsageData) {
  const label = localLabel(a, usage);
  return profiles[a.provider].name + (label === "Account" ? "" : " · " + label);
}
export function stripAccountLabel(a: UsageAccount, usage: UsageData, grouped: boolean) {
  const full = profileName(a, usage);
  if (!grouped) return full;
  const local = localLabel(a, usage);
  const prefix = profiles[a.provider].name + " · ";
  return local.startsWith(prefix) ? local.slice(prefix.length) : local;
}
export interface UsageVendorGroup {
  provider: UsageProvider;
  accounts: UsageAccount[];
}
export function groupStripAccounts(rawAccounts: readonly UsageAccount[]): UsageVendorGroup[] {
  const sorted = rawAccounts
    .filter(a => a.enabled)
    .sort((a, b) =>
      ((sortedWindows(a)[0]?.percent_left ?? Infinity) - (sortedWindows(b)[0]?.percent_left ?? Infinity)) ||
      (a.slot - b.slot));
  const byProvider = new Map<UsageProvider, UsageAccount[]>();
  const groups: UsageVendorGroup[] = [];
  for (const account of sorted) {
    let list = byProvider.get(account.provider);
    if (!list) {
      list = [];
      byProvider.set(account.provider, list);
      groups.push({ provider: account.provider, accounts: list });
    }
    list.push(account);
  }
  return groups;
}

export function compactLabel(w: UsageWindow) {
  const label = w.label.toLowerCase();
  if (label.startsWith("5-hour") || w.key === "five_hour") return "5h";
  if (w.key.startsWith("seven_day_")) return "7d " + w.label.replace(/^7-day /i, "").replace(/ 5$/, "");
  if (w.key === "seven_day" || label === "7-day limit") return "7d";
  if (/^week(ly)?( limit)?$/.test(label)) return "Wk";
  if (label === "gemini weekly") return "Gem Wk";
  if (label === "gemini daily") return "Gem Day";
  if (label === "monthly tool calls") return "Tools";
  if (label === "monthly") return "Mo";
  const bucket = label.match(/\b(pro|flash|opus|sonnet|haiku)\b/);
  if (bucket) return bucket[1][0].toUpperCase() + bucket[1].slice(1);
  return w.label;
}
