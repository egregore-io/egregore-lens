// @vitest-environment node
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { coreTakeoverTables } from "./coreTakeover";
import { applyLegacyNeedsYouTakeover } from "./needsYou/takeover";
import { createNeedsYouService } from "./needsYou/needsYouStore";
import { needsYouTables } from "./needsYou/needsYouTables";
import { sharedProjectsHost } from "./sharedProjectsHost";
import { sharedSettingsHost } from "./sharedSettingsHost";
import { createCoreSettingsService } from "@/settings/core/service";
import { coreSettingsTables } from "@/settings/core/schema";
import { projectTables } from "@/projects/core/schema";
import { guardedStore } from "@/stores/threads/__tests__/guardedStore";
import { LensStoreError, type LensStoreTransport } from "@/threads/storage/transport";
import { takeoverLegacySettings } from "./takeoverLegacySettings";

const require = createRequire(import.meta.url);
const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function schemaSql(tables: readonly { name: string; columns: readonly { name: string; type: string; notNull?: boolean; default?: string | number }[]; unique?: readonly (readonly string[])[] }[]): string {
  return tables
    .map((table) => {
      const cols = table.columns.map((col) => {
        const parts = [`"${col.name}"`, col.type];
        if (col.notNull) parts.push("NOT NULL");
        if (col.default !== undefined) parts.push(`DEFAULT '${col.default}'`);
        return parts.join(" ");
      });
      const uniq = (table.unique ?? []).map((keys) => `UNIQUE(${keys.map((k) => `"${k}"`).join(", ")})`);
      return `CREATE TABLE IF NOT EXISTS "${table.name}" (${[...cols, ...uniq].join(", ")});`;
    })
    .join("\n");
}

function transportFor(tables: readonly { name: string; columns: readonly { name: string; type: string; notNull?: boolean; default?: string | number }[]; unique?: readonly (readonly string[])[] }[]): LensStoreTransport {
  const store = guardedStore(schemaSql([...tables, ...coreTakeoverTables]));
  const client = store.client("operator");
  return {
    read: (req) => client.read(req as never) as Promise<any>,
    batch: (req) => client.batch(req as never) as Promise<any>,
    receipt: (id) => client.receipt(id) as Promise<any>,
    changes: (req) => client.changes(req as never) as Promise<any>,
  };
}

describe("core readiness, takeover, lazy sqlite, and worker lifecycle", () => {
  it("takes over legacy Needs You items from cache/ui-cache.sqlite3", async () => {
    const dataHome = makeTempDir("lens-needs-you-takeover-");
    const cacheDir = path.join(dataHome, "cache");
    mkdirSync(cacheDir, { recursive: true });
    const dbPath = path.join(cacheDir, "ui-cache.sqlite3");

    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE needs_you_items (
          id TEXT PRIMARY KEY,
          type TEXT NOT NULL,
          status TEXT NOT NULL,
          project_id TEXT,
          agent_id TEXT NOT NULL,
          reason TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
        INSERT INTO needs_you_items (id, type, status, project_id, agent_id, reason, created_at)
        VALUES ('ny-1', 'action', 'open', 'proj-1', 'a_test', 'Approve deploy', 1000);
      `);
    } finally {
      db.close();
    }

    const store = transportFor([...needsYouTables, ...coreTakeoverTables]);
    const service = createNeedsYouService(store);
    const result = await applyLegacyNeedsYouTakeover(store, dataHome);
    expect(result.status).toBe("imported");
    expect(result.importedCount).toBe(1);
    const listed = await service.list();
    expect(listed.items.map((item) => item.id)).toEqual(["ny-1"]);
    expect(listed.items[0].created_at).toBe(1000);
  });

  it("does not overwrite core settings on subsequent starts after one-time takeover", async () => {
    const dataHome = makeTempDir("lens-settings-marker-");
    writeFileSync(
      path.join(dataHome, "state.json"),
      JSON.stringify({ themeMode: "light", accent: "#111111" }),
      "utf8",
    );

    const transport = transportFor(coreSettingsTables);
    const service = createCoreSettingsService({ transport });
    const first = await takeoverLegacySettings(dataHome, transport);
    expect(first.stateFound).toBe(true);
    expect((await service.getSetting("themeMode"))?.value).toBe("light");

    await service.setSetting("themeMode", "dark");
    const second = await takeoverLegacySettings(dataHome, transport);
    expect(second.status).toBe("unchanged");
    expect((await service.getSetting("themeMode"))?.value).toBe("dark");
  });

  it("keeps node:sqlite lazy in logs and search modules and wires worker search and close", () => {
    const repoRoot = path.resolve(__dirname, "../..");
    const logsSrc = readFileSync(path.join(repoRoot, "src/host/logs/nexusLogsDb.ts"), "utf8");
    const searchSrc = readFileSync(path.join(repoRoot, "src/host/search/textSearch.ts"), "utf8");
    const mainSrc = readFileSync(path.join(repoRoot, "electron/main.cjs"), "utf8");

    expect(logsSrc).not.toMatch(/^\s*import\s*\{[^}]*DatabaseSync[^}]*\}\s*from\s*["']node:sqlite["']/m);
    expect(searchSrc).not.toMatch(/^\s*import\s*\{[^}]*DatabaseSync[^}]*\}\s*from\s*["']node:sqlite["']/m);
    expect(mainSrc).toContain("core.ioWorker.runSearch");
    expect(mainSrc).toContain("coreIoStopper");
    expect(mainSrc).toContain("worker.close()");
  });

  it("passes long-lived visit signal (no 2.5s abort) and recovers when Nexus becomes ready later", async () => {
    const dataHome = makeTempDir("lens-late-nexus-");
    let nexusReady = false;
    const captured: { projectSignal: AbortSignal | null; settingsSignal: AbortSignal | null } = {
      projectSignal: null,
      settingsSignal: null,
    };

    const projTransport = transportFor(projectTables);
    const settingsTransport = transportFor(coreSettingsTables);

    const projectsHost = sharedProjectsHost({
      dataHome,
      storage: async ({ signal }) => {
        captured.projectSignal = signal;
        if (!nexusReady) {
          throw new LensStoreError("unavailable", "Nexus starting");
        }
        return projTransport;
      },
    });
    const settingsHost = sharedSettingsHost({
      dataHome,
      storage: async ({ signal }) => {
        captured.settingsSignal = signal;
        if (!nexusReady) {
          throw new LensStoreError("unavailable", "Nexus starting");
        }
        return settingsTransport;
      },
    });
    cleanups.push(() => projectsHost.stop());
    cleanups.push(() => settingsHost.stop());

    // Initial startup before Nexus is ready fails cleanly without killing the host.
    expect(await projectsHost.start()).toBe(false);
    expect(await settingsHost.start()).toBe(false);
    expect(projectsHost.visit()).toBeNull();
    expect(settingsHost.visit()).toBeNull();

    // Now Nexus becomes ready later; both hosts come online via retry/start.
    nexusReady = true;
    expect(await projectsHost.start()).toBe(true);
    expect(await settingsHost.start()).toBe(true);
    expect(projectsHost.visit()).not.toBeNull();
    expect(settingsHost.visit()).not.toBeNull();
    expect(captured.projectSignal?.aborted).toBe(false);
    expect(captured.settingsSignal?.aborted).toBe(false);

    const created = await projectsHost.projects.createProject({ name: "After Boot" });
    expect(created.name).toBe("After Boot");
    await settingsHost.service.setSetting("themeMode", "dark");
    expect((await settingsHost.service.getSetting("themeMode"))?.value).toBe("dark");
  });

  it("keeps Electron sharedProjects and coreSettings wrappers usable after initial false start", async () => {
    const repoRoot = path.resolve(__dirname, "../..");
    const { createSharedProjects } = require(path.join(repoRoot, "electron/sharedProjects.cjs"));
    const { createCoreSettingsHost } = require(path.join(repoRoot, "electron/coreSettings.cjs"));

    let ready = false;
    let visit: string | null = null;
    const projWrapper = createSharedProjects({
      load: () => ({
        localProjectsHost: () => ({
          projects: { listProjects: async () => [{ id: "p1", name: "Recovered" }] },
          start: async () => {
            if (!ready) return false;
            visit = "v-proj";
            return true;
          },
          stop: () => {},
          visit: () => visit,
          pluginRequired: () => false,
          tooOld: () => false,
        }),
      }),
    });

    let settingsVisit: string | null = null;
    const settingsWrapper = createCoreSettingsHost({
      load: () => ({
        service: { getSetting: async () => "dark" },
        start: async () => {
          if (!ready) return false;
          settingsVisit = "v-settings";
          return true;
        },
        stop: () => {},
        visit: () => settingsVisit,
      }),
    });

    await projWrapper.start();
    await settingsWrapper.start();

    // Nexus becomes ready later — event-driven retry brings both online.
    ready = true;
    await projWrapper.retryPlugin();
    await settingsWrapper.retryPlugin();

    expect(await projWrapper.call("listProjects", [])).toEqual({
      ok: true,
      value: [{ id: "p1", name: "Recovered" }],
    });
    expect(await settingsWrapper.call("getSetting", ["themeMode"])).toEqual({
      ok: true,
      value: "dark",
    });
  });
});
