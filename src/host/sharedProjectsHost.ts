import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  PROJECTS_SCHEMA_SUBJECT,
  projectTables,
  type Project,
} from "@/projects/core/schema";
import { createProjectService, type ProjectService } from "@/projects/core/service";
import { LensStoreError, type LensStoreTransport } from "@/threads/storage/transport";
import { lensPluginIpc } from "./lensPluginIpc";
import { onLocalGatewayChange } from "./localGateway";
import type { Subscribe } from "./pluginEvents";
import { pluginStore } from "./pluginStore";
import { coreTakeoverTables, type CoreTakeoverReport } from "./coreTakeover";
import { takeoverLegacyProjectsAtomic } from "./takeoverLegacyProjects";

export const CORE_PROJECTS_PROJECTION_FILE = "core-projects.json";

export interface SharedProjectsHostParts {
  readonly dataHome: string;
  readonly bootToken?: string | null;
  readonly storage: (options: { signal: AbortSignal }) => Promise<LensStoreTransport>;
  readonly warn?: (event: string) => void;
  readonly onTakeoverNotice?: (notice: string) => void;
}

export interface SharedProjectsHost {
  readonly projects: ProjectService;
  start(): Promise<boolean>;
  stop(): void;
  visit(): string | null;
  lastTakeover(): CoreTakeoverReport | null;
  pluginRequired(): boolean;
  tooOld(): boolean;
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
  projects: readonly Project[],
  bootToken?: string | null,
): void {
  const target = path.join(dataHome, CORE_PROJECTS_PROJECTION_FILE);
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  try {
    mkdirSync(dataHome, { recursive: true });
    const payload = JSON.stringify({
      version: 1,
      bootToken: bootToken || process.env.LENS_CORE_BOOT_TOKEN || null,
      updatedAt: Date.now(),
      projects: projects.map(p => ({
        id: p.id,
        name: p.name,
        picture: p.picture,
        folder: p.folder,
        members: p.members,
        enabledPlugins: p.enabledPlugins,
        version: p.version,
        createdAt: p.createdAt,
        updatedAt: p.updatedAt,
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
    // Non-fatal: projection file is a read-only mirror for legacy Python consumers.
  }
}

function clearProjectionSnapshot(dataHome: string): void {
  try {
    rmSync(path.join(dataHome, CORE_PROJECTS_PROJECTION_FILE), { force: true });
  } catch {
    // ignore
  }
}

export function sharedProjectsHost(parts: SharedProjectsHostParts): SharedProjectsHost {
  let controller: AbortController | null = null;
  let activeService: ProjectService | null = null;
  let activeVisit: string | null = null;
  let needPlugin = false;
  let needNewerNexus = false;
  let unsubProjection: (() => void) | null = null;
  let stopped = false;
  let takeoverReport: CoreTakeoverReport | null = null;

  const warn = parts.warn ?? (() => {});

  async function syncProjection(service: ProjectService): Promise<void> {
    try {
      const list = await service.listProjects();
      writeProjectionSnapshot(parts.dataHome, list, parts.bootToken);
    } catch {
      // ignore transient sync error
    }
  }

  async function start(): Promise<boolean> {
    if (stopped) return false;
    if (activeService && activeVisit) return true;
    controller?.abort();
    controller = new AbortController();
    needPlugin = false;
    needNewerNexus = false;
    try {
      const store = await parts.storage({ signal: controller.signal });
      if (stopped || controller.signal.aborted) return false;
      const service = createProjectService({
        transport: store,
        onError: () => warn("projects.shared.change_stream_error"),
      });
      takeoverReport = await takeoverLegacyProjectsAtomic(parts.dataHome, store);
      if (takeoverReport.notice) {
        parts.onTakeoverNotice?.(takeoverReport.notice);
      }
      if (stopped || controller.signal.aborted) {
        service.stop();
        return false;
      }
      service.start();
      activeService = service;
      activeVisit = `visit:${Date.now()}`;
      await syncProjection(service);
      unsubProjection = service.subscribeChanges(() => {
        void syncProjection(service);
      });
      return true;
    } catch (error) {
      if (error instanceof LensStoreError) {
        if (error.kind === "plugin_required") needPlugin = true;
        else if (error.kind === "nexus_too_old") needNewerNexus = true;
      }
      const reason = error instanceof Error ? error.message : String(error);
      warn(`projects.shared.start_failed:${reason}`);
      console.warn("[sharedProjectsHost] start() failed:", reason);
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
    activeService = null;
    activeVisit = null;
    controller?.abort();
    controller = null;
    clearProjectionSnapshot(parts.dataHome);
  }

  function requireService(): ProjectService {
    if (!activeService) {
      throw new LensStoreError("unavailable", "Core projects bridge is not active.");
    }
    return activeService;
  }

  const projects: ProjectService = {
    listProjects: () => requireService().listProjects(),
    getProject: (id) => requireService().getProject(id),
    getProjectEnabledPlugins: (id) => requireService().getProjectEnabledPlugins(id),
    createProject: (input) => requireService().createProject(input),
    updateProject: (id, input) => requireService().updateProject(id, input),
    deleteProject: (id, input) => requireService().deleteProject(id, input),
    addMember: (id, input) => requireService().addMember(id, input),
    removeMember: (id, input) => requireService().removeMember(id, input),
    enablePlugin: (id, input) => requireService().enablePlugin(id, input),
    disablePlugin: (id, input) => requireService().disablePlugin(id, input),
    subscribeChanges: (listener) => activeService ? activeService.subscribeChanges(listener) : () => {},
    subscribeProject: (id, listener) => activeService ? activeService.subscribeProject(id, listener) : () => {},
    start: () => { void start(); },
    stop,
  };

  return {
    projects,
    start,
    stop,
    visit: () => activeVisit,
    lastTakeover: () => takeoverReport,
    pluginRequired: () => needPlugin,
    tooOld: () => needNewerNexus,
    retryPlugin: () => {
      if (!stopped && !activeVisit) void start();
    },
  };
}

/** Local projects host wired to this computer's Nexus `lens` plugin bridge. */
export const localProjectsHost = ({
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
}): SharedProjectsHost => {
  let stopWatch: (() => void) | null = null;
  const host = sharedProjectsHost({
    dataHome,
    bootToken,
    warn,
    onTakeoverNotice,
    storage: ({ signal }) => {
      if (!nexusHome) {
        return Promise.reject(new LensStoreError("unavailable", "Nexus home is not configured."));
      }
      return pluginStore(lensPluginIpc(nexusHome), signal, subscribeSaved, {
        subject: PROJECTS_SCHEMA_SUBJECT,
        mutationId: "projects.schema.v2",
        tables: [...projectTables, ...coreTakeoverTables],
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
