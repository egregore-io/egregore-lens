/**
 * Per-kind store for an agent's ended/earlier sessions, keyed by agent ID.
 *
 * Shared across the Agent Page and any session picker so multiple mounted views
 * for the same agent share ONE read and ONE state snapshot. Filled by a single
 * named adapter (`createLegacyAgentSessionsHistoryAdapter`) over the `runtimes`
 * backend command (`endedForAgent`), renewed strictly by invalidation events and
 * `NexusStore` `sourceEpoch` — never by reopening a view. A failed read retries
 * once on a subsequent open.
 *
 * Bridge seam: replace `createLegacyAgentSessionsHistoryAdapter` once the local
 * Nexus -> Lens bridge streams ended session summaries.
 */

import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import type { NexusRuntime } from "./model";
import type { NexusUi } from "./runtime";

export const AGENT_SESSIONS_HISTORY_CHANGED =
  "lens:nexus-agent-sessions-history-changed";

export type EndedAgentSession = NexusRuntime & { runtimeId: string };

export type AgentSessionsHistoryReadResult = Readonly<{
  sessions: readonly EndedAgentSession[];
  gatewayUrl: string | null;
  readFailed?: boolean;
}>;

export type AgentSessionsHistoryAdapter = Readonly<{
  readEndedSessions: (
    agentId: string,
    currentSessionId: string | null,
  ) => Promise<AgentSessionsHistoryReadResult>;
  subscribeInvalidation: (listener: (agentId?: string) => void) => () => void;
}>;

export type AgentSessionsHistorySnapshot = Readonly<{
  status: "idle" | "loading" | "ready" | "unavailable";
  sessions: readonly EndedAgentSession[];
  gatewayUrl: string | null;
  revision: number;
}>;

const EMPTY_SESSIONS: readonly EndedAgentSession[] = [];

const IDLE_SNAPSHOT: AgentSessionsHistorySnapshot = {
  status: "idle",
  sessions: EMPTY_SESSIONS,
  gatewayUrl: null,
  revision: 0,
};

const UNAVAILABLE_SNAPSHOT: AgentSessionsHistorySnapshot = {
  status: "unavailable",
  sessions: EMPTY_SESSIONS,
  gatewayUrl: null,
  revision: 0,
};

export function createLegacyAgentSessionsHistoryAdapter(
  ui: NexusUi,
): AgentSessionsHistoryAdapter {
  return {
    async readEndedSessions(agentId, currentSessionId) {
      const storeSnap =
        typeof ui.store?.getSnapshot === "function"
          ? ui.store.getSnapshot()
          : null;
      const gatewayUrl =
        storeSnap?.status?.connected && !storeSnap.gatewayOffline
          ? storeSnap.status.gatewayUrl ?? null
          : null;
      const invoke = ui.ctx?.backend?.invoke;
      const hasBridgeRead = typeof ui.readAgentRuntimes === "function";
      if (!agentId || !gatewayUrl || (!hasBridgeRead && typeof invoke !== "function")) {
        return { sessions: EMPTY_SESSIONS, gatewayUrl, readFailed: true };
      }
      try {
        const page = hasBridgeRead
          ? await ui.readAgentRuntimes({
              agentId,
              includeStopped: true,
              expectedGatewayUrl: gatewayUrl,
            })
          : await invoke!<{ runtimes?: NexusRuntime[] }>(
              "runtimes",
              { endedForAgent: agentId, expectedGatewayUrl: gatewayUrl },
              { read: true },
            );
        if (!Array.isArray(page?.runtimes)) {
          return { sessions: EMPTY_SESSIONS, gatewayUrl, readFailed: true };
        }
        const sessions = page.runtimes
          .filter(
            (r): r is EndedAgentSession =>
              Boolean(r.runtimeId) &&
              r.agentId === agentId &&
              r.runtimeId !== currentSessionId &&
              (r.active === false || Boolean(r.stoppedAt)),
          )
          .sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
        return { sessions, gatewayUrl, readFailed: false };
      } catch {
        return { sessions: EMPTY_SESSIONS, gatewayUrl, readFailed: true };
      }
    },

    subscribeInvalidation(listener) {
      const onChanged = (event: Event) => {
        const detail = (event as CustomEvent<{ agentId?: string }>).detail;
        listener(detail?.agentId);
      };
      if (typeof window !== "undefined") {
        window.addEventListener(AGENT_SESSIONS_HISTORY_CHANGED, onChanged);
      }

      let lastSourceEpoch =
        typeof ui.store?.getSnapshot === "function"
          ? ui.store.getSnapshot().sourceEpoch
          : undefined;
      const offStore =
        typeof ui.store?.subscribe === "function"
          ? ui.store.subscribe(() => {
              const nextEpoch = ui.store.getSnapshot().sourceEpoch;
              if (nextEpoch !== lastSourceEpoch) {
                lastSourceEpoch = nextEpoch;
                listener(undefined);
              }
            })
          : () => {};

      return () => {
        if (typeof window !== "undefined") {
          window.removeEventListener(AGENT_SESSIONS_HISTORY_CHANGED, onChanged);
        }
        offStore();
      };
    },
  };
}

type InternalEntry = {
  snapshot: AgentSessionsHistorySnapshot;
  currentSessionId: string | null;
  inFlight: Promise<void> | null;
  generation: number;
  failed: boolean;
  listeners: Set<() => void>;
};

export class AgentSessionsHistoryStore {
  private readonly entries = new Map<string, InternalEntry>();
  private readonly unsubInvalidation: () => void;

  constructor(private readonly adapter: AgentSessionsHistoryAdapter) {
    this.unsubInvalidation = adapter.subscribeInvalidation((agentId) => {
      this.invalidate(agentId);
    });
  }

  dispose(): void {
    this.unsubInvalidation();
    this.entries.clear();
  }

  private ensureEntry(agentId: string): InternalEntry {
    let entry = this.entries.get(agentId);
    if (!entry) {
      entry = {
        snapshot: IDLE_SNAPSHOT,
        currentSessionId: null,
        inFlight: null,
        generation: 0,
        failed: false,
        listeners: new Set(),
      };
      this.entries.set(agentId, entry);
    }
    return entry;
  }

  private emit(entry: InternalEntry): void {
    for (const listener of [...entry.listeners]) listener();
  }

  subscribe(agentId: string, listener: () => void): () => void {
    const entry = this.ensureEntry(agentId);
    entry.listeners.add(listener);
    return () => {
      entry.listeners.delete(listener);
    };
  }

  getSnapshot(agentId: string): AgentSessionsHistorySnapshot {
    return this.entries.get(agentId)?.snapshot ?? IDLE_SNAPSHOT;
  }

  ensureLoaded(agentId: string, currentSessionId: string | null): void {
    const entry = this.ensureEntry(agentId);
    const sessionChanged =
      entry.currentSessionId !== null &&
      currentSessionId !== null &&
      entry.currentSessionId !== currentSessionId;
    entry.currentSessionId = currentSessionId;

    if (entry.inFlight && !sessionChanged) return;
    if (entry.snapshot.status === "ready" && !entry.failed && !sessionChanged) return;
    if (entry.snapshot.status === "loading" && !sessionChanged) return;
    void this.fetch(agentId, currentSessionId);
  }

  invalidate(agentId?: string): void {
    const targets = agentId
      ? [agentId].filter((id) => this.entries.has(id))
      : [...this.entries.keys()];
    for (const id of targets) {
      const entry = this.entries.get(id);
      if (!entry) continue;
      entry.generation += 1;
      entry.inFlight = null;
      if (entry.listeners.size > 0) {
        void this.fetch(id, entry.currentSessionId);
      } else {
        entry.failed = false;
        entry.snapshot = IDLE_SNAPSHOT;
      }
    }
  }

  private fetch(agentId: string, currentSessionId: string | null): Promise<void> {
    const entry = this.ensureEntry(agentId);
    const gen = ++entry.generation;
    if (entry.snapshot.status === "idle") {
      entry.snapshot = {
        status: "loading",
        sessions: EMPTY_SESSIONS,
        gatewayUrl: null,
        revision: entry.snapshot.revision + 1,
      };
      this.emit(entry);
    }
    const task = this.adapter
      .readEndedSessions(agentId, currentSessionId)
      .then((result) => {
        if (entry.generation !== gen) return;
        entry.inFlight = null;
        entry.failed = Boolean(result.readFailed);
        entry.snapshot = {
          status: result.readFailed ? "unavailable" : "ready",
          sessions: result.readFailed ? EMPTY_SESSIONS : result.sessions,
          gatewayUrl: result.gatewayUrl,
          revision: entry.snapshot.revision + 1,
        };
        this.emit(entry);
      })
      .catch(() => {
        if (entry.generation !== gen) return;
        entry.inFlight = null;
        entry.failed = true;
        entry.snapshot = {
          status: "unavailable",
          sessions: EMPTY_SESSIONS,
          gatewayUrl: null,
          revision: entry.snapshot.revision + 1,
        };
        this.emit(entry);
      });
    entry.inFlight = task;
    return task;
  }
}

const storesByUi = new WeakMap<NexusUi, AgentSessionsHistoryStore>();
const testStoresByUi = new WeakMap<NexusUi, AgentSessionsHistoryStore>();

export function setAgentSessionsHistoryStoreForTest(
  ui: NexusUi,
  store: AgentSessionsHistoryStore | null,
): void {
  const prev = testStoresByUi.get(ui);
  if (prev && prev !== store) prev.dispose();
  if (store) testStoresByUi.set(ui, store);
  else testStoresByUi.delete(ui);
}

export function getAgentSessionsHistoryStore(
  ui: NexusUi,
): AgentSessionsHistoryStore {
  const override = testStoresByUi.get(ui);
  if (override) return override;
  let store = storesByUi.get(ui);
  if (!store) {
    store = new AgentSessionsHistoryStore(
      createLegacyAgentSessionsHistoryAdapter(ui),
    );
    storesByUi.set(ui, store);
  }
  return store;
}

const NOOP_SUBSCRIBE = () => () => {};

export function useAgentSessionsHistoryFact(
  ui: NexusUi,
  options: Readonly<{
    agentId: string | null;
    currentSessionId: string | null;
    remote?: boolean;
    enabled?: boolean;
  }>,
): AgentSessionsHistorySnapshot {
  const enabled =
    options.enabled !== false && Boolean(options.agentId) && !options.remote;
  const store = useMemo(
    () => (enabled ? getAgentSessionsHistoryStore(ui) : null),
    [ui, enabled],
  );
  const agentId = options.agentId;

  const subscribe = useCallback(
    (listener: () => void) =>
      store && agentId ? store.subscribe(agentId, listener) : NOOP_SUBSCRIBE(),
    [store, agentId],
  );
  const read = useCallback(
    () => (store && agentId ? store.getSnapshot(agentId) : UNAVAILABLE_SNAPSHOT),
    [store, agentId],
  );

  const snapshot = useSyncExternalStore(subscribe, read, read);

  useEffect(() => {
    if (!store || !agentId) return;
    store.ensureLoaded(agentId, options.currentSessionId);
  }, [store, agentId, options.currentSessionId]);

  return snapshot;
}
