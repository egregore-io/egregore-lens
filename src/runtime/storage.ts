import { invokeBackend } from "./transports/nativeBackend";

export interface StorageEntry {
  key: string;
  kind: string;
  label: string;
  owner: string | null;
  bytes: number | null;
  files: number | null;
  modifiedAt: number | null;
  inUse: boolean | null;
  former: boolean;
  details?: StorageEntry[];
}
export interface StorageSnapshot {
  entries: StorageEntry[];
  measuredAt: number;
  incomplete?: boolean;
  nexusStatus?: "ok" | "unsupported" | "unavailable";
  disk: { localBytes: number; total: number; free: number } | null;
}
export const CLEARABLE_CACHE_KEYS = ["lens:Cache", "lens:Code Cache"] as const;
export type ClearableCacheKey = (typeof CLEARABLE_CACHE_KEYS)[number];
export function isClearableCacheKey(key: string): key is ClearableCacheKey {
  return (CLEARABLE_CACHE_KEYS as readonly string[]).includes(key);
}
export interface ClearCacheResult {
  key: ClearableCacheKey;
  measuredBeforeBytes: number | null;
  measuredAfterBytes: number | null;
  measuredDeltaBytes: number | null;
  snapshot: StorageSnapshot;
}
export function readStorage(refresh = false) {
  return invokeBackend<StorageSnapshot>("storage.read", { refresh });
}
export function clearStorageCache(key: ClearableCacheKey) {
  return invokeBackend<ClearCacheResult>("storage.clearCache", { key });
}
