/**
 * Per-kind store for a job's run history, keyed by job ID (`loopId`).
 *
 * Shared across the side detail pane and the full run history view so
 * simultaneously mounted viewers for the same job make ONE `loops_history`
 * read. Filled by a single named adapter (`createLegacyJobHistoryAdapter`),
 * renewed by pushed `loops_changed` events, explicit invalidation after runs
 * or saves, and stale-while-revalidate refresh on reopen.
 *
 * Bridge seam: replace `createLegacyJobHistoryAdapter` once the local
 * Nexus -> Lens bridge streams job run events.
 */

import { useCallback, useEffect, useSyncExternalStore } from "react";
import {
  subscribeLoopsChanged,
  type LoopEntry,
  type LoopsBackend,
} from "./loopsApi";

export type JobHistoryAdapter = Readonly<{
  readHistory: (loopId: string) => Promise<readonly LoopEntry[]>;
  subscribeInvalidation: (listener: () => void) => () => void;
}>;

export type JobHistoryEntrySnapshot = Readonly<{
  status: "idle" | "loading" | "ready" | "unavailable";
  entries: readonly LoopEntry[];
  observedAt: number | null;
  revision: number;
}>;

const EMPTY_ENTRIES: readonly LoopEntry[] = [];

const IDLE_SNAPSHOT: JobHistoryEntrySnapshot = {
  status: "idle",
  entries: EMPTY_ENTRIES,
  observedAt: null,
  revision: 0,
};

/**
 * Named legacy adapter over today's `loops_history` command and pushed
 * `loops_changed` signal. One instance per `LoopsBackend`.
 */
export function createLegacyJobHistoryAdapter(
  backend: LoopsBackend,
): JobHistoryAdapter {
  return {
    async readHistory(loopId: string): Promise<readonly LoopEntry[]> {
      const data = await backend.invoke<{ entries: LoopEntry[] }>(
        "loops_history",
        { loopId },
      );
      if (!Array.isArray(data?.entries)) {
        throw new Error("Invalid run history");
      }
      return data.entries;
    },
    subscribeInvalidation(listener: () => void) {
      return subscribeLoopsChanged(() => {
        if (typeof document === "undefined" || document.visibilityState !== "hidden") {
          listener();
        }
      });
    },
  };
}

type InternalEntry = {
  snapshot: JobHistoryEntrySnapshot;
  failed: boolean;
  needsOpenRefresh: boolean;
  inFlight: Promise<void> | null;
  pendingRescan: boolean;
  generation: number;
  listeners: Set<() => void>;
};

export class JobHistoryStore {
  private readonly adapter: JobHistoryAdapter;
  private readonly entries = new Map<string, InternalEntry>();
  private unsubscribeInvalidation: (() => void) | null = null;

  constructor(adapter: JobHistoryAdapter) {
    this.adapter = adapter;
  }

  private getOrCreate(loopId: string): InternalEntry {
    let entry = this.entries.get(loopId);
    if (!entry) {
      entry = {
        snapshot: IDLE_SNAPSHOT,
        failed: false,
        needsOpenRefresh: false,
        inFlight: null,
        pendingRescan: false,
        generation: 0,
        listeners: new Set(),
      };
      this.entries.set(loopId, entry);
    }
    return entry;
  }

  private attachInvalidation(): void {
    if (this.unsubscribeInvalidation) return;
    this.unsubscribeInvalidation = this.adapter.subscribeInvalidation(() => {
      this.invalidate();
    });
  }

  dispose(): void {
    if (this.unsubscribeInvalidation) {
      this.unsubscribeInvalidation();
      this.unsubscribeInvalidation = null;
    }
    for (const entry of this.entries.values()) {
      entry.listeners.clear();
    }
  }

  getSnapshot(loopId: string): JobHistoryEntrySnapshot {
    return this.entries.get(loopId)?.snapshot ?? IDLE_SNAPSHOT;
  }

  subscribe(loopId: string, listener: () => void): () => void {
    const entry = this.getOrCreate(loopId);
    entry.listeners.add(listener);
    this.attachInvalidation();
    return () => {
      entry.listeners.delete(listener);
      if (entry.listeners.size === 0 && entry.snapshot.status !== "idle") {
        entry.needsOpenRefresh = true;
      }
    };
  }

  ensureLoaded(loopId: string): void {
    this.attachInvalidation();
    const entry = this.getOrCreate(loopId);
    if (entry.inFlight) return;
    if (
      entry.snapshot.status !== "idle" &&
      !entry.failed &&
      !entry.needsOpenRefresh
    ) {
      return;
    }
    entry.failed = false;
    entry.needsOpenRefresh = false;
    this.refresh(loopId, entry);
  }

  invalidate(loopId?: string): void {
    const targets: Array<[string, InternalEntry]> = loopId
      ? (() => {
          const entry = this.entries.get(loopId);
          return entry ? [[loopId, entry]] : [];
        })()
      : [...this.entries.entries()];

    for (const [id, entry] of targets) {
      entry.failed = false;
      if (entry.listeners.size === 0) {
        entry.generation += 1;
        entry.inFlight = null;
        entry.pendingRescan = false;
        entry.needsOpenRefresh = true;
        continue;
      }
      entry.needsOpenRefresh = false;
      if (entry.inFlight) {
        entry.pendingRescan = true;
        continue;
      }
      this.refresh(id, entry);
    }
  }

  private refresh(loopId: string, entry: InternalEntry): void {
    const gen = ++entry.generation;
    entry.pendingRescan = false;
    if (entry.snapshot.status === "idle") {
      this.commit(entry, {
        status: "loading",
        entries: EMPTY_ENTRIES,
        observedAt: null,
      });
    }
    const run = this.adapter
      .readHistory(loopId)
      .then((entries) => {
        if (gen !== entry.generation) return;
        entry.inFlight = null;
        entry.failed = false;
        this.commit(entry, {
          status: "ready",
          entries,
          observedAt: Date.now(),
        });
        if (entry.pendingRescan && entry.listeners.size > 0) {
          entry.pendingRescan = false;
          this.refresh(loopId, entry);
        }
      })
      .catch(() => {
        if (gen !== entry.generation) return;
        entry.inFlight = null;
        entry.failed = true;
        if (entry.snapshot.status !== "ready") {
          this.commit(entry, {
            status: "unavailable",
            entries: EMPTY_ENTRIES,
            observedAt: null,
          });
        }
        if (entry.pendingRescan && entry.listeners.size > 0) {
          entry.pendingRescan = false;
          this.refresh(loopId, entry);
        }
      });
    entry.inFlight = run;
  }

  private commit(
    entry: InternalEntry,
    next: Omit<JobHistoryEntrySnapshot, "revision">,
  ): void {
    entry.snapshot = {
      ...next,
      revision: entry.snapshot.revision + 1,
    };
    for (const listener of [...entry.listeners]) listener();
  }
}

const storesByBackend = new WeakMap<LoopsBackend, JobHistoryStore>();

export function getJobHistoryStore(backend: LoopsBackend): JobHistoryStore {
  let store = storesByBackend.get(backend);
  if (!store) {
    store = new JobHistoryStore(createLegacyJobHistoryAdapter(backend));
    storesByBackend.set(backend, store);
  }
  return store;
}

export function setJobHistoryStoreForTest(
  backend: LoopsBackend,
  store: JobHistoryStore | null,
): void {
  const prev = storesByBackend.get(backend);
  if (prev && prev !== store) prev.dispose();
  if (store) storesByBackend.set(backend, store);
  else storesByBackend.delete(backend);
}

export function useJobHistoryFact(
  backend: LoopsBackend,
  loopId: string | null,
  options?: { enabled?: boolean },
): JobHistoryEntrySnapshot & { refresh: () => void } {
  const enabled = Boolean((options?.enabled ?? true) && loopId);
  const store = getJobHistoryStore(backend);

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!enabled || !loopId) return () => {};
      return store.subscribe(loopId, onStoreChange);
    },
    [store, loopId, enabled],
  );

  const getSnapshot = useCallback(
    () => (enabled && loopId ? store.getSnapshot(loopId) : IDLE_SNAPSHOT),
    [store, loopId, enabled],
  );

  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  useEffect(() => {
    if (!enabled || !loopId) return;
    store.ensureLoaded(loopId);
  }, [store, loopId, enabled]);

  const refresh = useCallback(() => {
    if (loopId) store.invalidate(loopId);
  }, [store, loopId]);

  return { ...snapshot, refresh };
}
