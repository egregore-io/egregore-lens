import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { LensStoreError, type LensFilter, type LensRow, type LensWriteOp } from "@/threads/storage/transport";
import type { PluginCall } from "@/host/pluginStore";
import {
  applyLegacyPluginTakeover,
  createPluginRegistryService,
  filesystemManifestSource,
  legacyRegistryDbPath,
  openPluginRegistryStore,
  PLUGIN_SCHEMA_MUTATION_ID,
} from "./index";

/**
 * In-memory 5-call bridge (tables, read, batch, receipt, changes) faithful to lens.db semantics.
 */
function createFakeBridge() {
  const tables = new Map<string, LensRow[]>();
  const uniqueKeys = new Map<string, readonly (readonly string[])[]>();
  const revisions = new Map<string, number>();
  const receipts = new Map<string, LensRow>();
  let seq = 0;
  const bootEpoch = "boot-test-1";

  function matches(row: LensRow, filters: readonly LensFilter[] = []): boolean {
    return filters.every((f) => {
      const val = row[f.col];
      switch (f.op) {
        case "eq": return val === f.value;
        case "ne": return val !== f.value;
        case "is_null": return val === null || val === undefined;
        case "is_not_null": return val !== null && val !== undefined;
        case "in": return Array.isArray(f.value) && f.value.includes(val);
        default: return true;
      }
    });
  }

  const call: PluginCall = async (method, args) => {
    if (method === "tables") {
      const decls = args.tables as Array<{ name: string; unique?: readonly (readonly string[])[] }>;
      for (const d of decls) {
        if (!tables.has(d.name)) tables.set(d.name, []);
        if (d.unique) uniqueKeys.set(d.name, d.unique);
      }
      return {
        subject: args.subject,
        mutationId: args.mutationId,
        revision: 1,
        seq: ++seq,
        committedAtMs: Date.now(),
        bootEpoch,
      };
    }
    if (method === "read") {
      const table = String(args.table);
      const subject = String(args.subject);
      const list = [...(tables.get(table) ?? [])].filter((r) =>
        matches(r, args.filter as readonly LensFilter[] | undefined),
      );
      const orderBy = args.orderBy as Array<{ col: string; dir?: "asc" | "desc" }> | undefined;
      if (orderBy?.length) {
        const [{ col, dir }] = orderBy;
        list.sort((a, b) => {
          const cmp = String(a[col] ?? "").localeCompare(String(b[col] ?? ""));
          return dir === "desc" ? -cmp : cmp;
        });
      }
      return {
        rows: list.map((r) => ({ ...r })),
        truncated: false,
        revision: revisions.get(subject) ?? 0,
        seq,
        elapsedMs: 1,
        bootEpoch,
      };
    }
    if (method === "batch") {
      const subject = String(args.subject);
      const mutationId = String(args.mutationId);
      const expected = Number(args.expectedRevision);
      const current = revisions.get(subject) ?? 0;
      if (receipts.has(mutationId)) return receipts.get(mutationId)!;
      if (expected !== current) {
        throw new LensStoreError("stale_revision", `Expected ${expected}, got ${current}`);
      }
      const ops = args.operations as readonly LensWriteOp[];
      const operationChanges: number[] = [];
      for (const op of ops) {
        const list = tables.get(op.table);
        if (!list) throw new LensStoreError("invalid_params", `Unknown table ${op.table}`);
        if (op.op === "upsert") {
          const rows = "rows" in op && op.rows ? op.rows : [op.row!];
          let count = 0;
          for (const row of rows) {
            const idx = list.findIndex((existing) =>
              op.conflictColumns.every((col) => existing[col] === row[col]),
            );
            if (idx >= 0) list[idx] = { ...list[idx], ...row };
            else list.push({ ...row });
            count++;
          }
          operationChanges.push(count);
        } else if (op.op === "update") {
          let count = 0;
          for (let i = 0; i < list.length; i++) {
            if (matches(list[i]!, op.filter)) {
              list[i] = { ...list[i], ...op.set };
              count++;
            }
          }
          operationChanges.push(count);
        } else if (op.op === "insert") {
          const rows = "rows" in op && op.rows ? op.rows : [op.row!];
          for (const row of rows) list.push({ ...row });
          operationChanges.push(rows.length);
        } else if (op.op === "delete") {
          const before = list.length;
          const kept = list.filter((r) => !matches(r, op.filter));
          tables.set(op.table, kept);
          operationChanges.push(before - kept.length);
        }
      }
      const nextRev = current + 1;
      revisions.set(subject, nextRev);
      seq++;
      const res = {
        subject,
        mutationId,
        seq,
        revision: nextRev,
        committedAtMs: Date.now(),
        operationChanges,
        queueWaitMs: 0,
        elapsedMs: 1,
        bootEpoch,
      };
      receipts.set(mutationId, res);
      return res;
    }
    if (method === "receipt") {
      const r = receipts.get(String(args.mutationId));
      return r ? { found: true, receipt: r, bootEpoch } : { found: false, receipt: null, bootEpoch };
    }
    return {
      gap: false,
      reason: null,
      events: [],
      nextSeq: seq,
      latestSeq: seq,
      currentRevision: 0,
      bootEpoch,
    };
  };

  return { call, tables };
}

function makeManifest(id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    name: id,
    version: "1.0.0",
    capabilities: [],
    contributes: {},
    ...extra,
  };
}

describe("Electron core plugin registry over the bridge", () => {
  it("scans the real bundled plugins directory without Python and preserves requirements", async () => {
    const bridge = createFakeBridge();
    const store = await openPluginRegistryStore(bridge.call);
    const registry = createPluginRegistryService(store);
    const pluginsDir = path.resolve(process.cwd(), "plugins");

    const snap = await registry.syncCatalog(filesystemManifestSource(pluginsDir));
    const ids = snap.plugins.map((p) => p.pluginId);
    expect(ids).toContain("lens.nexus");
    expect(ids).toContain("lens.action-board");
    expect(ids).toContain("lens.video");
    expect(ids).toContain("lens.slides");

    const nexus = snap.plugins.find((p) => p.pluginId === "lens.nexus")!;
    expect(nexus.isCore).toBe(true);
    expect(nexus.status).toBe("ready");
    expect(snap.activationOrder[0]).toBe("lens.nexus");

    const video = snap.plugins.find((p) => p.pluginId === "lens.video")!;
    expect(video.requirements.optionalPlugins).toContain("lens.nexus");
    expect(video.requirements.capabilities).toContain("storage");
  });

  it("enforces dependency resolution, core protection, cascade disable, and operator choice persistence", async () => {
    const bridge = createFakeBridge();
    const store = await openPluginRegistryStore(bridge.call);
    const registry = createPluginRegistryService(store);
    const source = () => [
      { folder: "lens.nexus", raw: makeManifest("lens.nexus") },
      { folder: "lens.base", raw: makeManifest("lens.base") },
      { folder: "lens.child", raw: makeManifest("lens.child", { requires: ["lens.base"] }) },
      { folder: "lens.broken", raw: { id: "BAD ID" } },
    ];

    const initial = await registry.syncCatalog(source);
    expect(initial.plugins.find((p) => p.pluginId === "lens.broken")?.status).toBe("error");
    expect(initial.activationOrder).toEqual(["lens.nexus", "lens.base", "lens.child"]);

    // Core modules can never be disabled.
    await expect(registry.disable("lens.nexus")).rejects.toMatchObject({ code: "core_plugin" });

    // Disabling a dependency with an enabled dependent fails unless cascade=true.
    await expect(registry.disable("lens.base")).rejects.toMatchObject({
      code: "has_enabled_dependents",
      details: ["lens.child"],
    });

    const afterCascade = await registry.disable("lens.base", { cascade: true });
    expect(afterCascade.plugins.find((p) => p.pluginId === "lens.base")?.status).toBe("disabled");
    expect(afterCascade.plugins.find((p) => p.pluginId === "lens.child")?.status).toBe("disabled");

    // Re-syncing catalog preserves operator's disabled choices.
    const afterResync = await registry.syncCatalog(source);
    expect(afterResync.plugins.find((p) => p.pluginId === "lens.base")?.enabled).toBe(false);
    expect(afterResync.plugins.find((p) => p.pluginId === "lens.child")?.enabled).toBe(false);

    // Enabling child without enableDependencies fails; with enableDependencies enables both.
    await expect(registry.enable("lens.child")).rejects.toMatchObject({
      code: "disabled_dependencies",
      details: ["lens.base"],
    });
    const afterEnable = await registry.enable("lens.child", { enableDependencies: true });
    expect(afterEnable.plugins.find((p) => p.pluginId === "lens.base")?.status).toBe("ready");
    expect(afterEnable.plugins.find((p) => p.pluginId === "lens.child")?.status).toBe("ready");
  });

  it("isolates cross-plugin data access with explicit grants and computes project-scoped enabled plugins", async () => {
    const bridge = createFakeBridge();
    const store = await openPluginRegistryStore(bridge.call);
    const registry = createPluginRegistryService(store);
    const listener = vi.fn();
    const unsub = registry.subscribe(listener);

    await registry.syncCatalog(() => [
      { folder: "lens.nexus", raw: makeManifest("lens.nexus") },
      { folder: "lens.alpha", raw: makeManifest("lens.alpha") },
      { folder: "lens.beta", raw: makeManifest("lens.beta") },
    ]);
    await registry.disable("lens.beta");

    // Default deny across plugins; self-access allowed.
    expect(
      await registry.canAccess({
        granteePluginId: "lens.alpha",
        ownerPluginId: "lens.alpha",
        exportName: "items",
      }),
    ).toBe(true);
    expect(
      await registry.canAccess({
        granteePluginId: "lens.alpha",
        ownerPluginId: "lens.beta",
        exportName: "items",
      }),
    ).toBe(false);

    await registry.grantAccess({
      granteePluginId: "lens.alpha",
      ownerPluginId: "lens.beta",
      exportName: "items",
      scope: "read",
    });
    expect(
      await registry.canAccess({
        granteePluginId: "lens.alpha",
        ownerPluginId: "lens.beta",
        exportName: "items",
        scope: "read",
      }),
    ).toBe(true);
    expect(
      await registry.canAccess({
        granteePluginId: "lens.alpha",
        ownerPluginId: "lens.beta",
        exportName: "items",
        scope: "write",
      }),
    ).toBe(false);

    expect(
      await registry.revokeAccess({
        granteePluginId: "lens.alpha",
        ownerPluginId: "lens.beta",
        exportName: "items",
      }),
    ).toBe(true);
    expect(
      await registry.canAccess({
        granteePluginId: "lens.alpha",
        ownerPluginId: "lens.beta",
        exportName: "items",
      }),
    ).toBe(false);

    // Project boundary: core plugins always enabled; globally disabled or missing requested plugins reported.
    const proj = await registry.listForProject(["lens.alpha", "lens.beta", "lens.missing"]);
    expect(proj.enabledPlugins.map((p) => p.pluginId)).toEqual(["lens.alpha", "lens.nexus"]);
    expect(proj.unavailableRequested).toEqual([
      { pluginId: "lens.beta", reason: "disabled" },
      { pluginId: "lens.missing", reason: "missing" },
    ]);

    expect(listener).toHaveBeenCalled();
    unsub();
    expect(PLUGIN_SCHEMA_MUTATION_ID).toBe("plugins.schema.v2");
  });

  it("takes over grants once read-only from legacy lens.kernel.registry.db in a test data folder without modifying the old file", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lens-plugin-takeover-"));
    try {
      const dbPath = legacyRegistryDbPath(tmpDir);
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
      const db = new DatabaseSync(dbPath);
      db.exec(`
        CREATE TABLE stores (store_id TEXT PRIMARY KEY, owner_plugin TEXT NOT NULL, slug TEXT NOT NULL);
        CREATE TABLE grants (caller_plugin TEXT NOT NULL, store_id TEXT NOT NULL, mode TEXT NOT NULL, allowed INTEGER NOT NULL);
        INSERT INTO stores VALUES ('store_board', 'lens.action-board', 'tickets');
        INSERT INTO grants VALUES ('lens.video', 'store_board', 'read', 1);
        INSERT INTO grants VALUES ('lens.slides', 'store_board', 'write', 0);
      `);
      db.close();
      const beforeBytes = fs.readFileSync(dbPath);

      const bridge = createFakeBridge();
      const store = await openPluginRegistryStore(bridge.call);
      const registry = createPluginRegistryService(store);
      await registry.syncCatalog(() => [
        { folder: "lens.action-board", raw: makeManifest("lens.action-board") },
        { folder: "lens.video", raw: makeManifest("lens.video") },
        { folder: "lens.slides", raw: makeManifest("lens.slides") },
      ]);

      const first = await applyLegacyPluginTakeover(store, tmpDir);
      expect(first.status).toBe("imported");
      expect(first.importedCount).toBe(1);
      expect(
        await registry.canAccess({
          granteePluginId: "lens.video",
          ownerPluginId: "lens.action-board",
          exportName: "tickets",
          scope: "read",
        }),
      ).toBe(true);
      expect(
        await registry.canAccess({
          granteePluginId: "lens.slides",
          ownerPluginId: "lens.action-board",
          exportName: "tickets",
          scope: "write",
        }),
      ).toBe(false);

      // Legacy DB stayed byte-identical (read-only takeover; rollback intact).
      expect(fs.readFileSync(dbPath).equals(beforeBytes)).toBe(true);

      // Second run is a zero-write no-op because the lens.db mark fingerprint matches.
      const second = await applyLegacyPluginTakeover(store, tmpDir);
      expect(second.status).toBe("unchanged");
      expect(second.importedCount).toBe(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
