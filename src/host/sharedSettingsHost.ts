import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  CORE_SETTINGS_SCHEMA_SUBJECT,
  coreSettingsTables,
  type SettingsSnapshot,
} from "@/settings/core/schema";
import { createCoreSettingsService, type CoreSettingsService } from "@/settings/core/service";
import { LensStoreError, type LensStoreTransport } from "@/threads/storage/transport";
import { lensPluginIpc } from "./lensPluginIpc";
import { onLocalGatewayChange } from "./localGateway";
import type { Subscribe } from "./pluginEvents";
import { pluginStore } from "./pluginStore";
import { coreTakeoverTables, type CoreTakeoverReport } from "./coreTakeover";
import {
  takeoverLegacySettings,
  takeoverWindowLook,
  type LegacySettingsTakeoverReport,
  type WindowLookSnapshot,
} from "./takeoverLegacySettings";

export const CORE_SETTINGS_PROJECTION_FILE = "core-settings.json";

export interface SharedSettingsHostParts {
  readonly dataHome: string;
  readonly bootToken?: string | null;
  readonly storage: (options: { signal: AbortSignal }) => Promise<LensStoreTransport>;
  readonly warn?: (event: string) => void;
  readonly onTakeoverNotice?: (notice: string) => void;
}

/** What the service offers, without what it keeps to itself. */
export type CoreSettingsCalls = Pick<CoreSettingsService, keyof CoreSettingsService>;

export interface SharedSettingsHost {
  readonly service: CoreSettingsCalls;
  start(): Promise<boolean>;
  stop(): void;
  visit(): string | null;
  lastTakeover(): LegacySettingsTakeoverReport | null;
  takeoverWindowLook(look: WindowLookSnapshot): Promise<CoreTakeoverReport>;
  retryPlugin(): void;
}

const RETRYABLE_RENAME_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const RENAME_WAIT_BUF = new Int32Array(new SharedArrayBuffer(4));

function renameAtomicSync(tmp: string, target: string): void {
  const maxAttempts = 5;
  for (let attempt = 1; ; attempt++) {
    try {
      renameSync(tmp, target);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (attempt >= maxAttempts || !code || !RETRYABLE_RENAME_CODES.has(code)) {
        try {
          rmSync(tmp, { force: true });
        } catch {
          // ignore cleanup error
        }
        throw error;
      }
      Atomics.wait(RENAME_WAIT_BUF, 0, 0, 20 * attempt);
    }
  }
}

function writeProjectionSnapshot(
  dataHome: string,
  snapshot: SettingsSnapshot,
  bootToken?: string | null,
): void {
  const target = path.join(dataHome, CORE_SETTINGS_PROJECTION_FILE);
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  try {
    mkdirSync(dataHome, { recursive: true });
    const payload = JSON.stringify({
      version: snapshot.version,
      bootToken: bootToken || process.env.LENS_CORE_BOOT_TOKEN || null,
      updatedAt: Date.now(),
      activeProfileId: snapshot.activeProfileId,
      global: snapshot.global,
      profiles: snapshot.profiles.map((p) => ({
        id: p.id,
        name: p.name,
        description: p.description,
        theme: p.theme,
        preferences: p.preferences,
        custom: p.custom,
        createdAtMs: p.createdAtMs,
        updatedAtMs: p.updatedAtMs,
      })),
    });
    writeFileSync(tmp, payload, { encoding: "utf8", mode: 0o600 });
    renameAtomicSync(tmp, target);
  } catch {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // ignore cleanup error
    }
    // Non-fatal: read-only projection for legacy Python consumers.
  }
}

function clearProjectionSnapshot(dataHome: string): void {
  try {
    rmSync(path.join(dataHome, CORE_SETTINGS_PROJECTION_FILE), { force: true });
  } catch {
    // ignore
  }
}

export function sharedSettingsHost(parts: SharedSettingsHostParts): SharedSettingsHost {
  let controller: AbortController | null = null;
  let activeStore: LensStoreTransport | null = null;
  let activeService: CoreSettingsService | null = null;
  let activeVisit: string | null = null;
  let unsubProjection: (() => void) | null = null;
  let stopped = false;
  let takeoverReport: LegacySettingsTakeoverReport | null = null;

  const warn = parts.warn ?? (() => {});

  async function syncProjection(service: CoreSettingsService): Promise<void> {
    try {
      const snapshot = await service.getSnapshot();
      writeProjectionSnapshot(parts.dataHome, snapshot, parts.bootToken);
    } catch {
      // ignore transient sync errors
    }
  }

  async function start(): Promise<boolean> {
    if (stopped) return false;
    if (activeService && activeVisit) return true;
    controller?.abort();
    controller = new AbortController();
    try {
      const store = await parts.storage({ signal: controller.signal });
      if (stopped || controller.signal.aborted) return false;
      const service = createCoreSettingsService({
        transport: store,
        onListenerError: () => warn("core_settings.change_stream_error"),
      });
      takeoverReport = await takeoverLegacySettings(parts.dataHome, store);
      if (takeoverReport.notice) {
        parts.onTakeoverNotice?.(takeoverReport.notice);
      }
      if (stopped || controller.signal.aborted) {
        service.stop();
        return false;
      }
      service.start();
      activeStore = store;
      activeService = service;
      activeVisit = `visit:${Date.now()}`;
      await syncProjection(service);
      unsubProjection = service.subscribe(() => {
        void syncProjection(service);
      });
      return true;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      warn(`core_settings.start_failed:${reason}`);
      console.warn("[sharedSettingsHost] start() failed:", reason);
      activeStore = null;
      activeService = null;
      activeVisit = null;
      clearProjectionSnapshot(parts.dataHome);
      return false;
    }
  }

  function stop(): void {
    stopped = true;
    unsubProjection?.();
    unsubProjection = null;
    activeService?.stop();
    activeStore = null;
    activeService = null;
    activeVisit = null;
    controller?.abort();
    controller = null;
    clearProjectionSnapshot(parts.dataHome);
  }

  function requireService(): CoreSettingsService {
    if (!activeService) {
      throw new LensStoreError("unavailable", "Core settings bridge is not active.");
    }
    return activeService;
  }

  const service: CoreSettingsCalls = {
    getSnapshot: () => requireService().getSnapshot(),
    getGlobalSettings: () => requireService().getGlobalSettings(),
    getSetting: (key) => requireService().getSetting(key),
    setSetting: (key, value, opts) => requireService().setSetting(key, value, opts),
    patchGlobalSettings: (patch, opts) => requireService().patchGlobalSettings(patch, opts),
    resetGlobalSettings: (opts) => requireService().resetGlobalSettings(opts),
    listProfiles: () => requireService().listProfiles(),
    getProfile: (id) => requireService().getProfile(id),
    getActiveProfile: () => requireService().getActiveProfile(),
    getEffectiveSettings: (profileId) => requireService().getEffectiveSettings(profileId),
    createProfile: (input, opts) => requireService().createProfile(input, opts),
    renameProfile: (id, name, opts) => requireService().renameProfile(id, name, opts),
    updateProfileSettings: (id, patch, opts) => requireService().updateProfileSettings(id, patch, opts),
    resetProfileSettings: (id, opts) => requireService().resetProfileSettings(id, opts),
    switchActiveProfile: (id, opts) => requireService().switchActiveProfile(id, opts),
    deleteProfile: (id, opts) => requireService().deleteProfile(id, opts),
    subscribe: (listener) => (activeService ? activeService.subscribe(listener) : () => {}),
    subscribeProfile: (id, listener) => (activeService ? activeService.subscribeProfile(id, listener) : () => {}),
    start: async () => { await start(); },
    stop: async () => { stop(); },
  };

  return {
    service,
    start,
    stop,
    visit: () => activeVisit,
    lastTakeover: () => takeoverReport,
    takeoverWindowLook: async (look: WindowLookSnapshot) => {
      if (!activeStore) {
        throw new LensStoreError("unavailable", "Core settings bridge is not active.");
      }
      const report = await takeoverWindowLook(activeStore, look);
      if (activeService && (report.status === "imported" || report.status === "resynced")) {
        await syncProjection(activeService);
      }
      return report;
    },
    retryPlugin: () => {
      if (!stopped && !activeVisit) void start();
    },
  };
}

/** Local settings host wired to this computer's Nexus `lens` plugin bridge. */
export const localSettingsHost = ({
  nexusHome,
  dataHome,
  bootToken,
  subscribeSaved,
  warn,
  onTakeoverNotice,
}: {
  nexusHome: string;
  dataHome: string;
  bootToken?: string | null;
  subscribeSaved?: Subscribe;
  warn?: (event: string) => void;
  onTakeoverNotice?: (notice: string) => void;
}): SharedSettingsHost => {
  let stopWatch: (() => void) | null = null;
  const host = sharedSettingsHost({
    dataHome,
    bootToken,
    warn,
    onTakeoverNotice,
    storage: ({ signal }) => {
      if (!nexusHome) {
        return Promise.reject(new LensStoreError("unavailable", "Nexus home is not configured."));
      }
      return pluginStore(lensPluginIpc(nexusHome), signal, subscribeSaved, {
        subject: CORE_SETTINGS_SCHEMA_SUBJECT,
        mutationId: "core.settings.schema.v2",
        tables: [...coreSettingsTables, ...coreTakeoverTables],
        checkDiscussionRules: false,
      });
    },
  });
  if (nexusHome) {
    stopWatch = onLocalGatewayChange(nexusHome, () => {
      host.retryPlugin();
    });
  }
  const baseStop = host.stop;
  return {
    ...host,
    stop() {
      stopWatch?.();
      stopWatch = null;
      baseStop();
    },
  };
};
