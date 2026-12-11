import { useMemo, useSyncExternalStore } from "react";
import type { UsageAccount, UsageProvider } from "@/ports/usage/UsagePort";
import { profiles } from "./usagePresentation";

export const USAGE_STRIP_STORAGE_KEY = "lens.cli-manager.usage-strip.v1";
const CHANGE_EVENT = "lens:usage-strip-change";

export type UsageStripAccountKey = `${UsageProvider}:${number}`;

export function usageStripAccountKey(account: UsageAccount): UsageStripAccountKey {
  return `${account.provider}:${account.slot}`;
}

function isAccountKey(value: unknown): value is UsageStripAccountKey {
  if (typeof value !== "string") return false;
  const matched = /^([^:]+):([1-9]\d*)$/.exec(value);
  return !!matched && Object.hasOwn(profiles, matched[1]) && Number.isSafeInteger(Number(matched[2]));
}

function rawPreference(): string | null {
  try { return window.localStorage.getItem(USAGE_STRIP_STORAGE_KEY); }
  catch { return null; }
}

function parsePreference(raw: string | null): UsageStripAccountKey[] | null {
  if (raw === null) return null;
  try {
    const values: unknown = JSON.parse(raw);
    return Array.isArray(values) ? [...new Set(values.filter(isAccountKey))] : null;
  } catch { return null; }
}

function subscribe(onChange: () => void) {
  const onStorage = (event: StorageEvent) => {
    if (event.key === USAGE_STRIP_STORAGE_KEY || event.key === null) onChange();
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener(CHANGE_EVENT, onChange);
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(CHANGE_EVENT, onChange);
  };
}

// Like other rail preferences, this lives in the current Lens user-data
// profile. It contains no account credentials and never changes monitoring.
export function useUsageStripPreference() {
  const raw = useSyncExternalStore(subscribe, rawPreference, () => null);
  return useMemo(() => parsePreference(raw), [raw]);
}

export function saveUsageStripPreference(keys: readonly UsageStripAccountKey[]): boolean {
  try {
    window.localStorage.setItem(USAGE_STRIP_STORAGE_KEY, JSON.stringify(keys));
  } catch { return false; }
  window.dispatchEvent(new Event(CHANGE_EVENT));
  return true;
}

export function orderedUsageAccounts(accounts: readonly UsageAccount[]): UsageAccount[] {
  const providers = Object.keys(profiles);
  const unique = new Map(accounts.map((account) => [usageStripAccountKey(account), account]));
  return [...unique.values()].sort((a, b) =>
    providers.indexOf(a.provider) - providers.indexOf(b.provider) || a.slot - b.slot,
  );
}

export function resolvedUsageStripKeys(
  preference: UsageStripAccountKey[] | null, accounts: readonly UsageAccount[],
): UsageStripAccountKey[] {
  return preference ?? orderedUsageAccounts(accounts).filter((account) => account.enabled).map(usageStripAccountKey);
}

export function usageStripAccountLabel(
  key: UsageStripAccountKey,
  accounts?: readonly UsageAccount[],
): string {
  const [provider, slotStr] = key.split(":") as [UsageProvider, string];
  const slot = Number(slotStr);
  const match = accounts?.find((a) => a.provider === provider && a.slot === slot);
  const custom = match?.label?.trim();
  const suffix = custom || `Account ${slotStr}`;
  return `${provider === "agy" ? "Antigravity" : profiles[provider].name} · ${suffix}`;
}
