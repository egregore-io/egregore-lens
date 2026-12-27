/**
 * Per-kind store for machine/agent RAM usage, restart history, and RAM limits.
 *
 * Shared across the Agents page (RAM overview + Harness pull-over), Harness
 * page, Agent page, and Settings > Nexus so multiple mounted views share ONE
 * read and ONE state snapshot. Filled by a single named adapter
 * (`createLegacyAgentRamAdapter`) over `admin_memory_usage` and
 * `agent_memory_settings_get`/`_set`, renewed strictly by invalidation and
 * `NexusStore` `sourceEpoch` events — never by reopening a view. A failed read
 * retries once on a subsequent open.
 *
 * Bridge seam: replace `createLegacyAgentRamAdapter` once the local
 * Nexus -> Lens bridge streams RAM usage and memory limit updates.
 */

import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { AdminMemory } from "./components/AdminMemory";
import type {
  AgentMemorySettingsResponse,
  AgentMemorySettingsUpdate,
} from "./memorySettingsApi";
import type { NexusUi } from "./runtime";

export const AGENT_RAM_CHANGED = "lens:nexus-agent-ram-changed";

export type AgentRamReadResult = Readonly<{
  usage: AdminMemory | null;
  settings: AgentMemorySettingsResponse | null;
  readFailed?: boolean;
}>;

export type AgentRamAdapter = Readonly<{
  readRam: () => Promise<AgentRamReadResult>;
  saveSettings?: (update: AgentMemorySettingsUpdate) => Promise<AgentMemorySettingsResponse>;
  subscribeInvalidation: (listener: () => void) => () => void;
}>;

export type AgentRamStoreSnapshot = Readonly<{
  status: "idle" | "loading" | "ready" | "unavailable";
  usage: AdminMemory | null;
  settings: AgentMemorySettingsResponse | null;
  observedAt: number | null;
  revision: number;
}>;

const INITIAL_SNAPSHOT: AgentRamStoreSnapshot = {
  status: "idle",
  usage: null,
  settings: null,
  observedAt: null,
  revision: 0,
};

function isAdminMemory(value: unknown): value is AdminMemory {
  if (!value || typeof value !== "object") return false;
  const v = value as Partial<AdminMemory>;
  return (
    v.available === true &&
    Boolean(v.machine) &&
    Number.isFinite(v.machine?.currentBytes) &&
    Array.isArray(v.machine?.history) &&
    Array.isArray(v.agents) &&
    Array.isArray(v.restarts)
  );
}

function isMemorySettings(value: unknown): value is AgentMemorySettingsResponse {
  if (!value || typeof value !== "object") return false;
  const v = value as Partial<AgentMemorySettingsResponse>;
  return Boolean(v.defaults && v.global && v.harnesses && v.agents);
}

/**
 * Named legacy adapter over today's `admin_memory_usage` and
 * `agent_memory_settings_get` / `agent_memory_settings_set` commands.
 */
export function createLegacyAgentRamAdapter(ui: NexusUi): AgentRamAdapter {
  return {
    async readRam(): Promise<AgentRamReadResult> {
      const invoke = ui.ctx?.backend?.invoke;
      const snap = ui.store?.getSnapshot?.();
      const offline = Boolean(snap?.gatewayOffline || snap?.status?.connected === false);
      if (typeof invoke !== "function" || offline) {
        return { usage: null, settings: null, readFailed: false };
      }
      let readFailed = false;
      const [usageResult, settingsResult] = await Promise.all([
        invoke<unknown>("admin_memory_usage", { windowHours: 24 }).catch(() => {
          readFailed = true;
          return null;
        }),
        invoke<unknown>("agent_memory_settings_get", {}).catch(() => {
          readFailed = true;
          return null;
        }),
      ]);
      return {
        usage: isAdminMemory(usageResult) ? usageResult : null,
        settings: isMemorySettings(settingsResult) ? settingsResult : null,
        readFailed,
      };
    },
    async saveSettings(update: AgentMemorySettingsUpdate): Promise<AgentMemorySettingsResponse> {
      const invoke = ui.ctx?.backend?.invoke;
      if (typeof invoke !== "function") {
        throw new Error("RAM settings backend is unavailable");
      }
      const saved = await invoke<AgentMemorySettingsResponse>(
        "agent_memory_settings_set",
        { settings: update },
      );
      if (typeof window !== "undefined") {
        window.dispatchEvent(new Event(AGENT_RAM_CHANGED));
      }
      return saved;
    },
    subscribeInvalidation(listener: () => void) {
      const cleanups: Array<() => void> = [];
      if (typeof window !== "undefined") {
        window.addEventListener(AGENT_RAM_CHANGED, listener);
        cleanups.push(() => window.removeEventListener(AGENT_RAM_CHANGED, listener));
      }
      if (typeof ui.store?.subscribe === "function") {
        let lastEpoch = ui.store.getSnapshot?.().sourceEpoch;
        cleanups.push(
          ui.store.subscribe(() => {
            const nextEpoch = ui.store.getSnapshot?.().sourceEpoch;
            if (nextEpoch !== lastEpoch) {
              lastEpoch = nextEpoch;
              listener();
            }
          }),
        );
      }
      return () => {
        for (const off of cleanups) off();
      };
    },
  };
}

export class AgentRamStore {
  private readonly adapter: AgentRamAdapter;
  private snapshot: AgentRamStoreSnapshot = INITIAL_SNAPSHOT;
  private readonly listeners = new Set<() => void>();
  private inFlight: Promise<void> | null = null;
  private failed = false;
  private needsOpenRefresh = false;
  private generation = 0;
  private unsubscribeInvalidation: (() => void) | null = null;

  constructor(adapter: AgentRamAdapter) {
    this.adapter = adapter;
  }

  getSnapshot = (): AgentRamStoreSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    this.attachInvalidation();
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0 && this.snapshot.status !== "idle") {
        this.needsOpenRefresh = true;
      }
    };
  };

  private attachInvalidation(): void {
    if (this.unsubscribeInvalidation) return;
    this.unsubscribeInvalidation = this.adapter.subscribeInvalidation(() => {
      this.handleInvalidation();
    });
  }

  dispose(): void {
    if (this.unsubscribeInvalidation) {
      this.unsubscribeInvalidation();
      this.unsubscribeInvalidation = null;
    }
    this.listeners.clear();
  }

  ensureLoaded(): void {
    this.attachInvalidation();
    if (this.inFlight) return;
    if (
      this.snapshot.status !== "idle" &&
      !this.failed &&
      !this.needsOpenRefresh
    ) {
      return;
    }
    this.failed = false;
    this.needsOpenRefresh = false;
    this.refresh();
  }

  private handleInvalidation(): void {
    this.failed = false;
    if (this.listeners.size === 0) {
      this.generation += 1;
      this.inFlight = null;
      this.needsOpenRefresh = true;
      return;
    }
    this.needsOpenRefresh = false;
    this.refresh();
  }

  private refresh(): void {
    const gen = ++this.generation;
    if (this.snapshot.status === "idle") {
      this.commit({
        status: "loading",
        usage: this.snapshot.usage,
        settings: this.snapshot.settings,
        observedAt: this.snapshot.observedAt,
      });
    }
    const run = this.adapter
      .readRam()
      .then((result) => {
        if (gen !== this.generation) return;
        this.inFlight = null;
        this.failed = Boolean(result.readFailed);
        if (!result.usage && !result.settings) {
          if (this.snapshot.status === "ready") return;
          this.commit({
            status: "unavailable",
            usage: null,
            settings: null,
            observedAt: null,
          });
          return;
        }
        this.commit({
          status: "ready",
          usage: result.usage,
          settings: result.settings,
          observedAt: Date.now(),
        });
      })
      .catch(() => {
        if (gen !== this.generation) return;
        this.inFlight = null;
        this.failed = true;
        if (this.snapshot.status === "ready") return;
        this.commit({
          status: "unavailable",
          usage: null,
          settings: null,
          observedAt: null,
        });
      });
    this.inFlight = run;
  }

  async readFreshSettings(): Promise<AgentMemorySettingsResponse | null> {
    try {
      const result = await this.adapter.readRam();
      return result.settings ?? this.snapshot.settings;
    } catch {
      return this.snapshot.settings;
    }
  }

  async saveSettings(update: AgentMemorySettingsUpdate): Promise<void> {
    if (!this.adapter.saveSettings) {
      throw new Error("RAM settings writes are unavailable");
    }
    const saved = await this.adapter.saveSettings(update);
    this.commit({
      status: "ready",
      usage: this.snapshot.usage,
      settings: saved,
      observedAt: this.snapshot.observedAt ?? Date.now(),
    });
  }

  private commit(
    next: Pick<AgentRamStoreSnapshot, "status" | "usage" | "settings" | "observedAt">,
  ): void {
    this.snapshot = {
      status: next.status,
      usage: next.usage,
      settings: next.settings,
      observedAt: next.observedAt,
      revision: this.snapshot.revision + 1,
    };
    for (const listener of [...this.listeners]) listener();
  }
}

const storesByUi = new WeakMap<NexusUi, AgentRamStore>();

export function getAgentRamStore(ui: NexusUi): AgentRamStore {
  let store = storesByUi.get(ui);
  if (!store) {
    store = new AgentRamStore(createLegacyAgentRamAdapter(ui));
    storesByUi.set(ui, store);
  }
  return store;
}

export function setAgentRamStoreForTest(
  ui: NexusUi,
  store: AgentRamStore | null,
): void {
  const prev = storesByUi.get(ui);
  if (prev && prev !== store) prev.dispose();
  if (store) storesByUi.set(ui, store);
  else storesByUi.delete(ui);
}

export function useAgentRamFact(
  ui: NexusUi,
  options?: { enabled?: boolean },
): AgentRamStoreSnapshot {
  const enabled = options?.enabled !== false;
  const store = useMemo(() => getAgentRamStore(ui), [ui]);
  const snapshot = useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    () => INITIAL_SNAPSHOT,
  );

  useEffect(() => {
    if (!enabled) return;
    store.ensureLoaded();
  }, [store, enabled]);

  return snapshot;
}

export async function saveAgentRamSettingsCommand(
  ui: NexusUi,
  update: AgentMemorySettingsUpdate,
): Promise<void> {
  await getAgentRamStore(ui).saveSettings(update);
}
