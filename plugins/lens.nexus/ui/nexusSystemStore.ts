/**
 * Per-kind store & port for Nexus system administration facts (daemon control,
 * updates, check-up, undelivered messages, read-only Nexus plugins, records,
 * and local web console).
 *
 * Today's Lens backend does not yet expose dedicated bridge commands for daemon
 * lifecycle, update checks, doctor diagnostics, DLQ inspection, Nexus plugin
 * inventory, or records/index maintenance. All of those sit behind one typed
 * port (`NexusSystemPort`) with one named legacy adapter
 * (`createLegacyNexusSystemAdapter`) that reports `supported: false` honestly
 * until the local Nexus -> Lens bridge delivers them.
 *
 * Shared across viewers via `WeakMap<NexusUi, NexusSystemStore>`, event-renewed
 * on `sourceEpoch` / explicit invalidation — zero polling.
 */

import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { NexusUi } from "./runtime";

export const NEXUS_SYSTEM_CHANGED = "lens:nexus-system-changed";

export type NexusCheckupFinding = Readonly<{
  id: string;
  title: string;
  detail: string;
  actionLabel: string | null;
  actionTarget:
    | Readonly<{ kind: "providers" }>
    | Readonly<{ kind: "harness"; harness: string }>
    | Readonly<{ kind: "connection" }>
    | null;
}>;

export type NexusUndeliveredMessage = Readonly<{
  id: string;
  from: string;
  to: string;
  body: string;
  reason: string;
  at: number | null;
}>;

export type NexusInstalledPluginFact = Readonly<{
  id: string;
  name: string;
  version: string | null;
  description: string;
  running: boolean;
  error: string | null;
  capabilities: readonly string[];
}>;

export type NexusSystemCapabilities = Readonly<{
  daemonControl: boolean;
  startWithComputer: boolean;
  updates: boolean;
  checkup: boolean;
  undelivered: boolean;
  pluginsList: boolean;
  webConsole: boolean;
  logs: boolean;
  reportBundle: boolean;
  recordingsFolder: boolean;
  rebuildSearchIndex: boolean;
}>;

export type NexusSystemStateData = Readonly<{
  capabilities: NexusSystemCapabilities;
  startedAt: number | null;
  startWithComputer: boolean | null;
  autoCheckUpdates: boolean | null;
  availableUpdateVersion: string | null;
  availableUpdateNotes: string | null;
  lastUpdateCheckAt: number | null;
  checkupCheckedAt: number | null;
  checkupFindings: readonly NexusCheckupFinding[];
  undelivered: readonly NexusUndeliveredMessage[];
  plugins: readonly NexusInstalledPluginFact[];
  webConsoleEnabled: boolean | null;
  webConsoleUrl: string | null;
  logWarningsToday: number | null;
  logRetentionDays: number | null;
  recordingsBytes: number | null;
  searchIndexBytes: number | null;
  machineTotalMemoryBytes: number | null;
}>;

export type NexusSystemPort = Readonly<{
  readSystemState: () => Promise<NexusSystemStateData>;
  restartDaemon?: () => Promise<void>;
  stopDaemon?: () => Promise<void>;
  startDaemon?: () => Promise<void>;
  setStartWithComputer?: (enabled: boolean) => Promise<void>;
  setAutoCheckUpdates?: (enabled: boolean) => Promise<void>;
  checkForUpdates?: () => Promise<void>;
  installUpdate?: () => Promise<void>;
  runCheckup?: () => Promise<readonly NexusCheckupFinding[]>;
  retryUndelivered?: (id: string) => Promise<void>;
  dismissUndelivered?: (id: string) => Promise<void>;
  setWebConsoleEnabled?: (enabled: boolean) => Promise<void>;
  openWebConsole?: () => Promise<void>;
  openLog?: () => Promise<void>;
  createReportBundle?: () => Promise<string | null>;
  openRecordingsFolder?: () => Promise<void>;
  rebuildSearchIndex?: () => Promise<void>;
  subscribeInvalidation: (listener: () => void) => () => void;
}>;

export type NexusSystemStoreSnapshot = Readonly<{
  status: "idle" | "loading" | "ready" | "unavailable";
  data: NexusSystemStateData;
  observedAt: number | null;
  revision: number;
}>;

export const EMPTY_NEXUS_SYSTEM_CAPABILITIES: NexusSystemCapabilities = {
  daemonControl: false,
  startWithComputer: false,
  updates: false,
  checkup: false,
  undelivered: false,
  pluginsList: false,
  webConsole: false,
  logs: false,
  reportBundle: false,
  recordingsFolder: false,
  rebuildSearchIndex: false,
};

export const EMPTY_NEXUS_SYSTEM_DATA: NexusSystemStateData = {
  capabilities: EMPTY_NEXUS_SYSTEM_CAPABILITIES,
  startedAt: null,
  startWithComputer: null,
  autoCheckUpdates: null,
  availableUpdateVersion: null,
  availableUpdateNotes: null,
  lastUpdateCheckAt: null,
  checkupCheckedAt: null,
  checkupFindings: [],
  undelivered: [],
  plugins: [],
  webConsoleEnabled: null,
  webConsoleUrl: null,
  logWarningsToday: null,
  logRetentionDays: null,
  recordingsBytes: null,
  searchIndexBytes: null,
  machineTotalMemoryBytes: null,
};

const INITIAL_SNAPSHOT: NexusSystemStoreSnapshot = {
  status: "idle",
  data: EMPTY_NEXUS_SYSTEM_DATA,
  observedAt: null,
  revision: 0,
};

/**
 * Single named legacy adapter for bridge-pending Nexus daemon, plugins, and
 * records capabilities. Reports every unsupported capability honestly so the UI
 * never guesses or invents numbers.
 */
export function createLegacyNexusSystemAdapter(ui: NexusUi): NexusSystemPort {
  return {
    async readSystemState(): Promise<NexusSystemStateData> {
      return EMPTY_NEXUS_SYSTEM_DATA;
    },
    subscribeInvalidation(listener: () => void) {
      const cleanups: Array<() => void> = [];
      if (typeof window !== "undefined") {
        window.addEventListener(NEXUS_SYSTEM_CHANGED, listener);
        cleanups.push(() =>
          window.removeEventListener(NEXUS_SYSTEM_CHANGED, listener),
        );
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

export class NexusSystemStore {
  private readonly port: NexusSystemPort;
  private snapshot: NexusSystemStoreSnapshot = INITIAL_SNAPSHOT;
  private readonly listeners = new Set<() => void>();
  private inFlight: Promise<void> | null = null;
  private failed = false;
  private generation = 0;
  private unsubscribeInvalidation: (() => void) | null = null;

  constructor(port: NexusSystemPort) {
    this.port = port;
  }

  getPort(): NexusSystemPort {
    return this.port;
  }

  getSnapshot = (): NexusSystemStoreSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    this.attachInvalidation();
    return () => {
      this.listeners.delete(listener);
    };
  };

  private attachInvalidation(): void {
    if (this.unsubscribeInvalidation) return;
    this.unsubscribeInvalidation = this.port.subscribeInvalidation(() => {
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
    if (this.snapshot.status !== "idle" && !this.failed) return;
    this.failed = false;
    this.refresh();
  }

  async runCheckup(): Promise<void> {
    if (!this.port.runCheckup) {
      throw new Error("Check-up is not available on this Nexus yet.");
    }
    const findings = await this.port.runCheckup();
    this.commit({
      status: "ready",
      data: {
        ...this.snapshot.data,
        checkupCheckedAt: Date.now(),
        checkupFindings: findings,
      },
      observedAt: Date.now(),
    });
  }

  async retryUndelivered(id: string): Promise<void> {
    if (!this.port.retryUndelivered) {
      throw new Error("Retrying undelivered messages is not available on this Nexus yet.");
    }
    await this.port.retryUndelivered(id);
    this.commit({
      status: "ready",
      data: {
        ...this.snapshot.data,
        undelivered: this.snapshot.data.undelivered.filter((item) => item.id !== id),
      },
      observedAt: Date.now(),
    });
  }

  async dismissUndelivered(id: string): Promise<void> {
    if (!this.port.dismissUndelivered) {
      throw new Error("Clearing undelivered messages is not available on this Nexus yet.");
    }
    await this.port.dismissUndelivered(id);
    this.commit({
      status: "ready",
      data: {
        ...this.snapshot.data,
        undelivered: this.snapshot.data.undelivered.filter((item) => item.id !== id),
      },
      observedAt: Date.now(),
    });
  }

  private handleInvalidation(): void {
    this.failed = false;
    this.generation += 1;
    this.inFlight = null;
    if (this.listeners.size === 0) {
      this.commit({
        status: "idle",
        data: EMPTY_NEXUS_SYSTEM_DATA,
        observedAt: null,
      });
      return;
    }
    this.refresh();
  }

  private refresh(): void {
    const gen = ++this.generation;
    if (this.snapshot.status === "idle") {
      this.commit({
        status: "loading",
        data: this.snapshot.data,
        observedAt: this.snapshot.observedAt,
      });
    }
    const run = this.port
      .readSystemState()
      .then((data) => {
        if (gen !== this.generation) return;
        this.inFlight = null;
        this.commit({
          status: "ready",
          data,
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
          data: EMPTY_NEXUS_SYSTEM_DATA,
          observedAt: null,
        });
      });
    this.inFlight = run;
  }

  private commit(
    next: Omit<NexusSystemStoreSnapshot, "revision">,
  ): void {
    this.snapshot = {
      ...next,
      revision: this.snapshot.revision + 1,
    };
    for (const listener of [...this.listeners]) listener();
  }
}

const storesByUi = new WeakMap<NexusUi, NexusSystemStore>();

export function getNexusSystemStore(ui: NexusUi): NexusSystemStore {
  let store = storesByUi.get(ui);
  if (!store) {
    store = new NexusSystemStore(createLegacyNexusSystemAdapter(ui));
    storesByUi.set(ui, store);
  }
  return store;
}

export function setNexusSystemStoreForTest(
  ui: NexusUi,
  store: NexusSystemStore | null,
): void {
  const prev = storesByUi.get(ui);
  if (prev && prev !== store) prev.dispose();
  if (store) storesByUi.set(ui, store);
  else storesByUi.delete(ui);
}

export function useNexusSystemFact(
  ui: NexusUi,
  options?: { enabled?: boolean },
): NexusSystemStoreSnapshot {
  const enabled = options?.enabled !== false;
  const store = useMemo(() => getNexusSystemStore(ui), [ui]);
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
