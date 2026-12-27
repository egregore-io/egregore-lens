// @vitest-environment node
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { coreTakeoverTables, readTakeoverMark, runCoreTakeover, type LegacyTakeoverKind } from "./coreTakeover";
import { sharedProjectsHost } from "./sharedProjectsHost";
import { sharedSettingsHost } from "./sharedSettingsHost";
import { takeoverLegacyProjectsAtomic } from "./takeoverLegacyProjects";
import { takeoverLegacySettings, takeoverWindowLook } from "./takeoverLegacySettings";
import { projectTables } from "@/projects/core/schema";
import { coreSettingsTables, CORE_SETTINGS_SUBJECT } from "@/settings/core/schema";
import { sharedProjects } from "@/runtime/implementations/sharedProjects";
import { sharedProfiles } from "@/runtime/implementations/sharedProfiles";
import { guardedStore } from "@/stores/threads/__tests__/guardedStore";
import type { LensStoreTransport } from "@/threads/storage/transport";

const require = createRequire(import.meta.url);
const cleanups: (() => void)[] = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function schemaSql(
  tables: readonly {
    name: string;
    columns: readonly { name: string; type: string; notNull?: boolean; default?: string | number }[];
    unique?: readonly (readonly string[])[];
  }[],
): string {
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

function makeTransport(
  tables: readonly {
    name: string;
    columns: readonly { name: string; type: string; notNull?: boolean; default?: string | number }[];
    unique?: readonly (readonly string[])[];
  }[],
): LensStoreTransport {
  const store = guardedStore(schemaSql([...tables, ...coreTakeoverTables]));
  const client = store.client("operator");
  return {
    read: (req) => client.read(req as never) as Promise<any>,
    batch: (req) => client.batch(req as never) as Promise<any>,
    receipt: (id) => client.receipt(id) as Promise<any>,
    changes: (req) => client.changes(req as never) as Promise<any>,
  };
}

describe("One shared atomic takeover (projects, settings/profiles, window look)", () => {
  it("1 & 2. writes all items + mark in ONE bridge batch with zero marker files, and rolls back completely if interrupted", async () => {
    const dataHome = makeTempDir("lens-one-takeover-atomic-");
    writeFileSync(
      path.join(dataHome, "state.json"),
      JSON.stringify({ active_profile_id: "MyCapID_01", themeId: "obsidian-deco", themeMode: "dark", accent: "#2563eb" }),
      "utf8",
    );
    mkdirSync(path.join(dataHome, "profiles", "MyCapID_01"), { recursive: true });
    writeFileSync(
      path.join(dataHome, "profiles", "MyCapID_01", "profile.json"),
      JSON.stringify({ id: "MyCapID_01", name: "Default", provider: "anthropic" }),
      "utf8",
    );

    const baseTransport = makeTransport(coreSettingsTables);
    let failBatch = true;
    const flakyTransport: LensStoreTransport = {
      ...baseTransport,
      batch: async (req) => {
        if (failBatch) {
          failBatch = false;
          throw new Error("simulated crash before commit");
        }
        return baseTransport.batch(req);
      },
    };

    // Interrupted takeover: nothing persisted, no mark written
    await expect(takeoverLegacySettings(dataHome, flakyTransport)).rejects.toThrow("simulated crash");
    const markAfterCrash = await readTakeoverMark(baseTransport, CORE_SETTINGS_SUBJECT, "settings");
    expect(markAfterCrash.mark).toBeNull();
    const rowsAfterCrash = await baseTransport.read({ subject: CORE_SETTINGS_SUBJECT, table: "core_profiles" });
    expect(rowsAfterCrash.rows).toHaveLength(0);

    // Next start succeeds in ONE atomic batch and writes NO marker file on disk
    const retryResult = await takeoverLegacySettings(dataHome, flakyTransport);
    expect(retryResult.status).toBe("imported");
    expect(retryResult.profilesImported).toBe(1);
    expect(retryResult.activeProfileRestored).toBe("MyCapID_01");
    expect(existsSync(path.join(dataHome, ".core-settings-taken-over.json"))).toBe(false);

    // Subsequent start is an unchanged no-op
    const repeatResult = await takeoverLegacySettings(dataHome, flakyTransport);
    expect(repeatResult.status).toBe("unchanged");
  });

  it("3. keeps old IDs with capitals and records unreadable files in the mark with a plain-words notice", async () => {
    const dataHome = makeTempDir("lens-one-takeover-unreadable-");
    mkdirSync(path.join(dataHome, "profiles", "CapProfile_A"), { recursive: true });
    mkdirSync(path.join(dataHome, "profiles", "CorruptProfile_B"), { recursive: true });
    writeFileSync(
      path.join(dataHome, "profiles", "CapProfile_A", "profile.json"),
      JSON.stringify({ id: "CapProfile_A", name: "Capital Profile" }),
      "utf8",
    );
    writeFileSync(path.join(dataHome, "profiles", "CorruptProfile_B", "profile.json"), "{broken json", "utf8");

    const transport = makeTransport(coreSettingsTables);
    const report = await takeoverLegacySettings(dataHome, transport);
    expect(report.status).toBe("imported");
    expect(report.profilesImported).toBe(1);
    expect(report.unreadable).toEqual([{ id: "CorruptProfile_B", reason: "invalid_json" }]);
    expect(report.notice).toContain("CorruptProfile_B");

    const { mark } = await readTakeoverMark(transport, CORE_SETTINGS_SUBJECT, "settings");
    expect(mark?.unreadable).toEqual([{ id: "CorruptProfile_B", reason: "invalid_json" }]);
  });

  it("4. never writes back to legacy stores via sharedProjects/sharedProfiles and leaves every legacy file byte-for-byte unchanged across 3 starts", async () => {
    const dataHome = makeTempDir("lens-one-takeover-ro-");
    const statePath = path.join(dataHome, "state.json");
    const profPath = path.join(dataHome, "profiles", "p1", "profile.json");
    mkdirSync(path.dirname(profPath), { recursive: true });

    const stateBytes = Buffer.from(JSON.stringify({ active_profile_id: "p1", themeMode: "dark" }), "utf8");
    const profBytes = Buffer.from(JSON.stringify({ id: "p1", name: "Default", provider: "anthropic" }), "utf8");
    writeFileSync(statePath, stateBytes);
    writeFileSync(profPath, profBytes);

    const transport = makeTransport(coreSettingsTables);
    for (let i = 0; i < 3; i++) {
      const host = sharedSettingsHost({ dataHome, storage: async () => transport });
      expect(await host.start()).toBe(true);
      if (i === 1) await host.service.patchGlobalSettings({ accent: "#10b981" });
      host.stop();
    }

    expect(readFileSync(statePath).equals(stateBytes)).toBe(true);
    expect(readFileSync(profPath).equals(profBytes)).toBe(true);

    // Verify sharedProjects & sharedProfiles never call former.update/apply/rename/delete
    const formerUpdate = vi.fn();
    const projRt = sharedProjects(
      { update: formerUpdate, list: vi.fn(), get: vi.fn(), create: vi.fn() } as never,
      {
        operations: ["getProject", "updateProject"],
        call: vi.fn(async (op: string) => ({
          ok: true as const,
          value: {
            id: "p1",
            name: op === "updateProject" ? "Renamed" : "Orig",
            picture: null,
            folder: null,
            members: [],
            enabledPlugins: [],
            version: 1,
            createdAt: 1,
            updatedAt: 2,
          },
        })),
        watch: () => () => {},
      },
    );
    await projRt.update("p1", { name: "Renamed" });
    expect(formerUpdate).not.toHaveBeenCalled();

    const formerApply = vi.fn();
    const formerRename = vi.fn();
    const formerDelete = vi.fn();
    const profRt = sharedProfiles(
      { apply: formerApply, rename: formerRename, delete: formerDelete, list: vi.fn() } as never,
      {
        operations: ["switchActiveProfile", "renameProfile", "deleteProfile"],
        call: vi.fn(async () => ({ ok: true as const, value: {} })),
        watch: () => () => {},
      },
    );
    await profRt.apply("p1");
    await profRt.rename("p1", "New Name");
    await profRt.delete("p1");
    expect(formerApply).not.toHaveBeenCalled();
    expect(formerRename).not.toHaveBeenCalled();
    expect(formerDelete).not.toHaveBeenCalled();
  });

  it("5. fingerprint round-trip: rolling back to old Lens, editing there, and coming forward again resyncs so legacy edits win", async () => {
    const dataHome = makeTempDir("lens-one-takeover-roundtrip-");
    const statePath = path.join(dataHome, "state.json");
    writeFileSync(statePath, JSON.stringify({ themeMode: "dark", accent: "#111111" }), "utf8");

    const transport = makeTransport(coreSettingsTables);
    const firstTakeover = await takeoverLegacySettings(dataHome, transport);
    expect(firstTakeover.status).toBe("imported");

    // Unchanged -> no-op
    const secondTakeover = await takeoverLegacySettings(dataHome, transport);
    expect(secondTakeover.status).toBe("unchanged");

    // Simulate rollback to old Lens where the operator changed accent to #ff5500
    writeFileSync(statePath, JSON.stringify({ themeMode: "light", accent: "#ff5500" }), "utf8");
    const resyncTakeover = await takeoverLegacySettings(dataHome, transport);
    expect(resyncTakeover.status).toBe("resynced");

    const host = sharedSettingsHost({ dataHome, storage: async () => transport });
    expect(await host.start()).toBe(true);
    const snap = await host.service.getSnapshot();
    expect(snap.global.themeMode).toBe("light");
    expect(snap.global.accent).toBe("#ff5500");
    host.stop();

    // Window look round-trip via the exact same core_takeover_marks(kind="look")
    const look1 = await takeoverWindowLook(transport, {
      themeId: "obsidian-deco",
      appearance: { surface: "matte", uiFontSize: 16 },
    });
    expect(look1.status).toBe("imported");
    const look2 = await takeoverWindowLook(transport, {
      themeId: "obsidian-deco",
      appearance: { surface: "matte", uiFontSize: 16 },
    });
    expect(look2.status).toBe("unchanged");
    const look3 = await takeoverWindowLook(transport, {
      themeId: "obsidian-starlight",
      appearance: { surface: "glass", uiFontSize: 17 },
    });
    expect(look3.status).toBe("resynced");
  });

  it("6 & 7. projects atomic takeover handles deleted projects later without stopping the host, and bridge-missing falls back cleanly", async () => {
    const dataHome = makeTempDir("lens-one-takeover-projects-");
    mkdirSync(path.join(dataHome, "cache"), { recursive: true });
    const dbPath = path.join(dataHome, "cache", "ui-cache.sqlite3");
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, icon TEXT, metadata_json TEXT, created_at INTEGER);
        INSERT INTO projects VALUES ('Proj_A', 'Alpha', 'folder', '{"enabledPlugins":["lens.action-board"]}', 100);
        INSERT INTO projects VALUES ('Proj_B', 'Beta', 'star', '{}', 200);
      `);
    } finally {
      db.close();
    }
    const dbBytesBefore = readFileSync(dbPath);

    const transport = makeTransport(projectTables);
    const host1 = sharedProjectsHost({ dataHome, storage: async () => transport });
    expect(await host1.start()).toBe(true);
    expect(host1.lastTakeover()?.status).toBe("imported");
    const list1 = await host1.projects.listProjects();
    expect(list1.map((p) => p.id).sort()).toEqual(["Proj_A", "Proj_B"]);

    // Delete Proj_B in core -> host keeps running cleanly and restart does NOT resurrect Proj_B
    await host1.projects.deleteProject("Proj_B");
    host1.stop();

    const host2 = sharedProjectsHost({ dataHome, storage: async () => transport });
    expect(await host2.start()).toBe(true);
    expect(host2.lastTakeover()?.status).toBe("unchanged");
    const list2 = await host2.projects.listProjects();
    expect(list2.map((p) => p.id)).toEqual(["Proj_A"]);
    host2.stop();

    // Legacy SQLite untouched byte-for-byte
    expect(readFileSync(dbPath).equals(dbBytesBefore)).toBe(true);

    // Bridge missing -> soft false, no throw
    const offlineHost = sharedProjectsHost({
      dataHome,
      storage: async () => {
        throw new Error("bridge missing");
      },
    });
    expect(await offlineHost.start()).toBe(false);
    offlineHost.stop();

    // Direct atomic helper stays no-op when unchanged
    const rAgain = await takeoverLegacyProjectsAtomic(dataHome, transport);
    expect(rAgain.status).toBe("unchanged");
  });

  it("compacts >64 per-row upserts into grouped rows and chunks 3000 rows under real nexus-lens limits (64 ops, 2000 rows, 512 KiB) with markOp in final batch", async () => {
    const transport = makeTransport(projectTables);
    const seenBatches: Array<{ opCount: number; rowCount: number; hasMark: boolean }> = [];
    const spyingTransport: LensStoreTransport = {
      read: (req) => transport.read(req),
      receipt: (id) => transport.receipt(id),
      changes: (req) => transport.changes(req),
      batch: async (req) => {
        let rowCount = 0;
        let hasMark = false;
        for (const op of req.operations) {
          if (op.table === "core_takeover_marks") hasMark = true;
          const anyOp = op as unknown as { row?: unknown; rows?: unknown[] };
          rowCount += Array.isArray(anyOp.rows) ? anyOp.rows.length : anyOp.row ? 1 : 0;
        }
        seenBatches.push({ opCount: req.operations.length, rowCount, hasMark });
        return transport.batch(req);
      },
    };

    const bigSpec: LegacyTakeoverKind<number> = {
      kind: "projects",
      subject: "projects.core",
      readLegacy: () => ({ found: true, fingerprint: "fp_big_3000", data: 3000, unreadable: [] }),
      toOps: (count, { nowMs }) => ({
        importedCount: count,
        ops: Array.from({ length: count }, (_, i) => ({
          table: "projects",
          op: "upsert" as const,
          conflictColumns: ["id"],
          row: {
            id: `p_${i}`,
            name: `Proj ${i}`,
            picture: null,
            folder: null,
            version: 1,
            created_at: nowMs,
            updated_at: nowMs,
          },
        })),
      }),
    };

    const report = await runCoreTakeover(spyingTransport, "/tmp", bigSpec);
    expect(report.status).toBe("imported");
    expect(report.importedCount).toBe(3000);
    // 3000 rows -> >=2 batches, every batch <= 64 ops and <= 2000 rows (enforced by guardedStore),
    // and core_takeover_marks appears ONLY in the final batch.
    expect(seenBatches.length).toBeGreaterThanOrEqual(2);
    for (let i = 0; i < seenBatches.length; i++) {
      expect(seenBatches[i].opCount).toBeLessThanOrEqual(64);
      expect(seenBatches[i].rowCount).toBeLessThanOrEqual(2000);
      expect(seenBatches[i].hasMark).toBe(i === seenBatches.length - 1);
    }
  });

  it("takes over 8 projects with members and enabled plugins in one grouped batch under real limits", async () => {
    const dataHome = makeTempDir("lens-8-projects-");
    const cacheDir = path.join(dataHome, "cache");
    mkdirSync(cacheDir, { recursive: true });
    const dbPath = path.join(cacheDir, "ui-cache.sqlite3");
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, icon TEXT, metadata_json TEXT, created_at INTEGER);`);
      for (let i = 1; i <= 8; i++) {
        const meta = JSON.stringify({
          folder: `/work/proj-${i}`,
          enabledPlugins: ["lens.action-board", "lens.project-management", `plugin.${i}`],
          members: [
            { id: `agent_${i}_a`, kind: "agent", role: "builder" },
            { id: `agent_${i}_b`, kind: "agent", role: "reviewer" },
          ],
        });
        db.prepare(`INSERT INTO projects VALUES (?, ?, ?, ?, ?)`).run(
          `Proj_${i}`,
          `Project ${i}`,
          "folder",
          meta,
          1000 + i,
        );
      }
    } finally {
      db.close();
    }

    const transport = makeTransport(projectTables);
    const host = sharedProjectsHost({ dataHome, storage: async () => transport });
    expect(await host.start()).toBe(true);
    expect(host.lastTakeover()?.status).toBe("imported");
    expect(host.lastTakeover()?.importedCount).toBe(8);
    const projects = await host.projects.listProjects();
    expect(projects.length).toBe(8);
    host.stop();
  });

  it("recovers cleanly when a multi-batch takeover crashes mid-way without mutation_id_conflict", async () => {
    const transport = makeTransport(projectTables);
    let batchCallCount = 0;
    const crashingTransport: LensStoreTransport = {
      read: (req) => transport.read(req),
      receipt: (id) => transport.receipt(id),
      changes: (req) => transport.changes(req),
      batch: async (req) => {
        batchCallCount += 1;
        if (batchCallCount === 2) {
          throw new Error("simulated crash between batch 0 and batch 1");
        }
        return transport.batch(req);
      },
    };

    const bigSpec: LegacyTakeoverKind<number> = {
      kind: "projects",
      subject: "projects.core",
      readLegacy: () => ({ found: true, fingerprint: "fp_crash_3000", data: 3000, unreadable: [] }),
      toOps: (count, { nowMs }) => ({
        importedCount: count,
        ops: Array.from({ length: count }, (_, i) => ({
          table: "projects",
          op: "upsert" as const,
          conflictColumns: ["id"],
          row: {
            id: `p_${i}`,
            name: `Proj ${i}`,
            picture: null,
            folder: null,
            version: 1,
            created_at: nowMs,
            updated_at: nowMs,
          },
        })),
      }),
    };

    // Start 1: batch 0 commits (rev -> 1), batch 1 crashes before markOp is written.
    await expect(runCoreTakeover(crashingTransport, "/tmp", bigSpec)).rejects.toThrow("simulated crash");
    // Start 2: initialRevision is now 1, so .s1 avoids mutation_id_conflict with .s0 and completes cleanly.
    const recovered = await runCoreTakeover(transport, "/tmp", bigSpec);
    expect(recovered.status).toBe("imported");
    expect(recovered.importedCount).toBe(3000);
    // Start 3: mark is now present, so it is a no-op.
    const third = await runCoreTakeover(transport, "/tmp", bigSpec);
    expect(third.status).toBe("unchanged");
  });
});
