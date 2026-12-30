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
  gatewayUrl?: string | null;
  sourceGeneration?: string | null;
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
  recordingsPath?: string | null;
  recordingsConfigured?: boolean;
  recordingsDefaultPath?: string | null;
  recordingsBytes: number | null;
  recordingsError?: string | null;
  searchIndexBytes: number | null;
  machineTotalMemoryBytes: number | null;
}>;

export type NexusRecordingRootInfo = Readonly<{
  path: string;
  configured: boolean;
  defaultPath: string;
  exists: boolean;
  bytes: number | null;
  error: string | null;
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
  openRecordingsFolder?: (path: string) => Promise<void>;
  setRecordingRoot?: (root: string | null) => Promise<NexusRecordingRootInfo>;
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
  gatewayUrl: null,
  sourceGeneration: null,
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
  recordingsPath: null,
  recordingsConfigured: false,
  recordingsDefaultPath: null,
  recordingsBytes: null,
  recordingsError: null,
  searchIndexBytes: null,
  machineTotalMemoryBytes: null,
};

const INITIAL_SNAPSHOT: NexusSystemStoreSnapshot = {
  status: "idle",
  data: EMPTY_NEXUS_SYSTEM_DATA,
  observedAt: null,
  revision: 0,
};

function asNullableString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function asNullableNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function normalizeCheckupFindings(raw: unknown): readonly NexusCheckupFinding[] {
  if (!Array.isArray(raw)) return [];
  const out: NexusCheckupFinding[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const id = asNullableString(obj.id);
    const title = asNullableString(obj.title);
    if (!id || !title) continue;
    let actionTarget: NexusCheckupFinding["actionTarget"] = null;
    if (obj.actionTarget && typeof obj.actionTarget === "object") {
      const t = obj.actionTarget as Record<string, unknown>;
      if (t.kind === "providers") actionTarget = { kind: "providers" };
      else if (t.kind === "connection") actionTarget = { kind: "connection" };
      else if (t.kind === "harness" && typeof t.harness === "string" && t.harness.trim()) {
        actionTarget = { kind: "harness", harness: t.harness.trim() };
      }
    }
    out.push({
      id,
      title,
      detail: typeof obj.detail === "string" ? obj.detail : "",
      actionLabel: asNullableString(obj.actionLabel),
      actionTarget,
    });
  }
  return out;
}

function normalizeSystemState(raw: unknown): NexusSystemStateData {
  if (!raw || typeof raw !== "object") return EMPTY_NEXUS_SYSTEM_DATA;
  const obj = raw as Record<string, unknown>;
  const capsRaw =
    obj.capabilities && typeof obj.capabilities === "object"
      ? (obj.capabilities as Record<string, unknown>)
      : {};
  const capabilities: NexusSystemCapabilities = {
    daemonControl: capsRaw.daemonControl === true,
    startWithComputer: capsRaw.startWithComputer === true,
    updates: capsRaw.updates === true,
    checkup: capsRaw.checkup === true,
    undelivered: capsRaw.undelivered === true,
    pluginsList: capsRaw.pluginsList === true,
    webConsole: capsRaw.webConsole === true,
    logs: capsRaw.logs === true,
    reportBundle: capsRaw.reportBundle === true,
    recordingsFolder: capsRaw.recordingsFolder === true,
    rebuildSearchIndex: capsRaw.rebuildSearchIndex === true,
  };
  const plugins: NexusInstalledPluginFact[] = [];
  if (Array.isArray(obj.plugins)) {
    for (const item of obj.plugins) {
      if (!item || typeof item !== "object") continue;
      const p = item as Record<string, unknown>;
      const id = asNullableString(p.id);
      if (!id) continue;
      plugins.push({
        id,
        name: asNullableString(p.name) ?? "Plugin",
        version: asNullableString(p.version),
        description: typeof p.description === "string" ? p.description : "",
        running: p.running === true,
        error: asNullableString(p.error),
        capabilities: Array.isArray(p.capabilities)
          ? p.capabilities.filter((c): c is string => typeof c === "string" && c.trim().length > 0)
          : [],
      });
    }
  }
  const undelivered: NexusUndeliveredMessage[] = [];
  if (Array.isArray(obj.undelivered)) {
    for (const item of obj.undelivered) {
      if (!item || typeof item !== "object") continue;
      const u = item as Record<string, unknown>;
      const id = asNullableString(u.id);
      if (!id) continue;
      undelivered.push({
        id,
        from: asNullableString(u.from) ?? "Unknown",
        to: asNullableString(u.to) ?? "Agent",
        body: typeof u.body === "string" ? u.body : "",
        reason: asNullableString(u.reason) ?? "Could not be delivered",
        at: asNullableNumber(u.at),
      });
    }
  }
  return {
    gatewayUrl: asNullableString(obj.gatewayUrl),
    sourceGeneration: asNullableString(obj.sourceGeneration),
    capabilities,
    startedAt: asNullableNumber(obj.startedAt),
    startWithComputer: typeof obj.startWithComputer === "boolean" ? obj.startWithComputer : null,
    autoCheckUpdates: typeof obj.autoCheckUpdates === "boolean" ? obj.autoCheckUpdates : null,
    availableUpdateVersion: asNullableString(obj.availableUpdateVersion),
    availableUpdateNotes: asNullableString(obj.availableUpdateNotes),
    lastUpdateCheckAt: asNullableNumber(obj.lastUpdateCheckAt),
    checkupCheckedAt: asNullableNumber(obj.checkupCheckedAt),
    checkupFindings: normalizeCheckupFindings(obj.checkupFindings),
    undelivered,
    plugins,
    webConsoleEnabled: typeof obj.webConsoleEnabled === "boolean" ? obj.webConsoleEnabled : null,
    webConsoleUrl: asNullableString(obj.webConsoleUrl),
    logWarningsToday: asNullableNumber(obj.logWarningsToday),
    logRetentionDays: asNullableNumber(obj.logRetentionDays),
    recordingsPath: asNullableString(obj.recordingsPath),
    recordingsConfigured: obj.recordingsConfigured === true,
    recordingsDefaultPath: asNullableString(obj.recordingsDefaultPath),
    recordingsBytes: asNullableNumber(obj.recordingsBytes),
    recordingsError: asNullableString(obj.recordingsError),
    searchIndexBytes: asNullableNumber(obj.searchIndexBytes),
    machineTotalMemoryBytes: asNullableNumber(obj.machineTotalMemoryBytes),
  };
}

/**
 * Live adapter for Nexus daemon, plugins, undelivered messages, check-up, logs,
 * and `nexus.toml` recording folder settings. Calls `lens.nexus` backend
 * commands (which read local Nexus daemon IPC directly without needing the
 * Gateway) and falls back cleanly when backend commands are unavailable.
 */
export function createLegacyNexusSystemAdapter(ui: NexusUi): NexusSystemPort {
  let pinnedGatewayUrl: string | null = null;
  let pinnedSourceGeneration: string | null = null;

  const scopeArgs = (): Record<string, string> => {
    const out: Record<string, string> = {};
    const snap = ui.store?.getSnapshot?.();
    const gw = pinnedGatewayUrl ?? snap?.status?.gatewayUrl ?? null;
    if (gw && gw.trim()) out.expectedGatewayUrl = gw.trim();
    if (pinnedSourceGeneration && pinnedSourceGeneration.trim()) {
      out.expectedSourceGeneration = pinnedSourceGeneration.trim();
    }
    return out;
  };

  return {
    async readSystemState(): Promise<NexusSystemStateData> {
      const invoke = ui.ctx?.backend?.invoke;
      if (typeof invoke !== "function") {
        return EMPTY_NEXUS_SYSTEM_DATA;
      }
      const snap = ui.store?.getSnapshot?.();
      const gw = snap?.status?.gatewayUrl ?? null;
      try {
        const raw = await invoke<Record<string, unknown>>(
          "system_status",
          gw && gw.trim() ? { expectedGatewayUrl: gw.trim() } : {},
          { read: true },
        );
        const normalized = normalizeSystemState(raw);
        pinnedGatewayUrl = normalized.gatewayUrl ?? gw ?? null;
        pinnedSourceGeneration = normalized.sourceGeneration ?? null;
        return normalized;
      } catch {
        return EMPTY_NEXUS_SYSTEM_DATA;
      }
    },
    async runCheckup(): Promise<readonly NexusCheckupFinding[]> {
      const invoke = ui.ctx?.backend?.invoke;
      if (typeof invoke !== "function") {
        throw new Error("Check-up is not available right now.");
      }
      const raw = await invoke<{ findings?: unknown }>("system_checkup", scopeArgs());
      return normalizeCheckupFindings(raw?.findings);
    },
    async retryUndelivered(id: string): Promise<void> {
      const invoke = ui.ctx?.backend?.invoke;
      if (typeof invoke !== "function") {
        throw new Error("Retrying undelivered messages is not available right now.");
      }
      await invoke("system_dlq_retry", { inFlightId: id, ...scopeArgs() });
    },
    async dismissUndelivered(id: string): Promise<void> {
      const invoke = ui.ctx?.backend?.invoke;
      if (typeof invoke !== "function") {
        throw new Error("Dismissing undelivered messages is not available right now.");
      }
      await invoke("system_dlq_dismiss", { inFlightId: id, ...scopeArgs() });
    },
    async openLog(): Promise<void> {
      ui.ctx?.nav?.openSurface?.("logs", {}, { title: "Logs" });
    },
    async openRecordingsFolder(folderPath: string): Promise<void> {
      const trimmed = folderPath.trim();
      if (!trimmed) {
        throw new Error("Recording folder path is not known yet.");
      }
      const electronOpen = (
        typeof window !== "undefined"
          ? (window as { lensElectron?: { openPath?: (p: string) => Promise<{ ok?: boolean; error?: string }> } }).lensElectron?.openPath
          : undefined
      );
      if (typeof electronOpen === "function") {
        const res = await electronOpen(trimmed);
        if (res && res.ok === false) {
          throw new Error(res.error || "Could not open the recording folder.");
        }
        return;
      }
      throw new Error("Opening folders is only available in the Lens desktop app.");
    },
    async setRecordingRoot(root: string | null): Promise<NexusRecordingRootInfo> {
      const invoke = ui.ctx?.backend?.invoke;
      if (typeof invoke !== "function") {
        throw new Error("Changing the recording folder is not available right now.");
      }
      const raw = await invoke<Record<string, unknown>>("recording_root_set", {
        root: root && root.trim() ? root.trim() : null,
        ...scopeArgs(),
      });
      return {
        path: asNullableString(raw?.path) ?? "",
        configured: raw?.configured === true,
        defaultPath: asNullableString(raw?.defaultPath) ?? "",
        exists: raw?.exists === true,
        bytes: asNullableNumber(raw?.bytes),
        error: asNullableString(raw?.error),
      };
    },
    subscribeInvalidation(listener: () => void) {
      const cleanups: Array<() => void> = [];
      if (typeof window !== "undefined") {
        window.addEventListener(NEXUS_SYSTEM_CHANGED, listener);
        cleanups.push(() =>
          window.removeEventListener(NEXUS_SYSTEM_CHANGED, listener),
        );
        const onBridgeEvent = (
          window as {
            lensElectron?: {
              onBridgeLiveEvent?: (
                cb: (event: { type?: string; event?: string }) => void,
              ) => () => void;
            };
          }
        ).lensElectron?.onBridgeLiveEvent;
        if (typeof onBridgeEvent === "function") {
          const off = onBridgeEvent((event) => {
            if (event?.type === "event" && event?.event === "live.plugins") {
              listener();
            }
          });
          if (typeof off === "function") cleanups.push(off);
        }
      }
      if (typeof ui.store?.subscribe === "function") {
        let lastEpoch = ui.store.getSnapshot?.().sourceEpoch;
        let lastGateway = ui.store.getSnapshot?.().status?.gatewayUrl ?? null;
        cleanups.push(
          ui.store.subscribe(() => {
            const snap = ui.store.getSnapshot?.();
            const nextEpoch = snap?.sourceEpoch;
            const nextGateway = snap?.status?.gatewayUrl ?? null;
            if (nextEpoch !== lastEpoch || nextGateway !== lastGateway) {
              lastEpoch = nextEpoch;
              lastGateway = nextGateway;
              pinnedGatewayUrl = null;
              pinnedSourceGeneration = null;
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

  async setRecordingRoot(root: string | null): Promise<NexusRecordingRootInfo> {
    if (!this.port.setRecordingRoot) {
      throw new Error("Changing the recording folder is not available on this Nexus yet.");
    }
    const info = await this.port.setRecordingRoot(root);
    this.commit({
      status: "ready",
      data: {
        ...this.snapshot.data,
        recordingsPath: info.path || null,
        recordingsConfigured: info.configured,
        recordingsDefaultPath: info.defaultPath || null,
        recordingsBytes: info.bytes,
        recordingsError: info.error,
      },
      observedAt: Date.now(),
    });
    return info;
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
