import { useEffect, useState } from "react";
import type { UsageAccount, UsageProvider, UsageWindow, useUsage } from "@/ports/usage/UsagePort";
import type { ViewRef } from "@/ui/extensions/host";

export type UsageData = ReturnType<typeof useUsage>;
export type ProxySection = "accounts" | "usage" | "routing";
export const CLI_MANAGER_EXTENSION_ID = "lens.nexus";
export const CLI_MANAGER_SURFACE_ID = "nexus";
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
    kind: "extension-surface",
    extensionId: CLI_MANAGER_EXTENSION_ID,
    extensionSurfaceId: CLI_MANAGER_SURFACE_ID,
    params: { view: "manager", section },
  };
}
export const cliManagerView = proxyView;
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
export function isWindowElapsed(w: UsageWindow, now: number) {
  return w.resets_at !== null && w.resets_at <= now;
}
export function currentPercent(w: UsageWindow, now: number): number | null {
  return isWindowElapsed(w, now) ? null : w.percent_left;
}
export function resetTime(w: UsageWindow, now: number) {
  if (w.resets_at === null) return "Reset time unavailable";
  if (isWindowElapsed(w, now)) return "Awaiting an update";
  return duration(w.resets_at - now);
}
export function amount(w: UsageWindow) {
  if (w.percent_left !== null) return Math.round(w.percent_left) + "%";
  if (w.remaining_amount !== null) return w.remaining_amount.toLocaleString() + " left";
  return "Unavailable";
}
export function windowAmount(w: UsageWindow, now: number, compact = false) {
  if (isWindowElapsed(w, now)) return compact ? "Awaiting" : "Awaiting update";
  return amount(w);
}
/** The track and its compact chip must name the exact same selected windows. */
export function allowanceBarWindows(windows: UsageWindow[]) {
  // Prefer the vendor's governing weekly + short window. Additional scoped
  // model allowances remain visible in the legend rather than being discarded.
  // Consumer order is not evidence: Details receives producer order, whereas
  // other surfaces may sort by remaining quota. Prefer canonical windows,
  // otherwise the most restrictive reported percentage of each kind, with a
  // stable key tie-break. Count-only windows have no comparable percentage.
  const ordered = [...windows].sort((a, b) =>
    ((a.percent_left ?? Infinity) - (b.percent_left ?? Infinity)) || a.key.localeCompare(b.key));
  const weekly = ordered.find(w => w.weekly && w.key === "seven_day") ?? ordered.find(w => w.weekly);
  const short = ordered.find(w => w.key === "five_hour") ?? ordered.find(w => !w.weekly);
  const selected = [weekly, short].filter((w): w is UsageWindow => !!w);
  for (const window of ordered) if (selected.length < 2 && !selected.includes(window)) selected.push(window);
  return { selected, shown: [...selected, ...ordered.filter(w => !selected.includes(w))] };
}
/** Pick the tighter active governing window from the track's selected windows. */
export function primaryStripWindow(selected: readonly UsageWindow[], now: number): UsageWindow | undefined {
  const active = selected.filter(w => !isWindowElapsed(w, now));
  const candidates = active.length ? active : selected;
  let best: UsageWindow | undefined;
  let bestPercent = Infinity;
  for (const w of candidates) {
    const pct = currentPercent(w, now) ?? Infinity;
    if (!best || pct < bestPercent) {
      best = w;
      bestPercent = pct;
    }
  }
  return best;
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

export function accountDisplayLabel(a: Pick<UsageAccount, "slot" | "label">): string {
  const custom = a.label?.trim();
  return custom || `Account ${a.slot}`;
}

export function localLabel(a: UsageAccount, usage: UsageData) {
  const custom = a.label?.trim();
  if (custom) return custom;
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
export function groupStripAccounts(rawAccounts: readonly UsageAccount[], now = Math.floor(Date.now() / 1000)): UsageVendorGroup[] {
  const rank = (a: UsageAccount) => {
    const { selected } = allowanceBarWindows(sortedWindows(a));
    const main = primaryStripWindow(selected, now);
    return main ? (currentPercent(main, now) ?? Infinity) : Infinity;
  };
  const sorted = rawAccounts
    .filter(a => a.enabled)
    .sort((a, b) => (rank(a) - rank(b)) || (a.slot - b.slot));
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
  for (const group of groups) {
    group.accounts.sort((a, b) => a.slot - b.slot);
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

export interface RailVendorMeter {
  provider: UsageProvider;
  name: string;
  mark: string;
  accountCount: number;
  governingAccount: UsageAccount;
  percentLeft: number | null;
  tone: "neutral" | "warn" | "alert" | "off";
  tooltip: string;
}

/** Roll up enabled accounts into one compact monochrome rail meter per vendor,
 * with the tightest active account governing (v27 B-069). */
export function buildRailVendorMeters(
  usage: UsageData,
  now = Math.floor(Date.now() / 1000),
): RailVendorMeter[] {
  const groups = groupStripAccounts(usage.accounts, now);
  return groups.map((group) => {
    const vendor = profiles[group.provider];
    let governing = group.accounts[0];
    let bestPct: number | null = null;
    let bestWin: UsageWindow | undefined;
    let allOffline = true;

    for (const acc of group.accounts) {
      const signedOut = acc.auth_state === "expired" || acc.auth_state === "no_access";
      if (!signedOut) allOffline = false;
      const { selected } = allowanceBarWindows(sortedWindows(acc));
      const main = primaryStripWindow(selected, now);
      const pct = !acc.stale && !usage.readFailed && main ? currentPercent(main, now) : null;
      if (pct !== null && (bestPct === null || pct < bestPct)) {
        bestPct = pct;
        bestWin = main;
        governing = acc;
      } else if (bestPct === null && signedOut && governing.auth_state === "ok") {
        governing = acc;
      }
    }

    const signedOut =
      allOffline ||
      governing.auth_state === "expired" ||
      governing.auth_state === "no_access";
    const meterTone: RailVendorMeter["tone"] = signedOut
      ? "off"
      : tone(bestPct, usage);

    const status = readingStatus(governing, usage.readFailed);
    const countNote =
      group.accounts.length > 1
        ? ` · tightest of ${group.accounts.length} accounts`
        : "";
    const detail = signedOut
      ? `sign in required (${status})`
      : bestPct !== null && bestWin
        ? `${Math.round(bestPct)}% left · resets ${resetTime(bestWin, now)}`
        : bestWin && bestWin.remaining_amount !== null
          ? `${windowAmount(bestWin, now)}${bestWin.resets_at !== null ? ` · resets ${resetTime(bestWin, now)}` : ""}`
          : status;

    return {
      provider: group.provider,
      name: vendor.name,
      mark: vendor.mark,
      accountCount: group.accounts.length,
      governingAccount: governing,
      percentLeft: signedOut ? 0 : bestPct,
      tone: meterTone,
      tooltip: `${vendor.name}${countNote} · ${detail}`,
    };
  });
}

/** Count enabled accounts currently expired, missing access, or below the alert threshold. */
export function countCliManagerAlerts(
  usage: UsageData,
  now = Math.floor(Date.now() / 1000),
): number {
  let alerts = 0;
  for (const acc of usage.accounts) {
    if (!acc.enabled) continue;
    if (acc.auth_state === "expired" || acc.auth_state === "no_access") {
      alerts += 1;
      continue;
    }
    if (acc.stale || usage.readFailed) continue;
    const { selected } = allowanceBarWindows(sortedWindows(acc));
    const main = primaryStripWindow(selected, now);
    const pct = main ? currentPercent(main, now) : null;
    if (pct !== null && pct < usage.alert) {
      alerts += 1;
    }
  }
  return alerts;
}
