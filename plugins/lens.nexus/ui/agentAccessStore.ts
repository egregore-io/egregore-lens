/**
 * Per-kind store for an agent's harness-enforced access summary (approval mode,
 * readable/writable folders, network/web, hooks, harness plugins, allow/deny rules),
 * keyed by agent ID.
 *
 * Shared across the Agent Page and Agent Brief so multiple mounted views for the
 * same agent share ONE read and ONE snapshot. Filled by a single named adapter
 * (`createLegacyAgentAccessAdapter`) over `readAccessSummary`, renewed strictly
 * by invalidation events and `NexusStore` `sourceEpoch` — never by reopening a view.
 * A failed read retries once on a subsequent open.
 *
 * Bridge seam: replace `createLegacyAgentAccessAdapter` once the local
 * Nexus -> Lens bridge streams agent access summaries.
 */

import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { useRoleAgentDriver, type RoleAgentDriver } from "@/stores/roles";
import {
  fallbackAccessSummary,
  readAccessSummary,
  type AccessSummary,
} from "./agentProfileModel";
import type { NexusUi } from "./runtime";

export const AGENT_ACCESS_CHANGED = "lens:nexus-agent-access-changed";

export type AgentAccessReadRequest = Readonly<{
  agentId: string;
  harness: string;
  cwd: string | null;
}>;

export type AgentAccessReadResult = Readonly<{
  access: AccessSummary;
  readFailed?: boolean;
}>;

export type AgentAccessAdapter = Readonly<{
  readAccess: (request: AgentAccessReadRequest) => Promise<AgentAccessReadResult>;
  subscribeInvalidation: (listener: (agentId?: string) => void) => () => void;
}>;

export type AgentAccessEntrySnapshot = Readonly<{
  status: "idle" | "loading" | "ready" | "unavailable";
  access: AccessSummary | null;
  revision: number;
}>;

const IDLE_SNAPSHOT: AgentAccessEntrySnapshot = {
  status: "idle",
  access: null,
  revision: 0,
};

const UNAVAILABLE_SNAPSHOT: AgentAccessEntrySnapshot = {
  status: "unavailable",
  access: null,
  revision: 0,
};

export function createLegacyAgentAccessAdapter(
  ui: NexusUi,
  driver: RoleAgentDriver | null,
): AgentAccessAdapter {
  return {
    async readAccess(request) {
      if (!request.agentId) {
        return {
          access: fallbackAccessSummary({ cwd: request.cwd }),
          readFailed: !driver,
        };
      }
      const effectiveDriver =
        driver ??
        (typeof ui.readAgentAccessSummary === "function" && ui.isLocalBridgeAgentOpsReadReady?.()
          ? ({
              readAgentAccessSummary: (args: Parameters<NonNullable<RoleAgentDriver["readAgentAccessSummary"]>>[0]) =>
                ui.readAgentAccessSummary(args),
            } as unknown as RoleAgentDriver)
          : null);
      if (!effectiveDriver) {
        return {
          access: fallbackAccessSummary({ cwd: request.cwd }),
          readFailed: true,
        };
      }
      try {
        const access = await readAccessSummary(
          effectiveDriver,
          { agentId: request.agentId, harness: request.harness, cwd: request.cwd },
          { cwd: request.cwd },
        );
        return { access, readFailed: false };
      } catch {
        return {
          access: fallbackAccessSummary({ cwd: request.cwd }),
          readFailed: true,
        };
      }
    },

    subscribeInvalidation(listener) {
      const onChanged = (event: Event) => {
        const detail = (event as CustomEvent<{ agentId?: string }>).detail;
        listener(detail?.agentId);
      };
      if (typeof window !== "undefined") {
        window.addEventListener(AGENT_ACCESS_CHANGED, onChanged);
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
          window.removeEventListener(AGENT_ACCESS_CHANGED, onChanged);
        }
        offStore();
      };
    },
  };
}

type InternalEntry = {
  snapshot: AgentAccessEntrySnapshot;
  request: AgentAccessReadRequest | null;
  signature: string | null;
  inFlight: Promise<void> | null;
  generation: number;
  failed: boolean;
  listeners: Set<() => void>;
};

export class AgentAccessStore {
  private readonly entries = new Map<string, InternalEntry>();
  private readonly unsubInvalidation: () => void;

  constructor(private readonly adapter: AgentAccessAdapter) {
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
        request: null,
        signature: null,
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

  getSnapshot(agentId: string): AgentAccessEntrySnapshot {
    return this.entries.get(agentId)?.snapshot ?? IDLE_SNAPSHOT;
  }

  ensureLoaded(request: AgentAccessReadRequest): void {
    const entry = this.ensureEntry(request.agentId);
    const sig = `${request.harness}|${request.cwd ?? ""}`;
    const changed = entry.signature !== null && entry.signature !== sig;
    entry.request = request;
    entry.signature = sig;

    if (entry.inFlight && !changed) return;
    if (entry.snapshot.status === "ready" && !entry.failed && !changed) return;
    if (entry.snapshot.status === "loading" && !changed) return;
    void this.fetch(request.agentId, request);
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
      if (entry.listeners.size > 0 && entry.request) {
        void this.fetch(id, entry.request);
      } else {
        entry.failed = false;
        entry.snapshot = IDLE_SNAPSHOT;
      }
    }
  }

  private fetch(agentId: string, request: AgentAccessReadRequest): Promise<void> {
    const entry = this.ensureEntry(agentId);
    const gen = ++entry.generation;
    if (entry.snapshot.status === "idle") {
      entry.snapshot = {
        status: "loading",
        access: null,
        revision: entry.snapshot.revision + 1,
      };
      this.emit(entry);
    }
    const task = this.adapter
      .readAccess(request)
      .then((result) => {
        if (entry.generation !== gen) return;
        entry.inFlight = null;
        entry.failed = Boolean(result.readFailed);
        entry.snapshot = {
          status: result.readFailed ? "unavailable" : "ready",
          access: result.access,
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
          access: entry.snapshot.access ?? fallbackAccessSummary({ cwd: request.cwd }),
          revision: entry.snapshot.revision + 1,
        };
        this.emit(entry);
      });
    entry.inFlight = task;
    return task;
  }
}

const storesByUi = new WeakMap<NexusUi, WeakMap<object, AgentAccessStore>>();
const testStoresByUi = new WeakMap<NexusUi, AgentAccessStore>();
const NULL_DRIVER_KEY = {};

export function setAgentAccessStoreForTest(
  ui: NexusUi,
  store: AgentAccessStore | null,
): void {
  const prev = testStoresByUi.get(ui);
  if (prev && prev !== store) prev.dispose();
  if (store) testStoresByUi.set(ui, store);
  else testStoresByUi.delete(ui);
}

export function getAgentAccessStore(
  ui: NexusUi,
  driver: RoleAgentDriver | null,
): AgentAccessStore {
  const override = testStoresByUi.get(ui);
  if (override) return override;
  let byDriver = storesByUi.get(ui);
  if (!byDriver) {
    byDriver = new WeakMap();
    storesByUi.set(ui, byDriver);
  }
  const key = (driver as object | null) ?? NULL_DRIVER_KEY;
  let store = byDriver.get(key);
  if (!store) {
    store = new AgentAccessStore(createLegacyAgentAccessAdapter(ui, driver));
    byDriver.set(key, store);
  }
  return store;
}

const NOOP_SUBSCRIBE = () => () => {};

export function useAgentAccessFact(
  ui: NexusUi,
  request: Readonly<{
    agentId: string | null;
    harness: string;
    cwd: string | null;
    remote?: boolean;
    enabled?: boolean;
  }>,
): AgentAccessEntrySnapshot {
  const driver = useRoleAgentDriver();
  const enabled = request.enabled !== false && Boolean(request.agentId) && !request.remote;
  const store = useMemo(
    () => (enabled ? getAgentAccessStore(ui, driver) : null),
    [ui, driver, enabled],
  );
  const agentId = request.agentId;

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
    store.ensureLoaded({
      agentId,
      harness: request.harness,
      cwd: request.cwd,
    });
  }, [store, agentId, request.harness, request.cwd]);

  return snapshot;
}
