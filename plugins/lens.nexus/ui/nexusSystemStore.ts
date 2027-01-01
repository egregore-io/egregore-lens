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
import type { HarnessAvailabilityPayload } from "./harnessInventoryStore";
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
  undeliveredActions: boolean;
  pluginsList: boolean;
  webConsole: boolean;
  logs: boolean;
  reportBundle: boolean;
  recordingsFolder: boolean;
  rebuildSearchIndex: boolean;
}>;

export type NexusSystemScope = Readonly<{
  gatewayUrl: string | null;
  sourceGeneration: string | null;
}>;

export type NexusSystemInvalidationReason = "refresh" | "switch";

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
  recordingsExists?: boolean;
  recordingsBytes: number | null;
  recordingsError?: string | null;
  searchIndexBytes: number | null;
  machineTotalMemoryBytes: number | null;
}>;

export type NexusLogArchiveLastRun = Readonly<{
  atMs: number;
  ok: boolean;
  error: string | null;
  archivedRows: number;
  freedBytes: number;
}>;

export type NexusLogArchiveInfo = Readonly<{
  enabled: boolean;
  retentionDays: number;
  maxSizeBytes: number;
  currentBytes: number | null;
  logsDbBytes: number | null;
  lastRun: NexusLogArchiveLastRun | null;
  lastOkAtMs: number | null;
}>;

export type NexusLogSettingsData = Readonly<{
  mode: "errors" | "everything";
  source: "saved" | "channel";
  channel: string;
  version: string | null;
  archive: NexusLogArchiveInfo | null;
  archiveRunSupported?: boolean;
}>;

export type NexusLogSettingsPatch = Readonly<{
  mode?: "errors" | "everything" | "default";
  archiveEnabled?: boolean;
  archiveRetentionDays?: number;
  archiveMaxSizeBytes?: number;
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
  readLogSettings?: () => Promise<NexusLogSettingsData>;
  setLogSettings?: (patch: NexusLogSettingsPatch) => Promise<NexusLogSettingsData>;
  retryLogArchive?: () => Promise<void>;
  restartDaemon?: () => Promise<void>;
  stopDaemon?: () => Promise<void>;
  startDaemon?: () => Promise<void>;
  setStartWithComputer?: (enabled: boolean) => Promise<void>;
  setAutoCheckUpdates?: (enabled: boolean) => Promise<void>;
  checkForUpdates?: () => Promise<void>;
  installUpdate?: () => Promise<void>;
  runCheckup?: (scope?: NexusSystemScope) => Promise<readonly NexusCheckupFinding[]>;
  retryUndelivered?: (id: string, scope?: NexusSystemScope) => Promise<void>;
  dismissUndelivered?: (id: string, scope?: NexusSystemScope) => Promise<void>;
  setWebConsoleEnabled?: (enabled: boolean) => Promise<void>;
  openWebConsole?: () => Promise<void>;
  openLog?: () => Promise<void>;
  createReportBundle?: () => Promise<string | null>;
  openRecordingsFolder?: (path: string) => Promise<void>;
  setRecordingRoot?: (
    root: string | null,
    scope?: NexusSystemScope,
  ) => Promise<NexusRecordingRootInfo>;
  rebuildSearchIndex?: () => Promise<void>;
  subscribeInvalidation: (
    listener: (reason?: NexusSystemInvalidationReason) => void,
  ) => () => void;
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
  undeliveredActions: false,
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
  recordingsExists: false,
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
    undeliveredActions: capsRaw.undeliveredActions === true,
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
    recordingsExists: obj.recordingsExists === true,
    recordingsBytes: asNullableNumber(obj.recordingsBytes),
    recordingsError: asNullableString(obj.recordingsError),
    searchIndexBytes: asNullableNumber(obj.searchIndexBytes),
    machineTotalMemoryBytes: asNullableNumber(obj.machineTotalMemoryBytes),
  };
}

function normalizeLogSettings(raw: unknown): NexusLogSettingsData {
  if (!raw || typeof raw !== "object") {
    throw new Error("Nexus returned an invalid log setting.");
  }
  const obj = raw as Record<string, unknown>;
  const mode = obj.mode === "errors" ? "errors" : obj.mode === "everything" ? "everything" : null;
  if (!mode) {
    throw new Error("Nexus returned an unexpected log mode.");
  }
  const source: "saved" | "channel" = obj.source === "saved" ? "saved" : "channel";
  const channel = asNullableString(obj.channel) ?? "dev";
  const version = asNullableString(obj.version);
  let archive: NexusLogArchiveInfo | null = null;
  if (obj.archive && typeof obj.archive === "object") {
    const a = obj.archive as Record<string, unknown>;
    const lastRaw = a.lastRun;
    let lastRun: NexusLogArchiveLastRun | null = null;
    if (lastRaw && typeof lastRaw === "object") {
      const lr = lastRaw as Record<string, unknown>;
      const atMs = asNullableNumber(lr.atMs);
      if (atMs !== null) {
        lastRun = {
          atMs,
          ok: lr.ok === true,
          error: asNullableString(lr.error),
          archivedRows: asNullableNumber(lr.archivedRows) ?? 0,
          freedBytes: asNullableNumber(lr.freedBytes) ?? 0,
        };
      }
    }
    if (
      typeof a.enabled === "boolean" &&
      typeof a.retentionDays === "number" &&
      typeof a.maxSizeBytes === "number"
    ) {
      archive = {
        enabled: a.enabled,
        retentionDays: a.retentionDays,
        maxSizeBytes: a.maxSizeBytes,
        currentBytes: asNullableNumber(a.currentBytes),
        logsDbBytes: asNullableNumber(a.logsDbBytes),
        lastRun,
        lastOkAtMs: asNullableNumber(a.lastOkAtMs),
      };
    }
  }
  const archiveRunSupported = obj.archiveRunSupported === true;
  return { mode, source, channel, version, archive, archiveRunSupported };
}

function normalizeGatewayKey(url: string | null | undefined): string {
  return (url ?? "").trim().replace(/\/+$/, "");
}

function assertConfirmedSingleRow(raw: unknown, actionLabel: string): void {
  const count =
    raw && typeof raw === "object"
      ? (raw as { count?: unknown }).count
      : undefined;
  if (typeof count !== "number" || !Number.isInteger(count) || count !== 1) {
    throw new Error(
      count === 0
        ? "That message is no longer waiting in the undelivered queue."
        : `Nexus did not confirm ${actionLabel} this undelivered message.`,
    );
  }
}

/**
 * Live adapter for Nexus daemon, plugins, undelivered messages, check-up, logs,
 * and `nexus.toml` recording folder settings. Calls `lens.nexus` backend
 * commands (which read local Nexus daemon IPC directly without needing the
 * Gateway) and binds every write strictly to the accepted snapshot scope.
 */
export function createLegacyNexusSystemAdapter(ui: NexusUi): NexusSystemPort {
  const scopeArgs = (scope?: NexusSystemScope): Record<string, string> => {
    const liveGw = normalizeGatewayKey(ui.store?.getSnapshot?.()?.status?.gatewayUrl);
    const expectedGw = normalizeGatewayKey(scope?.gatewayUrl);
    if (expectedGw && liveGw && expectedGw !== liveGw) {
      throw new Error(
        "Active Nexus connection changed before this action ran. Reload Settings > Nexus and try again.",
      );
    }
    const out: Record<string, string> = {};
    const gw = expectedGw || liveGw;
    if (gw) out.expectedGatewayUrl = gw;
    const gen = scope?.sourceGeneration?.trim();
    if (gen) out.expectedSourceGeneration = gen;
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
      const raw = await invoke<Record<string, unknown>>(
        "system_status",
        gw && gw.trim() ? { expectedGatewayUrl: gw.trim() } : {},
        { read: true },
      );
      return normalizeSystemState(raw);
    },
    async runCheckup(scope?: NexusSystemScope): Promise<readonly NexusCheckupFinding[]> {
      const invoke = ui.ctx?.backend?.invoke;
      if (typeof invoke !== "function") {
        throw new Error("Check-up is not available right now.");
      }
      const args = scopeArgs(scope);
      const epoch = ui.store.getSnapshot().sourceEpoch;
      // Program availability is optional. A missing daemon must still yield the
      // connection finding from the check-up, without probing a remote Gateway.
      const programs = await ui.readHarnessAvailability<HarnessAvailabilityPayload>({ localOnly: true })
        .catch(() => null);
      if (ui.store.replacingPublishedAuthority || epoch !== ui.store.getSnapshot().sourceEpoch) {
        throw new Error("The Nexus connection changed. Run the check-up again.");
      }
      const programIssues: Record<string, string> = {};
      for (const program of programs?.harnesses ?? []) {
        if (!program.installed) continue;
        if (program.signedInState === "signed_out") {
          programIssues[program.kind] = "Sign in to use this program.";
        } else if (!program.launchable.headed && !program.launchable.headless) {
          programIssues[program.kind] = "Nexus cannot start this program.";
        }
      }
      const raw = await invoke<{ findings?: unknown }>("system_checkup", { ...args, programIssues });
      return normalizeCheckupFindings(raw?.findings);
    },
    async retryUndelivered(id: string, scope?: NexusSystemScope): Promise<void> {
      const invoke = ui.ctx?.backend?.invoke;
      if (typeof invoke !== "function") {
        throw new Error("Requeueing undelivered messages is not available right now.");
      }
      const raw = await invoke<{ count?: unknown }>("system_dlq_retry", {
        inFlightId: id,
        ...scopeArgs(scope),
      });
      assertConfirmedSingleRow(raw, "requeueing");
    },
    async dismissUndelivered(id: string, scope?: NexusSystemScope): Promise<void> {
      const invoke = ui.ctx?.backend?.invoke;
      if (typeof invoke !== "function") {
        throw new Error("Dismissing undelivered messages is not available right now.");
      }
      const raw = await invoke<{ count?: unknown }>("system_dlq_dismiss", {
        inFlightId: id,
        ...scopeArgs(scope),
      });
      assertConfirmedSingleRow(raw, "dismissing");
    },
    async openLog(): Promise<void> {
      ui.ctx?.nav?.openSurface?.("logs", {}, { title: "Logs" });
    },
    async readLogSettings(): Promise<NexusLogSettingsData> {
      const invoke = ui.ctx?.backend?.invoke;
      if (typeof invoke !== "function") {
        throw new Error("Could not reach the local Nexus to read log settings.");
      }
      const raw = await invoke<Record<string, unknown>>("logs_settings_get", {}, { read: true });
      if (!raw || raw.reachable === false) {
        throw new Error(
          asNullableString(raw?.error) ??
            "Could not read the log setting from Nexus.",
        );
      }
      return normalizeLogSettings(raw);
    },
    async setLogSettings(patch: NexusLogSettingsPatch): Promise<NexusLogSettingsData> {
      const invoke = ui.ctx?.backend?.invoke;
      if (typeof invoke !== "function") {
        throw new Error("Could not reach the local Nexus to save log settings.");
      }
      const raw = await invoke<Record<string, unknown>>("logs_settings_set", { ...patch });
      return normalizeLogSettings(raw);
    },
    async retryLogArchive(): Promise<void> {
      const invoke = ui.ctx?.backend?.invoke;
      if (typeof invoke !== "function") {
        throw new Error("Could not reach the local Nexus to retry archiving.");
      }
      await invoke<Record<string, unknown>>("logs_archive_run", {});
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
    async setRecordingRoot(
      root: string | null,
      scope?: NexusSystemScope,
    ): Promise<NexusRecordingRootInfo> {
      const invoke = ui.ctx?.backend?.invoke;
      if (typeof invoke !== "function") {
        throw new Error("Changing the recording folder is not available right now.");
      }
      const raw = await invoke<Record<string, unknown>>("recording_root_set", {
        root: root && root.trim() ? root.trim() : null,
        ...scopeArgs(scope),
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
    subscribeInvalidation(listener: (reason?: NexusSystemInvalidationReason) => void) {
      const cleanups: Array<() => void> = [];
      if (typeof window !== "undefined") {
        const onSystemChanged = () => listener("refresh");
        window.addEventListener(NEXUS_SYSTEM_CHANGED, onSystemChanged);
        cleanups.push(() =>
          window.removeEventListener(NEXUS_SYSTEM_CHANGED, onSystemChanged),
        );
        const onBridgeEvent = (
          window as {
            lensElectron?: {
              bridgeLive?: {
                onEvent?: (
                  cb: (event: { type?: string; event?: string }) => void,
                ) => () => void;
              };
            };
          }
        ).lensElectron?.bridgeLive?.onEvent;
        if (typeof onBridgeEvent === "function") {
          const off = onBridgeEvent((event) => {
            if (event?.type === "event" && event?.event === "live.plugins") {
              listener("refresh");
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
              listener("switch");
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
    this.unsubscribeInvalidation = this.port.subscribeInvalidation((reason) => {
      this.handleInvalidation(reason ?? "refresh");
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

  private acceptedScope(): Readonly<{ gen: number; scope: NexusSystemScope; data: NexusSystemStateData }> {
    if (this.snapshot.status !== "ready") {
      throw new Error("Nexus system status is reloading. Try again in a moment.");
    }
    return {
      gen: this.generation,
      scope: {
        gatewayUrl: this.snapshot.data.gatewayUrl ?? null,
        sourceGeneration: this.snapshot.data.sourceGeneration ?? null,
      },
      data: this.snapshot.data,
    };
  }

  async runCheckup(): Promise<void> {
    if (!this.port.runCheckup) {
      throw new Error("Check-up is not available on this Nexus yet.");
    }
    const { gen, scope } = this.acceptedScope();
    const findings = await this.port.runCheckup(scope);
    if (gen !== this.generation || this.snapshot.status !== "ready") return;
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
      throw new Error("Requeueing undelivered messages is not available on this Nexus yet.");
    }
    const { gen, scope, data } = this.acceptedScope();
    if (!data.capabilities.undeliveredActions) {
      throw new Error("Requeueing undelivered messages is not available on this Nexus yet.");
    }
    if (!data.undelivered.some((item) => item.id === id)) {
      throw new Error("That undelivered message is no longer in the current view.");
    }
    await this.port.retryUndelivered(id, scope);
    if (gen !== this.generation || this.snapshot.status !== "ready") return;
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
    const { gen, scope, data } = this.acceptedScope();
    if (!data.capabilities.undeliveredActions) {
      throw new Error("Clearing undelivered messages is not available on this Nexus yet.");
    }
    if (!data.undelivered.some((item) => item.id === id)) {
      throw new Error("That undelivered message is no longer in the current view.");
    }
    await this.port.dismissUndelivered(id, scope);
    if (gen !== this.generation || this.snapshot.status !== "ready") return;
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
    const { gen, scope } = this.acceptedScope();
    const info = await this.port.setRecordingRoot(root, scope);
    if (gen !== this.generation || this.snapshot.status !== "ready") return info;
    this.commit({
      status: "ready",
      data: {
        ...this.snapshot.data,
        recordingsPath: info.path || null,
        recordingsConfigured: info.configured,
        recordingsDefaultPath: info.defaultPath || null,
        recordingsExists: info.exists,
        recordingsBytes: info.bytes,
        recordingsError: info.error,
      },
      observedAt: Date.now(),
    });
    return info;
  }

  private handleInvalidation(reason: NexusSystemInvalidationReason): void {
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
    if (reason === "switch") {
      this.commit({
        status: "loading",
        data: EMPTY_NEXUS_SYSTEM_DATA,
        observedAt: null,
      });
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
