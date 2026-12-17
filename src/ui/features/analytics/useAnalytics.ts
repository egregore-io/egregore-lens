import { useCallback, useEffect, useRef, useState } from "react";
import {
  useLensRuntimeOptional,
  type AnalyticsWindow,
  type LensAnalyticsRuntime,
  type LensRuntimeKind,
} from "@/runtime";

/**
 * Window choices shown on the analytics surfaces. 90d comes back from the
 * engine as 13 weekly buckets. A choice with `supported: false` stays visible
 * but disabled and is never sent to the backend.
 */
export type WindowChoice = { id: AnalyticsWindow; label: string; supported: boolean };

export const WINDOW_CHOICES: readonly WindowChoice[] = [
  { id: "24h", label: "24h", supported: true },
  { id: "7d", label: "7d", supported: true },
  { id: "30d", label: "30d", supported: true },
  { id: "90d", label: "90d", supported: true },
];

export const UNSUPPORTED_WINDOW_NOTE = "Needs a newer analytics engine";

export function isSupportedWindow(id: WindowChoice["id"]): id is AnalyticsWindow {
  return WINDOW_CHOICES.some((choice) => choice.id === id && choice.supported);
}

export function localTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

/** The analytics runtime, or null where the runtime has none (web build, old host). */
export function useAnalyticsApi(override?: LensAnalyticsRuntime | null): LensAnalyticsRuntime | null {
  const runtime = useLensRuntimeOptional();
  if (override !== undefined) return override;
  return runtime?.analytics ?? null;
}

/**
 * Derived, bounded stale-while-revalidate cache for Lens analytics (T-1780).
 *
 * - Strictly body-free (only counts, totals, ids, and timestamps already returned by analytics.*).
 * - Safe to clear at any time; never a second source of truth.
 * - In-memory LRU is scoped per `LensAnalyticsRuntime` via `WeakMap` (max 32 entries).
 * - Persistent `localStorage` cache (max 16 entries, 512 KiB total) activates only on real
 *   host runtimes (`tauri-python`, `electron-python`, `remote`) or APIs explicitly marked for tests.
 */
export const ANALYTICS_CACHE_STORAGE_KEY = "lens.analytics-cache.v1";
const MAX_MEMORY_ENTRIES = 32;
const MAX_PERSISTED_ENTRIES = 16;
const MAX_PERSISTED_BYTES = 512 * 1024;
const PERSISTENT_RUNTIME_KINDS: ReadonlySet<LensRuntimeKind> = new Set<LensRuntimeKind>([
  "tauri-python",
  "electron-python",
  "remote",
]);

interface CachedRecord<T = unknown> {
  data: T;
  storedAt: number;
}

interface PersistedEnvelope {
  v: 1;
  entries: Array<{ key: string; storedAt: number; data: unknown }>;
}

const memoryCache = new WeakMap<LensAnalyticsRuntime, Map<string, CachedRecord>>();
const persistentApis = new WeakSet<LensAnalyticsRuntime>();
const persistedOnceApis = new WeakSet<LensAnalyticsRuntime>();

/** Test helper: opt a mock runtime into persistent localStorage caching. */
export function markPersistentAnalyticsApi(api: LensAnalyticsRuntime): void {
  persistentApis.add(api);
}

function getMemoryMap(api: LensAnalyticsRuntime): Map<string, CachedRecord> {
  let map = memoryCache.get(api);
  if (!map) {
    map = new Map<string, CachedRecord>();
    memoryCache.set(api, map);
  }
  return map;
}

function readPersistedEnvelope(): PersistedEnvelope | null {
  if (typeof window === "undefined" || !window.localStorage) return null;
  try {
    const raw = window.localStorage.getItem(ANALYTICS_CACHE_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      (parsed as { v?: unknown }).v !== 1 ||
      !Array.isArray((parsed as { entries?: unknown }).entries)
    ) {
      window.localStorage.removeItem(ANALYTICS_CACHE_STORAGE_KEY);
      return null;
    }
    const entries = (parsed as { entries: unknown[] }).entries.filter(
      (item): item is { key: string; storedAt: number; data: unknown } =>
        typeof item === "object" &&
        item !== null &&
        typeof (item as { key?: unknown }).key === "string" &&
        typeof (item as { storedAt?: unknown }).storedAt === "number" &&
        "data" in (item as Record<string, unknown>),
    );
    return { v: 1, entries };
  } catch {
    try {
      window.localStorage.removeItem(ANALYTICS_CACHE_STORAGE_KEY);
    } catch {
      // Ignore storage access errors in restricted webviews.
    }
    return null;
  }
}

function writePersistedEntry(cacheKey: string, record: CachedRecord): void {
  if (typeof window === "undefined" || !window.localStorage) return;
  try {
    const current = readPersistedEnvelope()?.entries ?? [];
    const filtered = current.filter((item) => item.key !== cacheKey);
    filtered.unshift({ key: cacheKey, storedAt: record.storedAt, data: record.data });
    const bounded = filtered.slice(0, MAX_PERSISTED_ENTRIES);
    while (bounded.length > 0) {
      const payload = JSON.stringify({ v: 1, entries: bounded } satisfies PersistedEnvelope);
      if (payload.length <= MAX_PERSISTED_BYTES) {
        window.localStorage.setItem(ANALYTICS_CACHE_STORAGE_KEY, payload);
        return;
      }
      bounded.pop();
    }
    window.localStorage.removeItem(ANALYTICS_CACHE_STORAGE_KEY);
  } catch {
    // Derived cache is best-effort; never fail analytics on quota errors.
  }
}

function readAnalyticsCache<T>(
  api: LensAnalyticsRuntime,
  cacheKey: string,
  persistent: boolean,
): CachedRecord<T> | null {
  const map = getMemoryMap(api);
  const memHit = map.get(cacheKey);
  if (memHit) {
    // Refresh LRU order.
    map.delete(cacheKey);
    map.set(cacheKey, memHit);
    return memHit as CachedRecord<T>;
  }
  if (!persistent) return null;
  const env = readPersistedEnvelope();
  const diskHit = env?.entries.find((item) => item.key === cacheKey);
  if (!diskHit) return null;
  const hydrated: CachedRecord<T> = { data: diskHit.data as T, storedAt: diskHit.storedAt };
  writeMemoryEntry(api, cacheKey, hydrated);
  return hydrated;
}

function writeMemoryEntry(api: LensAnalyticsRuntime, cacheKey: string, record: CachedRecord): void {
  const map = getMemoryMap(api);
  map.delete(cacheKey);
  map.set(cacheKey, record);
  while (map.size > MAX_MEMORY_ENTRIES) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

function writeAnalyticsCache<T>(
  api: LensAnalyticsRuntime,
  cacheKey: string,
  data: T,
  persistent: boolean,
): CachedRecord<T> {
  const record: CachedRecord<T> = { data, storedAt: Date.now() };
  writeMemoryEntry(api, cacheKey, record);
  if (persistent) {
    persistedOnceApis.add(api);
    writePersistedEntry(cacheKey, record);
  }
  return record;
}

/** Drop derived analytics cache entries (e.g. after saving new prices or budgets). */
export function invalidateAnalyticsCache(api?: LensAnalyticsRuntime | null, persistent?: boolean): void {
  if (api) memoryCache.delete(api);
  const shouldClearDisk = persistent ?? (api ? persistentApis.has(api) || persistedOnceApis.has(api) : true);
  if (shouldClearDisk && typeof window !== "undefined" && window.localStorage) {
    try {
      window.localStorage.removeItem(ANALYTICS_CACHE_STORAGE_KEY);
    } catch {
      // Ignore storage access errors.
    }
  }
}

export type AnalyticsQueryState<T> =
  | { status: "unavailable"; data: null; error: null; fromCache: false; cachedAt: null }
  | { status: "loading"; data: T | null; error: null; fromCache: boolean; cachedAt: number | null }
  | { status: "ready"; data: T; error: null; fromCache: false; cachedAt: number }
  | { status: "error"; data: T | null; error: string; fromCache: boolean; cachedAt: number | null };

export interface AnalyticsQueryOptions {
  /** Stable cache key when `key` carries a manual-refresh epoch suffix. */
  cacheKey?: string;
}

/**
 * One analytics read with instant stale-while-revalidate caching (T-1780).
 *
 * When a cached reading exists for `cacheKey`, it renders synchronously on frame 1
 * (`status: "loading"`, `data: cached`, `fromCache: true`) while a live refresh runs
 * in the background. When no cached reading exists for a newly selected key, the
 * previous reading stays visible until the new one lands. Late answers for older keys
 * are dropped.
 */
export function useAnalyticsQuery<T>(
  api: LensAnalyticsRuntime | null,
  key: string,
  read: (api: LensAnalyticsRuntime) => Promise<T>,
  options?: AnalyticsQueryOptions,
): AnalyticsQueryState<T> & { reload: () => void } {
  const runtime = useLensRuntimeOptional();
  const persistent = Boolean(
    api &&
      (persistentApis.has(api) ||
        (runtime?.analytics === api && PERSISTENT_RUNTIME_KINDS.has(runtime.info.kind))),
  );
  const effectiveCacheKey = options?.cacheKey ?? key;

  const [state, setState] = useState<AnalyticsQueryState<T>>(() => {
    if (!api) return { status: "unavailable", data: null, error: null, fromCache: false, cachedAt: null };
    const cached = readAnalyticsCache<T>(api, effectiveCacheKey, persistent);
    if (cached) {
      return { status: "loading", data: cached.data, error: null, fromCache: true, cachedAt: cached.storedAt };
    }
    return { status: "loading", data: null, error: null, fromCache: false, cachedAt: null };
  });
  const [attempt, setAttempt] = useState(0);
  const readRef = useRef(read);
  readRef.current = read;

  // Synchronously swap in a cached snapshot when (api, effectiveCacheKey) changes so
  // switching windows or reopening a tab paints cached numbers on the very first frame.
  const lastScopeRef = useRef<{ api: LensAnalyticsRuntime | null; cacheKey: string }>({
    api,
    cacheKey: effectiveCacheKey,
  });
  let displayedState = state;
  if (lastScopeRef.current.api !== api || lastScopeRef.current.cacheKey !== effectiveCacheKey) {
    lastScopeRef.current = { api, cacheKey: effectiveCacheKey };
    if (!api) {
      displayedState = { status: "unavailable", data: null, error: null, fromCache: false, cachedAt: null };
    } else {
      const cached = readAnalyticsCache<T>(api, effectiveCacheKey, persistent);
      if (cached) {
        displayedState = {
          status: "loading",
          data: cached.data,
          error: null,
          fromCache: true,
          cachedAt: cached.storedAt,
        };
      } else {
        displayedState = {
          status: "loading",
          data: state.data,
          error: null,
          fromCache: state.fromCache,
          cachedAt: state.cachedAt,
        };
      }
    }
  }

  useEffect(() => {
    if (!api) {
      setState({ status: "unavailable", data: null, error: null, fromCache: false, cachedAt: null });
      return;
    }
    let live = true;
    const cached = readAnalyticsCache<T>(api, effectiveCacheKey, persistent);
    setState((prev) =>
      cached
        ? { status: "loading", data: cached.data, error: null, fromCache: true, cachedAt: cached.storedAt }
        : { status: "loading", data: prev.data, error: null, fromCache: prev.fromCache, cachedAt: prev.cachedAt },
    );
    readRef.current(api).then(
      (data) => {
        const stored = writeAnalyticsCache(api, effectiveCacheKey, data, persistent);
        if (live) {
          setState({ status: "ready", data, error: null, fromCache: false, cachedAt: stored.storedAt });
        }
      },
      (error: unknown) => {
        if (!live) return;
        const message = error instanceof Error ? error.message : String(error);
        setState((prev) => ({
          status: "error",
          data: prev.data,
          error: message,
          fromCache: prev.fromCache,
          cachedAt: prev.cachedAt,
        }));
      },
    );
    return () => {
      live = false;
    };
  }, [api, key, effectiveCacheKey, persistent, attempt]);

  const reload = useCallback(() => setAttempt((n) => n + 1), []);
  return { ...displayedState, reload };
}
