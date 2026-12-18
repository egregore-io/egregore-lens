import { useMemo, useSyncExternalStore } from "react";
import type { UsageProvider } from "@/runtime/types/usage";

export const USAGE_STRIP_STORAGE_KEY = "lens.cli-manager.usage-strip.v1";

export type UsageStripAccountKey = `${UsageProvider}:${number}`;

const VALID_PROVIDERS: ReadonlySet<string> = new Set<UsageProvider>([
  "claude",
  "codex",
  "agy",
  "opencode-go",
  "glm",
]);

// Cross-surface in-window listeners owned by the Usage port. Avoids a raw
// window.dispatchEvent bus while preserving `storage` events for cross-window
// localStorage propagation.
const listeners = new Set<() => void>();

function isAccountKey(value: unknown): value is UsageStripAccountKey {
  if (typeof value !== "string") return false;
  const matched = /^([^:]+):([1-9]\d*)$/.exec(value);
  return !!matched && VALID_PROVIDERS.has(matched[1]) && Number.isSafeInteger(Number(matched[2]));
}

function rawPreference(): string | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage.getItem(USAGE_STRIP_STORAGE_KEY);
  } catch {
    return null;
  }
}

function parsePreference(raw: string | null): UsageStripAccountKey[] | null {
  if (raw === null) return null;
  try {
    const values: unknown = JSON.parse(raw);
    return Array.isArray(values) ? [...new Set(values.filter(isAccountKey))] : null;
  } catch {
    return null;
  }
}

export function subscribeUsageStripPreference(onChange: () => void): () => void {
  listeners.add(onChange);
  const onStorage = (event: StorageEvent) => {
    if (event.key === USAGE_STRIP_STORAGE_KEY || event.key === null) onChange();
  };
  if (typeof window !== "undefined") {
    window.addEventListener("storage", onStorage);
  }
  return () => {
    listeners.delete(onChange);
    if (typeof window !== "undefined") {
      window.removeEventListener("storage", onStorage);
    }
  };
}

/**
 * Like other rail preferences, this lives in the current Lens user-data
 * profile. It contains no account credentials and never changes monitoring.
 */
export function useUsageStripPreference(): UsageStripAccountKey[] | null {
  const raw = useSyncExternalStore(subscribeUsageStripPreference, rawPreference, () => null);
  return useMemo(() => parsePreference(raw), [raw]);
}

export function saveUsageStripPreference(keys: readonly UsageStripAccountKey[]): boolean {
  if (typeof window === "undefined") return false;
  try {
    window.localStorage.setItem(USAGE_STRIP_STORAGE_KEY, JSON.stringify(keys));
  } catch {
    return false;
  }
  for (const listener of [...listeners]) {
    listener();
  }
  return true;
}
