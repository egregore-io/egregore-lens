import { useLookFamily } from "@/lib/lensTheme";
import { useMemo, useSyncExternalStore, type ReactNode } from "react";
import { LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
import { useLensRuntimeOptional, type LensProjectsRuntime, type LensRuntimeContract } from "@/runtime";
import { ThemeScope, type ThemeAttributes } from "@/ui/design/ThemeScope";
import { evictProjectDetailCacheSafe, followProjectDetailSafe, followedProjectDetailSafe } from "./projectReadCacheAccess";
import { projectThemeScope, readAppearance, type Appearance, type ThemeTab } from "./projectAppearance";

export type ProjectAppearanceState = Readonly<{
  appearance: Appearance | null;
  ready: boolean;
  pending: boolean;
}>;

const STORAGE_KEY = "lens.project-appearances.v1";
const MAX_CACHED_PROJECTS = 128;
const MAX_PERSISTED_PROJECTS = 64;
const COLD_MISS_TIMEOUT_MS = 1200;

const IDLE_STATE: ProjectAppearanceState = Object.freeze({
  appearance: null,
  ready: false,
  pending: false,
});

const UNKNOWN_PENDING_STATE: ProjectAppearanceState = Object.freeze({
  appearance: null,
  ready: false,
  pending: true,
});

const PENDING_THEME_SCOPE: ThemeAttributes = Object.freeze({
  "data-lens-theme-pending": "true",
});

type CacheEntry = Readonly<{
  appearance: Appearance | null;
  serialized: string;
  state: ProjectAppearanceState;
}>;

// Only persistent host runtimes (desktop/mobile/detached windows) share the
// localStorage snapshot across restarts and OS windows; isolated test runtimes
// stay strictly scoped to their own WeakMap cache.
const persistentRuntimes = new WeakSet<LensProjectsRuntime>();

const PERSISTENT_RUNTIME_KINDS = new Set(["tauri-python", "electron-python", "remote"]);

export function markPersistentProjectsRuntime(projects: LensProjectsRuntime): void {
  persistentRuntimes.add(projects);
}

export function syncRuntimeAppearancePersistence(
  runtime: Pick<LensRuntimeContract, "info" | "projects"> | null | undefined,
): void {
  if (runtime?.projects && runtime.info?.kind && PERSISTENT_RUNTIME_KINDS.has(runtime.info.kind)) {
    persistentRuntimes.add(runtime.projects);
  }
}

let persistedRawMemo: string | null | undefined;
let persistedMapMemo = new Map<string, Appearance | null>();

function normalizeStoredAppearance(value: unknown): Appearance | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return readAppearance(value);
}

function serializeAppearance(appearance: Appearance | null): string {
  return appearance ? JSON.stringify(appearance) : "null";
}

function makeCacheEntry(appearance: Appearance | null): CacheEntry {
  return Object.freeze({
    appearance,
    serialized: serializeAppearance(appearance),
    state: Object.freeze({
      appearance,
      ready: true,
      pending: false,
    }),
  });
}

function readPersistedMap(): Map<string, Appearance | null> {
  if (typeof window === "undefined") return new Map();
  let raw: string | null = null;
  try {
    raw = window.localStorage.getItem(STORAGE_KEY);
  } catch {
    return new Map();
  }
  if (raw === persistedRawMemo) return persistedMapMemo;
  const next = new Map<string, Appearance | null>();
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      const items =
        parsed && typeof parsed === "object" && !Array.isArray(parsed) &&
        (parsed as { v?: unknown }).v === 1 &&
        (parsed as { items?: unknown }).items &&
        typeof (parsed as { items?: unknown }).items === "object" &&
        !Array.isArray((parsed as { items?: unknown }).items)
          ? ((parsed as { items: Record<string, unknown> }).items)
          : null;
      if (items) {
        for (const [id, value] of Object.entries(items)) {
          if (!id) continue;
          if (value === null) next.set(id, null);
          else if (value && typeof value === "object" && !Array.isArray(value)) {
            next.set(id, readAppearance(value));
          }
        }
        while (next.size > MAX_PERSISTED_PROJECTS) {
          const oldest = next.keys().next().value;
          if (oldest === undefined) break;
          next.delete(oldest);
        }
      }
    } catch {
      // Corrupt persisted snapshot: ignore and let live reads rebuild it.
    }
  }
  persistedRawMemo = raw;
  persistedMapMemo = next;
  return next;
}

function writePersistedAppearance(id: string, appearance: Appearance | null): void {
  if (typeof window === "undefined" || !id) return;
  const current = readPersistedMap();
  const nextSerialized = serializeAppearance(appearance);
  if (current.has(id) && serializeAppearance(current.get(id) ?? null) === nextSerialized) {
    return;
  }
  const updated = new Map(current);
  updated.delete(id);
  updated.set(id, appearance);
  while (updated.size > MAX_PERSISTED_PROJECTS) {
    const oldest = updated.keys().next().value;
    if (oldest === undefined) break;
    updated.delete(oldest);
  }
  try {
    const raw = JSON.stringify({ v: 1, items: Object.fromEntries(updated) });
    window.localStorage.setItem(STORAGE_KEY, raw);
    persistedRawMemo = raw;
    persistedMapMemo = updated;
  } catch {
    // Storage quota or restricted storage must never break theming.
  }
}

function removePersistedAppearance(id: string): void {
  if (typeof window === "undefined" || !id) return;
  const current = readPersistedMap();
  if (!current.has(id)) return;
  const updated = new Map(current);
  updated.delete(id);
  try {
    const raw = JSON.stringify({ v: 1, items: Object.fromEntries(updated) });
    window.localStorage.setItem(STORAGE_KEY, raw);
    persistedRawMemo = raw;
    persistedMapMemo = updated;
  } catch {
    // Storage quota or restricted storage must never break theming.
  }
}

// Bounded per-runtime appearance cache. Retains only the parsed appearance,
// never a project's sessions, resources or instructions.
const cachedAppearances = new WeakMap<LensProjectsRuntime, Map<string, CacheEntry>>();

function getRuntimeCache(projects: LensProjectsRuntime, create = false): Map<string, CacheEntry> | undefined {
  let map = cachedAppearances.get(projects);
  if (!map && create) {
    map = new Map();
    cachedAppearances.set(projects, map);
  }
  return map;
}

function readCachedEntry(projects: LensProjectsRuntime, id: string): CacheEntry | null {
  const map = getRuntimeCache(projects, false);
  const hit = map?.get(id);
  if (hit) return hit;
  if (persistentRuntimes.has(projects)) {
    const persisted = readPersistedMap();
    if (persisted.has(id)) {
      const entry = makeCacheEntry(persisted.get(id) ?? null);
      const cache = getRuntimeCache(projects, true)!;
      cache.set(id, entry);
      while (cache.size > MAX_CACHED_PROJECTS) {
        const oldest = cache.keys().next().value;
        if (oldest === undefined) break;
        cache.delete(oldest);
      }
      return entry;
    }
  }
  return null;
}

function writeCachedEntry(
  projects: LensProjectsRuntime,
  id: string,
  appearance: Appearance | null,
  options?: { persist?: boolean; removePersisted?: boolean },
): { entry: CacheEntry; changed: boolean } {
  const cache = getRuntimeCache(projects, true)!;
  const serialized = serializeAppearance(appearance);
  const existing = cache.get(id);
  let entry: CacheEntry;
  let changed = false;
  if (existing && existing.serialized === serialized) {
    entry = existing;
  } else {
    entry = makeCacheEntry(appearance);
    changed = true;
  }
  cache.delete(id);
  cache.set(id, entry);
  while (cache.size > MAX_CACHED_PROJECTS) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  if (persistentRuntimes.has(projects)) {
    if (options?.removePersisted) removePersistedAppearance(id);
    else if (options?.persist !== false) writePersistedAppearance(id, appearance);
  }
  return { entry, changed };
}

type SourceRecord = {
  read(): ProjectAppearanceState;
  subscribe(notify: () => void, fetch: boolean): () => void;
  applySeed(entry: CacheEntry): void;
};

// Share one read across simultaneous visits. Retain only the parsed appearance,
// never a project's sessions, resources or instructions.
function createSource(projects: LensProjectsRuntime, id: string): SourceRecord {
  const initialEntry = readCachedEntry(projects, id);
  let state: ProjectAppearanceState = initialEntry
    ? initialEntry.state
    : typeof projects.get === "function"
      ? UNKNOWN_PENDING_STATE
      : IDLE_STATE;
  let sequence = 0;
  let fetchSubscribers = 0;
  let pendingTimer: number | null = null;
  let unfollow: (() => void) | null = null;
  const listeners = new Set<() => void>();

  const clearPendingTimer = () => {
    if (pendingTimer !== null) {
      window.clearTimeout(pendingTimer);
      pendingTimer = null;
    }
  };

  const setState = (next: ProjectAppearanceState) => {
    if (
      state === next ||
      (state.ready === next.ready &&
        state.pending === next.pending &&
        serializeAppearance(state.appearance) === serializeAppearance(next.appearance))
    ) {
      return;
    }
    state = next;
    listeners.forEach(notify => notify());
  };

  const armPendingTimer = () => {
    clearPendingTimer();
    if (!state.pending || typeof window === "undefined") return;
    pendingTimer = window.setTimeout(() => {
      pendingTimer = null;
      if (state.pending) setState(IDLE_STATE);
    }, COLD_MISS_TIMEOUT_MS);
  };

  async function refresh(event?: Event) {
    const changed = (event as CustomEvent | undefined)?.detail?.id;
    if (changed && changed !== id) return;
    if (typeof projects.get !== "function") return;
    if (event) {
      evictProjectDetailCacheSafe(projects, id, event);
    }
    const request = ++sequence;
    let next: Appearance | null = null;
    let valid = false;
    let mismatched = false;
    try {
      const { project } = await followedProjectDetailSafe(projects, id);
      if (project.id === id) {
        valid = true;
        next = project.metadata?.appearance ? readAppearance(project.metadata.appearance) : null;
      } else {
        mismatched = true;
      }
    } catch {
      // An unavailable project falls back to the Lens theme (or retains its
      // known cached snapshot across a transient startup error).
    }
    if (request !== sequence) return;
    clearPendingTimer();
    if (valid) {
      const { entry } = writeCachedEntry(projects, id, next);
      setState(entry.state);
      return;
    }
    if (mismatched) {
      getRuntimeCache(projects, false)?.delete(id);
      if (persistentRuntimes.has(projects)) removePersistedAppearance(id);
      setState(IDLE_STATE);
      return;
    }
    if (!state.ready) {
      setState(IDLE_STATE);
    }
  }

  function onStorage(event: StorageEvent) {
    if (event.key !== null && event.key !== STORAGE_KEY) return;
    persistedRawMemo = undefined;
    const persisted = readPersistedMap();
    if (!persisted.has(id)) return;
    const { entry } = writeCachedEntry(projects, id, persisted.get(id) ?? null, { persist: false });
    clearPendingTimer();
    setState(entry.state);
  }

  return {
    read: () => state,
    applySeed(entry: CacheEntry) {
      clearPendingTimer();
      setState(entry.state);
    },
    subscribe(notify: () => void, fetch: boolean) {
      const wasEmpty = listeners.size === 0;
      const hadFetch = fetchSubscribers > 0;
      listeners.add(notify);
      if (fetch) fetchSubscribers += 1;

      if (wasEmpty && persistentRuntimes.has(projects) && typeof window !== "undefined") {
        window.addEventListener("storage", onStorage);
      }
      if (fetch && !hadFetch) {
        if (typeof window !== "undefined") {
          window.addEventListener(LENS_PROJECTS_REFRESH_EVENT, refresh);
        }
        armPendingTimer();
        unfollow = followProjectDetailSafe(projects, id);
        void refresh();
      }

      return () => {
        listeners.delete(notify);
        if (fetch) {
          fetchSubscribers = Math.max(0, fetchSubscribers - 1);
          if (fetchSubscribers === 0) {
            if (typeof window !== "undefined") {
              window.removeEventListener(LENS_PROJECTS_REFRESH_EVENT, refresh);
            }
            clearPendingTimer();
            unfollow?.();
            unfollow = null;
            sequence++;
          }
        }
        if (listeners.size === 0) {
          if (persistentRuntimes.has(projects) && typeof window !== "undefined") {
            window.removeEventListener("storage", onStorage);
          }
          clearPendingTimer();
          sources.get(projects)?.delete(id);
        }
      };
    },
  };
}

const sources = new WeakMap<LensProjectsRuntime, Map<string, SourceRecord>>();

export function seedProjectAppearance(
  projects: LensProjectsRuntime | null | undefined,
  projectId: string | null | undefined,
  rawAppearance: unknown,
): void {
  if (!projects || !projectId) return;
  const parsed = normalizeStoredAppearance(rawAppearance);
  const { entry } = writeCachedEntry(projects, projectId, parsed);
  sources.get(projects)?.get(projectId)?.applySeed(entry);
}

export function seedProjectAppearances(
  projects: LensProjectsRuntime | null | undefined,
  items: readonly { id: string; appearance?: unknown }[] | null | undefined,
): void {
  if (!projects || !Array.isArray(items)) return;
  for (const item of items) {
    if (!item?.id || !("appearance" in item) || item.appearance === undefined) continue;
    seedProjectAppearance(projects, item.id, item.appearance);
  }
}

export function readCachedProjectAppearance(
  projects: LensProjectsRuntime | null | undefined,
  projectId: string | null | undefined,
): ProjectAppearanceState {
  if (!projects || !projectId) return IDLE_STATE;
  const active = sources.get(projects)?.get(projectId);
  if (active) return active.read();
  const cached = readCachedEntry(projects, projectId);
  if (cached) return cached.state;
  return typeof projects.get === "function" ? UNKNOWN_PENDING_STATE : IDLE_STATE;
}

export function useProjectAppearanceState(
  projectId?: string | null,
  options?: { fetch?: boolean; projects?: LensProjectsRuntime | null },
): ProjectAppearanceState {
  const fetch = options?.fetch ?? true;
  const runtime = useLensRuntimeOptional();
  syncRuntimeAppearancePersistence(runtime);
  const projects = options?.projects ?? runtime?.projects;
  const store = useMemo(() => ({
    read: () => {
      if (!projects || !projectId) return IDLE_STATE;
      const active = sources.get(projects)?.get(projectId);
      if (active) return active.read();
      const cached = readCachedEntry(projects, projectId);
      if (cached) return cached.state;
      return fetch && typeof projects.get === "function" ? UNKNOWN_PENDING_STATE : IDLE_STATE;
    },
    subscribe(notify: () => void) {
      if (!projects || !projectId) return () => {};
      if (fetch && typeof projects.get !== "function") return () => {};
      let entries = sources.get(projects);
      if (!entries) sources.set(projects, entries = new Map());
      let source = entries.get(projectId);
      if (!source) entries.set(projectId, source = createSource(projects, projectId));
      return source.subscribe(notify, fetch);
    },
  }), [projects, projectId, fetch]);
  return useSyncExternalStore(store.subscribe, store.read, store.read);
}

export function useProjectTheme(projectId?: string | null, tab?: ThemeTab): ThemeAttributes | null {
  const lens = useLookFamily();
  const state = useProjectAppearanceState(projectId, { fetch: true });
  return useMemo(() => {
    if (state.appearance) return projectThemeScope(state.appearance, tab, lens);
    if (state.pending) return PENDING_THEME_SCOPE;
    return null;
  }, [state.appearance, state.pending, tab, lens]);
}

export function ProjectThemeScope({ projectId, tab, children }: {
  projectId?: string | null; tab?: ThemeTab; children: ReactNode;
}) {
  return <ThemeScope value={useProjectTheme(projectId, tab)}>{children}</ThemeScope>;
}
