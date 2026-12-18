import {
  USAGE_STRIP_STORAGE_KEY,
  saveUsageStripPreference,
  useUsageStripPreference,
  type UsageAccount,
  type UsageProvider,
  type UsageStripAccountKey,
} from "@/ports/usage/UsagePort";
import { profiles } from "./usagePresentation";

export {
  USAGE_STRIP_STORAGE_KEY,
  saveUsageStripPreference,
  useUsageStripPreference,
  type UsageStripAccountKey,
};

export function usageStripAccountKey(account: UsageAccount): UsageStripAccountKey {
  return `${account.provider}:${account.slot}`;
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
