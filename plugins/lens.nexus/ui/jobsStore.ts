/**
 * Per-kind store for jobs and adoptable machine candidates, keyed by scope
 * (machine-wide or project-scoped).
 *
 * Shared across the machine-wide Jobs page, project Jobs tabs, and dashboard
 * summaries so simultaneously mounted views for the same scope share ONE read
 * and ONE snapshot. Filled by a single named adapter (`createLegacyJobsAdapter`)
 * over `loops_list`, renewed by pushed `loops_changed` events, optional
 * `NexusStore` `sourceEpoch` changes, window visibility return, and explicit
 * invalidation after mutations. Opening the first viewer after all viewers
 * closed refreshes in the background while keeping prior rows standing.
 *
 * Bridge seam: replace `createLegacyJobsAdapter` once the local
 * Nexus -> Lens bridge streams job inventory events.
 */

import { useCallback, useEffect, useSyncExternalStore } from "react";
import {
  subscribeLoopsChanged,
  type LoopCandidate,
  type LoopRow,
  type LoopsBackend,
  type LoopsList,
} from "./loopsApi";
import type { NexusUi } from "./runtime";

export type JobsScope = Readonly<{
  projectId?: string;
  targets?: readonly string[];
  gatewayUrl?: string;
}>;

export type JobsReadResult = Readonly<{
  data: LoopsList;
}>;

export type JobsAdapter = Readonly<{
  readJobs: (scope: JobsScope) => Promise<JobsReadResult>;
  subscribeInvalidation: (listener: () => void) => () => void;
}>;

export type JobsEntrySnapshot = Readonly<{
  status: "idle" | "loading" | "ready" | "unavailable";
  loops: readonly LoopRow[];
  candidates: readonly LoopCandidate[];
  companionReady: boolean | null;
  scheduler: LoopsList["scheduler"] | null;
  observedAt: number | null;
  error: string | null;
  revision: number;
}>;

const EMPTY_LOOPS: readonly LoopRow[] = [];
const EMPTY_CANDIDATES: readonly LoopCandidate[] = [];

const IDLE_SNAPSHOT: JobsEntrySnapshot = {
  status: "idle",
  loops: EMPTY_LOOPS,
  candidates: EMPTY_CANDIDATES,
  companionReady: null,
  scheduler: null,
  observedAt: null,
  error: null,
  revision: 0,
};

function isValidLoopsList(value: unknown): value is LoopsList {
  return Boolean(
    value &&
      typeof value === "object" &&
      Array.isArray((value as LoopsList).loops) &&
      Array.isArray((value as LoopsList).candidates),
  );
}

export function jobsScopeKey(scope: JobsScope): string {
  const projectId = scope.projectId?.trim() || null;
  if (!projectId) return "global";
  const targets = [...new Set(scope.targets ?? [])].sort();
  const gatewayUrl = scope.gatewayUrl?.trim() || null;
  return JSON.stringify([projectId, targets, gatewayUrl]);
}

function normalizeScope(scope: JobsScope): JobsScope {
  const projectId = scope.projectId?.trim() || undefined;
  if (!projectId) return {};
  return {
    projectId,
    targets: [...new Set(scope.targets ?? [])].sort(),
    gatewayUrl: scope.gatewayUrl?.trim() || undefined,
  };
}

/**
 * Named legacy adapter over today's `loops_list` command and pushed
 * `loops_changed` signal. One instance per `LoopsBackend`; optionally listens
 * to `NexusStore` `sourceEpoch` changes when `ui` is supplied.
 */
export function createLegacyJobsAdapter(
  backend: LoopsBackend,
  ui?: NexusUi,
): JobsAdapter {
  return {
    async readJobs(scope: JobsScope): Promise<JobsReadResult> {
      const normalized = normalizeScope(scope);
      const args = normalized.projectId
        ? {
            project: normalized.projectId,
            targets: normalized.targets ?? [],
            ...(normalized.gatewayUrl ? { gatewayUrl: normalized.gatewayUrl } : {}),
          }
        : {};
      const data = await backend.invoke<LoopsList>("loops_list", args);
      if (!isValidLoopsList(data)) {
        throw new Error("Invalid loops list");
      }
      return { data };
    },
    subscribeInvalidation(listener: () => void) {
      const unsubLoops = subscribeLoopsChanged(() => {
        if (typeof document === "undefined" || document.visibilityState !== "hidden") {
          listener();
        }
      });
      const onVisible = () => {
        if (typeof document !== "undefined" && document.visibilityState !== "hidden") {
          listener();
        }
      };
      if (typeof document !== "undefined") {
        document.addEventListener("visibilitychange", onVisible);
      }
      let unsubEpoch = () => {};
      if (typeof ui?.store?.subscribe === "function") {
        let lastEpoch = ui.store.getSnapshot?.().sourceEpoch;
        unsubEpoch = ui.store.subscribe(() => {
          const nextEpoch = ui.store.getSnapshot?.().sourceEpoch;
          if (nextEpoch !== lastEpoch) {
            lastEpoch = nextEpoch;
            listener();
          }
        });
      }
      return () => {
        unsubLoops();
        unsubEpoch();
        if (typeof document !== "undefined") {
          document.removeEventListener("visibilitychange", onVisible);
        }
      };
    },
  };
}

type InternalEntry = {
  scope: JobsScope;
  snapshot: JobsEntrySnapshot;
  failed: boolean;
  needsOpenRefresh: boolean;
  inFlight: Promise<void> | null;
  pendingRescan: boolean;
  generation: number;
  listeners: Set<() => void>;
};

export class JobsStore {
  private readonly adapter: JobsAdapter;
  private readonly entries = new Map<string, InternalEntry>();
  private unsubscribeInvalidation: (() => void) | null = null;

  constructor(adapter: JobsAdapter) {
    this.adapter = adapter;
  }

  private getOrCreate(key: string, scope: JobsScope): InternalEntry {
    let entry = this.entries.get(key);
    if (!entry) {
      entry = {
        scope: normalizeScope(scope),
        snapshot: IDLE_SNAPSHOT,
        failed: false,
        needsOpenRefresh: false,
        inFlight: null,
        pendingRescan: false,
        generation: 0,
        listeners: new Set(),
      };
      this.entries.set(key, entry);
    } else {
      entry.scope = normalizeScope(scope);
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

  getSnapshot(scope: JobsScope): JobsEntrySnapshot {
    const key = jobsScopeKey(scope);
    return this.entries.get(key)?.snapshot ?? IDLE_SNAPSHOT;
  }

  subscribe(scope: JobsScope, listener: () => void): () => void {
    const key = jobsScopeKey(scope);
    const entry = this.getOrCreate(key, scope);
    entry.listeners.add(listener);
    this.attachInvalidation();
    return () => {
      entry.listeners.delete(listener);
      if (entry.listeners.size === 0 && entry.snapshot.status !== "idle") {
        entry.needsOpenRefresh = true;
      }
    };
  }

  /**
   * Ensures jobs for `scope` are loaded or refreshed on reopen while keeping
   * previous rows standing until the new reading arrives. Simultaneously
   * mounted viewers share ONE read. A failed read retries on the next open.
   */
  ensureLoaded(scope: JobsScope): void {
    this.attachInvalidation();
    const key = jobsScopeKey(scope);
    const entry = this.getOrCreate(key, scope);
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
    this.refresh(entry);
  }

  /** Forces an immediate reload for one scope or all active scopes. */
  invalidate(scope?: JobsScope): void {
    const targets = scope
      ? (() => {
          const entry = this.entries.get(jobsScopeKey(scope));
          return entry ? [entry] : [];
        })()
      : [...this.entries.values()];

    for (const entry of targets) {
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
      this.refresh(entry);
    }
  }

  private refresh(entry: InternalEntry): void {
    const gen = ++entry.generation;
    entry.pendingRescan = false;
    if (entry.snapshot.status === "idle") {
      this.commit(entry, {
        status: "loading",
        loops: EMPTY_LOOPS,
        candidates: EMPTY_CANDIDATES,
        companionReady: null,
        scheduler: null,
        observedAt: null,
        error: null,
      });
    }
    const run = this.adapter
      .readJobs(entry.scope)
      .then(({ data }) => {
        if (gen !== entry.generation) return;
        entry.inFlight = null;
        entry.failed = false;
        this.commit(entry, {
          status: "ready",
          loops: data.loops,
          candidates: data.candidates,
          companionReady: data.companion_ready,
          scheduler: data.scheduler,
          observedAt: Date.now(),
          error: null,
        });
        if (entry.pendingRescan && entry.listeners.size > 0) {
          entry.pendingRescan = false;
          this.refresh(entry);
        }
      })
      .catch(() => {
        if (gen !== entry.generation) return;
        entry.inFlight = null;
        entry.failed = true;
        if (entry.snapshot.status === "ready") {
          this.commit(entry, {
            status: "ready",
            loops: entry.snapshot.loops,
            candidates: entry.snapshot.candidates,
            companionReady: entry.snapshot.companionReady,
            scheduler: entry.snapshot.scheduler,
            observedAt: entry.snapshot.observedAt,
            error: "Could not refresh jobs from this machine.",
          });
        } else {
          this.commit(entry, {
            status: "unavailable",
            loops: EMPTY_LOOPS,
            candidates: EMPTY_CANDIDATES,
            companionReady: null,
            scheduler: null,
            observedAt: null,
            error: "Could not refresh jobs from this machine.",
          });
        }
        if (entry.pendingRescan && entry.listeners.size > 0) {
          entry.pendingRescan = false;
          this.refresh(entry);
        }
      });
    entry.inFlight = run;
  }

  private commit(
    entry: InternalEntry,
    next: Omit<JobsEntrySnapshot, "revision">,
  ): void {
    entry.snapshot = {
      ...next,
      revision: entry.snapshot.revision + 1,
    };
    for (const listener of [...entry.listeners]) listener();
  }
}

const storesByBackend = new WeakMap<LoopsBackend, JobsStore>();

export function getJobsStore(backend: LoopsBackend, ui?: NexusUi): JobsStore {
  let store = storesByBackend.get(backend);
  if (!store) {
    store = new JobsStore(createLegacyJobsAdapter(backend, ui));
    storesByBackend.set(backend, store);
  }
  return store;
}

export function setJobsStoreForTest(
  backend: LoopsBackend,
  store: JobsStore | null,
): void {
  const prev = storesByBackend.get(backend);
  if (prev && prev !== store) prev.dispose();
  if (store) storesByBackend.set(backend, store);
  else storesByBackend.delete(backend);
}

export function useJobsFact(
  backend: LoopsBackend,
  scope: JobsScope,
  options?: { ui?: NexusUi; enabled?: boolean },
): JobsEntrySnapshot & { retry: () => void } {
  const enabled = options?.enabled ?? true;
  const store = getJobsStore(backend, options?.ui);
  const key = jobsScopeKey(scope);

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!enabled) return () => {};
      return store.subscribe(scope, onStoreChange);
    },
    // `key` fully captures scope identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [store, key, enabled],
  );

  const getSnapshot = useCallback(
    () => (enabled ? store.getSnapshot(scope) : IDLE_SNAPSHOT),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [store, key, enabled],
  );

  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  useEffect(() => {
    if (!enabled) return;
    store.ensureLoaded(scope);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store, key, enabled]);

  const retry = useCallback(() => {
    store.invalidate(scope);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store, key]);

  return { ...snapshot, retry };
}
