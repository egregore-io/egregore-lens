// @vitest-environment node
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { guardedStore } from "@/stores/threads/__tests__/guardedStore";
import { createProjectService, projectTables } from "@/projects/core";
import { coreTakeoverTables } from "./coreTakeover";
import { sharedProjectsHost, CORE_PROJECTS_PROJECTION_FILE } from "./sharedProjectsHost";
import { takeoverLegacyProjects } from "./takeoverLegacyProjects";

const projectSchemaSql = [...projectTables, ...coreTakeoverTables]
  .map((t) => {
    const cols = t.columns.map((c) => `"${c.name}" ${c.type}${"notNull" in c && c.notNull ? " NOT NULL" : ""}`);
    const uniq = (t.unique ?? []).map((u) => `UNIQUE(${u.map((c) => `"${c}"`).join(", ")})`);
    return `CREATE TABLE IF NOT EXISTS "${t.name}" (${[...cols, ...uniq].join(", ")});`;
  })
  .join("\n");

const memoryTransport = () => guardedStore(projectSchemaSql).client("lens");

const tempDirs: string[] = [];

function makeTempDataHome(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "lens-projects-takeover-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("takeoverLegacyProjects and sharedProjectsHost", () => {
  it("takes over existing projects read-only with exact IDs, survives restart, and keeps ui_cache.db untouched", async () => {
    const dataHome = makeTempDataHome();
    const dbPath = path.join(dataHome, "ui_cache.db");

    // Seed a legacy ui_cache.db with projects, folder resources, and member links.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { DatabaseSync } = require("node:sqlite") as {
      DatabaseSync: new (p: string) => { exec(sql: string): void; close(): void };
    };
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        icon TEXT,
        metadata_json TEXT,
        created_at REAL,
        updated_at REAL
      );
      CREATE TABLE project_resources (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        path TEXT,
        role TEXT,
        created_at REAL
      );
      CREATE TABLE project_runtime_links (
        project_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        role TEXT
      );
      INSERT INTO projects (id, name, icon, metadata_json, created_at, updated_at)
      VALUES ('proj_exact_001', 'Alpha', '🚀', '{"enabledPlugins":["lens.slides","lens.video"]}', 1000, 1001);
      INSERT INTO project_resources (id, project_id, kind, path, role, created_at)
      VALUES ('r1', 'proj_exact_001', 'folder', '/work/alpha', 'primary', 1000);
      INSERT INTO project_runtime_links (project_id, agent_id, role)
      VALUES ('proj_exact_001', 'agent_1', 'builder');
    `);
    db.close();

    const mtimeBefore = statSync(dbPath).mtimeMs;
    const transport = memoryTransport();

    // First host start: takes over legacy project with exact ID and writes projection.
    const host1 = sharedProjectsHost({
      dataHome,
      storage: async () => transport,
    });
    expect(await host1.start()).toBe(true);
    expect(host1.visit()).toBeTruthy();

    const list1 = await host1.projects.listProjects();
    expect(list1).toHaveLength(1);
    expect(list1[0].id).toBe("proj_exact_001");
    expect(list1[0].name).toBe("Alpha");
    expect(list1[0].picture).toBe("🚀");
    expect(list1[0].folder).toBe("/work/alpha");
    expect(list1[0].members.map(m => m.id)).toEqual(["agent_1"]);
    expect(list1[0].enabledPlugins).toEqual(["lens.slides", "lens.video"]);

    // Rename & create a new project; verify change events fire and projection updates.
    const events: string[] = [];
    const unsub = host1.projects.subscribeChanges(ev => events.push(`${ev.kind}:${ev.projectId}`));
    await host1.projects.updateProject("proj_exact_001", { expectedVersion: 1, name: "Alpha Renamed" });
    const created = await host1.projects.createProject({ name: "Beta", folder: "/work/beta" });
    unsub();

    expect(events).toEqual(["updated:proj_exact_001", `created:${created.id}`]);

    // Restart host against the same transport: takeover is idempotent, rename & new project survive.
    host1.stop();
    const host2 = sharedProjectsHost({
      dataHome,
      storage: async () => transport,
    });
    expect(await host2.start()).toBe(true);
    const list2 = await host2.projects.listProjects();
    expect(list2.map(p => [p.id, p.name])).toEqual([
      ["proj_exact_001", "Alpha Renamed"],
      [created.id, "Beta"],
    ]);

    const projection = JSON.parse(readFileSync(path.join(dataHome, CORE_PROJECTS_PROJECTION_FILE), "utf8"));
    expect(projection.projects.map((p: { name: string }) => p.name)).toEqual(["Alpha Renamed", "Beta"]);

    // Legacy ui_cache.db was never modified.
    expect(statSync(dbPath).mtimeMs).toBe(mtimeBefore);
    host2.stop();
  });

  it("returns false and keeps visit null when the bridge is unavailable (fallback to Python)", async () => {
    const dataHome = makeTempDataHome();
    const host = sharedProjectsHost({
      dataHome,
      storage: async () => {
        throw new Error("bridge offline");
      },
    });
    expect(await host.start()).toBe(false);
    expect(host.visit()).toBeNull();
    host.stop();
  });

  it("handles missing ui_cache.db cleanly", async () => {
    const dataHome = makeTempDataHome();
    const service = createProjectService({ transport: memoryTransport() });
    const report = await takeoverLegacyProjects(dataHome, service);
    expect(report).toEqual({ scanned: 0, imported: 0, skipped: 0, dbFound: false });
  });
});
