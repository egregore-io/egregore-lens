// A small keyed record store persisted to this window's localStorage, bounded
// by record count (oldest write evicted first). Used for interactive element
// UI state that must survive a Lens restart (pinned state, draft answers) and
// is never the record of what an agent asked: that lives in the transcript.
//
// Reads are validated on load: a malformed or foreign value is dropped, never
// trusted. A failing storage write keeps the value in memory for this run.
import { useCallback, useSyncExternalStore } from "react";

type Stored<T> = { at: number; value: T };

export type BoundedLocalRecords<T> = {
  get(key: string): T | null;
  /** Write (or delete with null). The newest `maxRecords` writes are kept. */
  set(key: string, value: T | null): void;
  update(key: string, updater: (previous: T | null) => T | null): void;
  subscribe(listener: () => void): () => void;
  /** Re-read storage, as a new Lens run would. */
  reload(): void;
};

export function createBoundedLocalRecords<T>(options: {
  storageKey: string;
  maxRecords: number;
  read(value: unknown): T | null;
}): BoundedLocalRecords<T> {
  const listeners = new Set<() => void>();
  let records = new Map<string, Stored<T>>();
  let clock = 0;

  const load = () => {
    const next = new Map<string, Stored<T>>();
    let raw: string | null = null;
    try {
      raw = globalThis.localStorage?.getItem(options.storageKey) ?? null;
    } catch {
      raw = null;
    }
    if (raw) {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          for (const [key, entry] of Object.entries(parsed as Record<string, unknown>)) {
            if (!entry || typeof entry !== "object") continue;
            const { at, value } = entry as { at?: unknown; value?: unknown };
            if (typeof at !== "number" || !Number.isFinite(at)) continue;
            const read = options.read(value);
            if (read !== null) next.set(key, { at, value: read });
          }
        }
      } catch {
        // Unreadable storage is treated as empty.
      }
    }
    records = trim(next);
    clock = Math.max(0, ...[...records.values()].map((entry) => entry.at));
  };

  const trim = (map: Map<string, Stored<T>>) => {
    if (map.size <= options.maxRecords) return map;
    const kept = [...map.entries()].sort((a, b) => b[1].at - a[1].at).slice(0, options.maxRecords);
    return new Map(kept);
  };

  const persist = () => {
    try {
      globalThis.localStorage?.setItem(options.storageKey, JSON.stringify(Object.fromEntries(records)));
    } catch {
      // Quota or a blocked store: keep the in-memory value for this run.
    }
  };

  const notify = () => {
    for (const listener of [...listeners]) listener();
  };

  load();

  const set = (key: string, value: T | null) => {
    const next = new Map(records);
    if (value === null) {
      if (!next.delete(key)) return;
    } else {
      clock = Math.max(clock + 1, Date.now());
      next.set(key, { at: clock, value });
    }
    records = trim(next);
    persist();
    notify();
  };

  return {
    get: (key) => records.get(key)?.value ?? null,
    set,
    update: (key, updater) => set(key, updater(records.get(key)?.value ?? null)),
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    reload() {
      load();
      notify();
    },
  };
}

export function useBoundedLocalRecord<T>(store: BoundedLocalRecords<T>, key: string): T | null {
  const getSnapshot = useCallback(() => store.get(key), [store, key]);
  return useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot);
}
