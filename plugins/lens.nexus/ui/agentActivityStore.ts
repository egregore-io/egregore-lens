/**
 * Per-kind store for an agent's 42-hour message activity history, keyed by agent ID.
 *
 * Shared across the Agents page (List sparklines), Agent page, and Agent Brief
 * so multiple mounted views for the same agent share ONE read and ONE state
 * snapshot. Filled by a single named adapter (`createLegacyAgentActivityAdapter`)
 * over `agent_activity_history`, renewed only by invalidation and `NexusStore`
 * `sourceEpoch` events — never by reopening a view. A failed read retries once
 * on a subsequent open.
 *
 * Bridge seam: replace `createLegacyAgentActivityAdapter` once the local
 * Nexus -> Lens bridge streams agent activity buckets.
 */

import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import {
  ACTIVITY_BUCKETS,
  type AgentActivityHistory,
  type AgentActivityPoint,
} from "./components/AgentActivityBars";
import type { NexusUi } from "./runtime";

export type AgentActivityReadResult = Readonly<{
  available: boolean;
  points: readonly AgentActivityPoint[];
}>;

export type AgentActivityAdapter = Readonly<{
  readActivity: (agentId: string) => Promise<AgentActivityReadResult>;
  subscribeInvalidation: (listener: (agentId?: string) => void) => () => void;
}>;

export type AgentActivityEntrySnapshot = Readonly<{
  status: "idle" | "loading" | "ready" | "unavailable";
  points: readonly AgentActivityPoint[];
  observedAt: number | null;
  revision: number;
}>;

const EMPTY_POINTS: readonly AgentActivityPoint[] = [];

const IDLE_SNAPSHOT: AgentActivityEntrySnapshot = {
  status: "idle",
  points: EMPTY_POINTS,
  observedAt: null,
  revision: 0,
};

const UNAVAILABLE_SNAPSHOT: AgentActivityEntrySnapshot = {
  status: "unavailable",
  points: EMPTY_POINTS,
  observedAt: null,
  revision: 0,
};

function isValidHistory(
  value: unknown,
): value is Extract<AgentActivityHistory, { available: true }> {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (
    record.available === true &&
    Array.isArray(record.points) &&
    record.points.every(
      (point) =>
        point &&
        typeof point === "object" &&
        typeof (point as AgentActivityPoint).start === "string" &&
        Number.isFinite((point as AgentActivityPoint).count) &&
        (point as AgentActivityPoint).count >= 0,
    )
  );
}

/**
 * Named legacy adapter over today's `agent_activity_history` command.
 * One instance per `NexusUi`; renewed by `NexusStore` `sourceEpoch` changes.
 */
export function createLegacyAgentActivityAdapter(ui: NexusUi): AgentActivityAdapter {
  return {
    async readActivity(agentId: string): Promise<AgentActivityReadResult> {
      const result =
        typeof ui.readAgentActivityHistory === "function"
          ? await ui.readAgentActivityHistory({
              agentId,
              buckets: ACTIVITY_BUCKETS,
              bucket: "1h",
            })
          : typeof ui.ctx?.backend?.invoke === "function"
            ? await ui.ctx.backend.invoke<AgentActivityHistory>("agent_activity_history", {
                agentId,
                buckets: ACTIVITY_BUCKETS,
                bucket: "1h",
              })
            : ({ available: false } as AgentActivityHistory);
      if (!isValidHistory(result) || result.points.length === 0) {
        return { available: false, points: EMPTY_POINTS };
      }
      return { available: true, points: result.points };
    },
    subscribeInvalidation(listener: (agentId?: string) => void) {
      if (typeof ui.store?.subscribe !== "function") return () => {};
      let lastEpoch = ui.store.getSnapshot?.().sourceEpoch;
      return ui.store.subscribe(() => {
        const nextEpoch = ui.store.getSnapshot?.().sourceEpoch;
        if (nextEpoch !== lastEpoch) {
          lastEpoch = nextEpoch;
          listener();
        }
      });
    },
  };
}

type InternalEntry = {
  snapshot: AgentActivityEntrySnapshot;
  failed: boolean;
  needsOpenRefresh: boolean;
  inFlight: Promise<void> | null;
  generation: number;
  listeners: Set<() => void>;
};

export class AgentActivityStore {
  private readonly adapter: AgentActivityAdapter;
  private readonly entries = new Map<string, InternalEntry>();
  private unsubscribeInvalidation: (() => void) | null = null;

  constructor(adapter: AgentActivityAdapter) {
    this.adapter = adapter;
  }

  private getOrCreate(agentId: string): InternalEntry {
    let entry = this.entries.get(agentId);
    if (!entry) {
      entry = {
        snapshot: IDLE_SNAPSHOT,
        failed: false,
        needsOpenRefresh: false,
        inFlight: null,
        generation: 0,
        listeners: new Set(),
      };
      this.entries.set(agentId, entry);
    }
    return entry;
  }

  private attachInvalidation(): void {
    if (this.unsubscribeInvalidation) return;
    this.unsubscribeInvalidation = this.adapter.subscribeInvalidation((agentId) => {
      this.handleInvalidation(agentId);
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

  getSnapshot(agentId: string): AgentActivityEntrySnapshot {
    return this.entries.get(agentId)?.snapshot ?? IDLE_SNAPSHOT;
  }

  subscribe(agentId: string, listener: () => void): () => void {
    const entry = this.getOrCreate(agentId);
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
   * Ensures 42h activity for `agentId` is fresh when the first viewer opens
   * (keeping previous points standing until the new reading arrives), while
   * sharing ONE read across all simultaneously mounted viewers. A failed read
   * retries once on the next open. No timers.
   */
  ensureLoaded(agentId: string): void {
    this.attachInvalidation();
    const entry = this.getOrCreate(agentId);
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
    this.refresh(agentId, entry);
  }

  private handleInvalidation(changedAgentId?: string): void {
    const targets: Array<[string, InternalEntry]> = changedAgentId
      ? (() => {
          const entry = this.entries.get(changedAgentId);
          return entry ? [[changedAgentId, entry]] : [];
        })()
      : [...this.entries.entries()];

    for (const [agentId, entry] of targets) {
      entry.failed = false;
      if (entry.listeners.size === 0) {
        entry.generation += 1;
        entry.inFlight = null;
        entry.needsOpenRefresh = true;
        continue;
      }
      entry.needsOpenRefresh = false;
      this.refresh(agentId, entry);
    }
  }

  private refresh(agentId: string, entry: InternalEntry): void {
    const gen = ++entry.generation;
    if (entry.snapshot.status === "idle") {
      this.commit(entry, {
        status: "loading",
        points: EMPTY_POINTS,
        observedAt: null,
      });
    }
    const run = this.adapter
      .readActivity(agentId)
      .then((result) => {
        if (gen !== entry.generation) return;
        entry.inFlight = null;
        entry.failed = false;
        if (!result.available || result.points.length === 0) {
          this.commit(entry, {
            status: "unavailable",
            points: EMPTY_POINTS,
            observedAt: null,
          });
          return;
        }
        this.commit(entry, {
          status: "ready",
          points: result.points,
          observedAt: Date.now(),
        });
      })
      .catch(() => {
        if (gen !== entry.generation) return;
        entry.inFlight = null;
        entry.failed = true;
        if (entry.snapshot.status === "ready") return;
        this.commit(entry, {
          status: "unavailable",
          points: EMPTY_POINTS,
          observedAt: null,
        });
      });
    entry.inFlight = run;
  }

  private commit(
    entry: InternalEntry,
    next: Pick<AgentActivityEntrySnapshot, "status" | "points" | "observedAt">,
  ): void {
    entry.snapshot = {
      status: next.status,
      points: next.points,
      observedAt: next.observedAt,
      revision: entry.snapshot.revision + 1,
    };
    for (const listener of [...entry.listeners]) listener();
  }
}

const storesByUi = new WeakMap<NexusUi, AgentActivityStore>();
const NOOP_UNSUB = () => {};

export function getAgentActivityStore(ui: NexusUi): AgentActivityStore {
  let store = storesByUi.get(ui);
  if (!store) {
    store = new AgentActivityStore(createLegacyAgentActivityAdapter(ui));
    storesByUi.set(ui, store);
  }
  return store;
}

export function setAgentActivityStoreForTest(
  ui: NexusUi,
  store: AgentActivityStore | null,
): void {
  const prev = storesByUi.get(ui);
  if (prev && prev !== store) prev.dispose();
  if (store) storesByUi.set(ui, store);
  else storesByUi.delete(ui);
}

export function useAgentActivityFact(
  ui: NexusUi,
  agentId: string | null | undefined,
  options?: { remote?: boolean; enabled?: boolean },
): AgentActivityEntrySnapshot {
  const enabled = options?.enabled !== false;
  const scopedAgentId = enabled && !options?.remote ? agentId?.trim() || null : null;
  const store = useMemo(() => getAgentActivityStore(ui), [ui]);

  const subscribe = useCallback(
    (listener: () => void) =>
      scopedAgentId ? store.subscribe(scopedAgentId, listener) : NOOP_UNSUB,
    [store, scopedAgentId],
  );
  const readSnapshot = useCallback(
    () => (scopedAgentId ? store.getSnapshot(scopedAgentId) : UNAVAILABLE_SNAPSHOT),
    [store, scopedAgentId],
  );

  const snapshot = useSyncExternalStore(
    subscribe,
    readSnapshot,
    () => (scopedAgentId ? IDLE_SNAPSHOT : UNAVAILABLE_SNAPSHOT),
  );

  useEffect(() => {
    if (!scopedAgentId) return;
    store.ensureLoaded(scopedAgentId);
  }, [store, scopedAgentId]);

  return snapshot;
}
