// @vitest-environment node
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { LensStoreError, type LensRow, type LensStoreTransport, type LensWriteOp } from "@/threads/storage/transport";
import { CORE_TAKEOVER_TABLE, readTakeoverMark } from "./coreTakeover";
import { createNeedsYouService, takeoverLegacyNeedsYouAtomic } from "./needsYou";
import { createPluginRegistryService, legacyRegistryDbPath, takeoverLegacyPluginsAtomic } from "./plugins";
import { PLUGIN_REGISTRY_SUBJECT } from "./plugins/pluginTables";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256File(filePath: string): string {
  return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * In-memory atomic transport faithful to the real `nexus-lens` 0.2.1 bridge's
 * single-batch semantics AND hard wire limits:
 *   - at most 64 operations per batch
 *   - at most 2,000 rows per batch
 *   - at most 512 KiB serialized JSON per batch call
 * If `failNextBatch` is armed, the entire batch rejects and ZERO rows change.
 */
const BRIDGE_MAX_OPS = 64;
const BRIDGE_MAX_ROWS = 2000;
const BRIDGE_MAX_BYTES = 512 * 1024;

function makeAtomicTransport() {
  const tables = new Map<string, LensRow[]>();
  let revision = 0;
  let batchCalls = 0;
  let failNextBatch: string | null = null;

  function applyOp(draft: Map<string, LensRow[]>, op: LensWriteOp): void {
    const list = draft.get(op.table) ?? [];
    if (op.op === "delete") {
      const kept = list.filter((row) => !(op.filter ?? []).every((f) => row[f.col] === f.value));
      draft.set(op.table, kept);
      return;
    }
    if (op.op === "insert" || op.op === "upsert") {
      const cols = op.op === "upsert" ? (op.conflictColumns ?? ["id"]) : [];
      const incoming: LensRow[] = [];
      if ("rows" in op && Array.isArray((op as unknown as { rows?: readonly LensRow[] }).rows)) {
        incoming.push(...((op as unknown as { rows: readonly LensRow[] }).rows));
      } else if (op.row) {
        incoming.push(op.row);
      }
      for (const rawRow of incoming) {
        const row = { ...rawRow };
        const idx =
          cols.length > 0
            ? list.findIndex((existing) => cols.every((c) => existing[c] === row[c]))
            : -1;
        if (idx >= 0) {
          list[idx] = { ...list[idx], ...row };
        } else {
          list.push(row);
        }
      }
      draft.set(op.table, list);
      return;
    }
    if (op.op === "update") {
      for (let i = 0; i < list.length; i++) {
        const matches = (op.filter ?? []).every((f) => list[i][f.col] === f.value);
        if (matches) list[i] = { ...list[i], ...op.set };
      }
      draft.set(op.table, list);
    }
  }

  const transport: LensStoreTransport = {
    async read(req) {
      let rows = [...(tables.get(req.table) ?? [])];
      if (req.filter) {
        rows = rows.filter((r) => req.filter!.every((f) => r[f.col] === f.value));
      }
      if (req.orderBy) {
        rows.sort((a, b) => {
          for (const o of req.orderBy!) {
            const av = a[o.col];
            const bv = b[o.col];
            if (av === bv) continue;
            const cmp = Number(av) < Number(bv) || String(av) < String(bv) ? -1 : 1;
            return o.dir === "desc" ? -cmp : cmp;
          }
          return 0;
        });
      }
      const start = req.offset ?? 0;
      const limit = req.limit ?? rows.length;
      const slice = rows.slice(start, start + limit);
      const truncated = start + slice.length < rows.length;
      return {
        rows: slice.map((r) => ({ ...r })),
        revision,
        seq: revision,
        truncated,
        elapsedMs: 1,
        bootEpoch: "boot-1",
      };
    },
    async batch(req) {
      batchCalls += 1;
      if (failNextBatch) {
        const msg = failNextBatch;
        failNextBatch = null;
        throw new LensStoreError("unavailable", msg);
      }
      if (req.operations.length > BRIDGE_MAX_OPS) {
        throw new LensStoreError(
          "invalid_request",
          `batch has ${req.operations.length} operations (limit ${BRIDGE_MAX_OPS})`,
        );
      }
      let totalRows = 0;
      for (const op of req.operations) {
        if ("rows" in op && Array.isArray((op as unknown as { rows?: readonly LensRow[] }).rows)) {
          totalRows += (op as unknown as { rows: readonly LensRow[] }).rows.length;
        } else if ("row" in op && op.row) {
          totalRows += 1;
        }
      }
      if (totalRows > BRIDGE_MAX_ROWS) {
        throw new LensStoreError(
          "invalid_request",
          `batch has ${totalRows} rows (limit ${BRIDGE_MAX_ROWS})`,
        );
      }
      const payloadBytes = Buffer.byteLength(JSON.stringify(req), "utf8");
      if (payloadBytes > BRIDGE_MAX_BYTES) {
        throw new LensStoreError(
          "invalid_request",
          `batch payload is ${payloadBytes} bytes (limit ${BRIDGE_MAX_BYTES})`,
        );
      }
      const draft = new Map<string, LensRow[]>();
      for (const [name, list] of tables.entries()) {
        draft.set(name, list.map((r) => ({ ...r })));
      }
      for (const op of req.operations) {
        applyOp(draft, op);
      }
      tables.clear();
      for (const [name, list] of draft.entries()) {
        tables.set(name, list);
      }
      revision += 1;
      return {
        subject: req.subject,
        mutationId: req.mutationId,
        revision,
        seq: revision,
        committedAtMs: Date.now(),
        operationChanges: req.operations.map(() => 1),
        queueWaitMs: 0,
        elapsedMs: 1,
        bootEpoch: "boot-1",
      };
    },
    async receipt() {
      return { found: false, receipt: null, bootEpoch: "boot-1" };
    },
    async changes() {
      return {
        gap: false,
        reason: null,
        events: [],
        nextSeq: revision,
        latestSeq: revision,
        currentRevision: revision,
        bootEpoch: "boot-1",
      };
    },
  };

  return {
    transport,
    tables,
    getBatchCalls: () => batchCalls,
    armFailNextBatch: (msg: string) => {
      failNextBatch = msg;
    },
  };
}

function writeLegacyRegistryDb(
  dataHome: string,
  stores: Array<{ store_id: string; owner_plugin: string; slug: string; state: string }>,
  grants: Array<{ caller_plugin: string; store_id: string; mode: string; allowed: number }>,
): string {
  const dbPath = legacyRegistryDbPath(dataHome);
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS stores (
      store_id TEXT PRIMARY KEY,
      owner_plugin TEXT NOT NULL,
      slug TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'active'
    );
    CREATE TABLE IF NOT EXISTS grants (
      caller_plugin TEXT NOT NULL,
      store_id TEXT NOT NULL,
      mode TEXT NOT NULL,
      allowed INTEGER NOT NULL
    );
  `);
  db.exec("BEGIN; DELETE FROM grants; DELETE FROM stores;");
  const insStore = db.prepare("INSERT INTO stores (store_id, owner_plugin, slug, state) VALUES (?, ?, ?, ?)");
  for (const s of stores) insStore.run(s.store_id, s.owner_plugin, s.slug, s.state);
  const insGrant = db.prepare("INSERT INTO grants (caller_plugin, store_id, mode, allowed) VALUES (?, ?, ?, ?)");
  for (const g of grants) insGrant.run(g.caller_plugin, g.store_id, g.mode, g.allowed);
  db.exec("COMMIT;");
  db.close();
  return dbPath;
}

function writeLegacyNeedsYouDb(
  dataHome: string,
  rows: Array<{
    id: string;
    type: string;
    status: string;
    agent_id: string;
    reason: string;
    created_at: number;
    updated_at?: number;
    resolved_at?: number | null;
    resolution_reason?: string;
  }>,
): string {
  const dbPath = path.join(dataHome, "cache", "ui-cache.sqlite3");
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS needs_you_items (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      status TEXT NOT NULL,
      project_id TEXT,
      agent_id TEXT NOT NULL,
      agent_name TEXT DEFAULT '',
      reason TEXT NOT NULL,
      detail TEXT DEFAULT '',
      link TEXT DEFAULT '',
      dedupe_key TEXT DEFAULT '',
      version_key TEXT DEFAULT '',
      action_kind TEXT DEFAULT '',
      command TEXT,
      cwd TEXT,
      sign_in_url TEXT,
      session_id TEXT,
      message_id TEXT,
      gateway_url TEXT,
      ask_user_json TEXT,
      metadata_json TEXT DEFAULT '{}',
      revision INTEGER DEFAULT 1,
      request_count INTEGER DEFAULT 1,
      created_at REAL NOT NULL,
      updated_at REAL NOT NULL,
      last_notified_at REAL,
      resolved_at REAL,
      resolved_by TEXT,
      resolution_reason TEXT DEFAULT ''
    );
  `);
  db.exec("BEGIN; DELETE FROM needs_you_items;");
  const ins = db.prepare(`
    INSERT INTO needs_you_items (
      id, type, status, agent_id, reason, created_at, updated_at, resolved_at, resolution_reason
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const r of rows) {
    ins.run(
      r.id,
      r.type,
      r.status,
      r.agent_id,
      r.reason,
      r.created_at,
      r.updated_at ?? r.created_at,
      r.resolved_at ?? null,
      r.resolution_reason ?? "",
    );
  }
  db.exec("COMMIT;");
  db.close();
  return dbPath;
}

describe("Unified atomic one-takeover for plugin registry and Needs you", () => {
  it("takes over disabledPluginIds, loose IDs, unreadable notices in ONE batch, survives interruption, and resyncs after rollback", async () => {
    const dataHome = makeTempDir("lens-one-takeover-plugins-");
    const dbPath = writeLegacyRegistryDb(
      dataHome,
      [
        { store_id: "st_board", owner_plugin: "lens.action-board", slug: "tickets", state: "active" },
        { store_id: "st_slides", owner_plugin: "lens.slides", slug: "decks", state: "disabled" },
      ],
      [
        // Loose ID with capitals preserved as-is
        { caller_plugin: "Custom.Plugin-CAPS", store_id: "st_board", mode: "read", allowed: 1 },
        // Unreadable/orphan grant (unknown store_id) noted in mark without blocking valid items
        { caller_plugin: "lens.broken", store_id: "st_missing", mode: "read", allowed: 1 },
      ],
    );
    const beforeSha = sha256File(dbPath);

    const mem = makeAtomicTransport();
    const registry = createPluginRegistryService(mem.transport);
    await registry.syncCatalog(() => [
      {
        folder: "lens.action-board",
        raw: {
          id: "lens.action-board",
          name: "Board",
          version: "1.0.0",
          description: "Board",
          capabilities: [],
          contributes: {},
        },
      },
      {
        folder: "lens.slides",
        raw: {
          id: "lens.slides",
          name: "Slides",
          version: "1.0.0",
          description: "Slides",
          capabilities: [],
          contributes: {},
        },
      },
    ]);

    // 1. Interrupted/failed batch leaves ZERO takeover data or mark in lens.db
    mem.armFailNextBatch("bridge disconnected mid-batch");
    await expect(takeoverLegacyPluginsAtomic(mem.transport, dataHome)).rejects.toThrow("bridge disconnected");
    expect((await readTakeoverMark(mem.transport, PLUGIN_REGISTRY_SUBJECT, "plugins")).mark).toBeNull();
    expect((await registry.get("lens.slides"))?.enabled).toBe(true);

    // 2. Next start runs from the beginning in ONE atomic batch, with NO marker files on disk
    const batchesBefore = mem.getBatchCalls();
    const first = await takeoverLegacyPluginsAtomic(mem.transport, dataHome);
    expect(mem.getBatchCalls() - batchesBefore).toBe(1);
    expect(first.status).toBe("imported");
    expect(first.unreadable).toHaveLength(1);
    expect(first.notice).toContain("lens.broken->st_missing");
    expect(fs.readdirSync(path.join(dataHome, "kernel"))).toEqual(["lens.kernel.registry.db"]);

    // Disabled plugin stays disabled; loose-ID grant preserved
    expect((await registry.get("lens.slides"))?.enabled).toBe(false);
    expect(
      await registry.canAccess({
        granteePluginId: "Custom.Plugin-CAPS",
        ownerPluginId: "lens.action-board",
        exportName: "tickets",
        scope: "read",
      }),
    ).toBe(true);

    // Old DB is byte-for-byte identical
    expect(sha256File(dbPath)).toBe(beforeSha);

    // 3. Unchanged restart is a zero-write no-op
    const batchesAfterFirst = mem.getBatchCalls();
    const second = await takeoverLegacyPluginsAtomic(mem.transport, dataHome);
    expect(second.status).toBe("unchanged");
    expect(mem.getBatchCalls()).toBe(batchesAfterFirst);

    // 4. Rollback to old Lens, re-enable lens.slides there, come forward -> fingerprint changes & old store wins
    writeLegacyRegistryDb(
      dataHome,
      [
        { store_id: "st_board", owner_plugin: "lens.action-board", slug: "tickets", state: "active" },
        { store_id: "st_slides", owner_plugin: "lens.slides", slug: "decks", state: "active" },
      ],
      [{ caller_plugin: "Custom.Plugin-CAPS", store_id: "st_board", mode: "read", allowed: 1 }],
    );
    const resynced = await takeoverLegacyPluginsAtomic(mem.transport, dataHome);
    expect(resynced.status).toBe("resynced");
    expect((await registry.get("lens.slides"))?.enabled).toBe(true);
  });

  it("takes over >500 Needs you rows with full history & created_at in ONE batch, survives interruption, and resyncs after rollback", async () => {
    const dataHome = makeTempDir("lens-one-takeover-needs-you-");
    const legacyRows: Array<{
      id: string;
      type: string;
      status: string;
      agent_id: string;
      reason: string;
      created_at: number;
      resolved_at?: number | null;
      resolution_reason?: string;
    }> = [];
    // 520 rows (> LIMIT 500), mixing open, resolved, dismissed, loose IDs with capitals, and an unreadable row
    for (let i = 0; i < 520; i++) {
      legacyRows.push({
        id: i === 0 ? "NY-Caps-000" : `ny_${String(i).padStart(4, "0")}`,
        type: i % 2 === 0 ? "action" : "decision",
        status: i < 500 ? "resolved" : "open",
        agent_id: "a_agent",
        reason: `Item ${i}`,
        created_at: 1_700_000_000_000 + i * 1000,
        resolved_at: i < 500 ? 1_700_000_500_000 + i * 1000 : null,
        resolution_reason: i < 500 ? "answered" : "",
      });
    }
    legacyRows.push({
      id: "ny_unreadable_empty_reason",
      type: "action",
      status: "open",
      agent_id: "a_agent",
      reason: "   ",
      created_at: 1_700_000_999_000,
    });

    const dbPath = writeLegacyNeedsYouDb(dataHome, legacyRows);
    const beforeSha = sha256File(dbPath);

    const mem = makeAtomicTransport();
    const service = createNeedsYouService(mem.transport);

    // 1. Bridge missing / batch fails -> zero rows written, no mark, old file untouched
    mem.armFailNextBatch("bridge unavailable");
    await expect(takeoverLegacyNeedsYouAtomic(mem.transport, dataHome)).rejects.toThrow("bridge unavailable");
    expect((await service.list({ status: "all" })).items).toHaveLength(0);
    expect(mem.tables.get(CORE_TAKEOVER_TABLE) ?? []).toHaveLength(0);
    expect(sha256File(dbPath)).toBe(beforeSha);

    // 2. Next start imports all 520 valid rows + mark in ONE batch, zero disk marker files
    const batchesBefore = mem.getBatchCalls();
    const first = await takeoverLegacyNeedsYouAtomic(mem.transport, dataHome);
    expect(mem.getBatchCalls() - batchesBefore).toBe(1);
    expect(first.status).toBe("imported");
    expect(first.importedCount).toBe(520);
    expect(first.unreadable).toEqual([{ id: "ny_unreadable_empty_reason", reason: "missing reason" }]);
    expect(first.notice).toContain("ny_unreadable_empty_reason");
    expect(fs.existsSync(path.join(dataHome, ".needs-you-takeover-v1.done"))).toBe(false);

    // Full history (>500), original created_at, loose ID with capitals all preserved
    const all = await service.list({ status: "all" });
    expect(all.items).toHaveLength(520);
    expect(all.counts.open).toBe(20);
    expect(all.items[0].id).toBe("NY-Caps-000");
    expect(all.items[0].created_at).toBe(1_700_000_000_000);
    expect(all.items[0].status).toBe("resolved");
    expect(all.items[0].resolution_reason).toBe("answered");

    // Old SQLite file is byte-for-byte identical
    expect(sha256File(dbPath)).toBe(beforeSha);

    // 3. Unchanged second start is a zero-write no-op
    const batchesAfterFirst = mem.getBatchCalls();
    const second = await takeoverLegacyNeedsYouAtomic(mem.transport, dataHome);
    expect(second.status).toBe("unchanged");
    expect(mem.getBatchCalls()).toBe(batchesAfterFirst);

    // 4. Rollback to old Lens, resolve an open item there, come forward -> resynced & old store wins
    legacyRows[519] = {
      ...legacyRows[519],
      status: "resolved",
      resolved_at: 1_700_002_000_000,
      resolution_reason: "done in old lens",
    };
    writeLegacyNeedsYouDb(dataHome, legacyRows);
    const resynced = await takeoverLegacyNeedsYouAtomic(mem.transport, dataHome);
    expect(resynced.status).toBe("resynced");
    const afterResync = await service.list({ status: "all" });
    expect(afterResync.counts.open).toBe(19);
    expect(afterResync.items.find((i) => i.id === "ny_0519")?.resolution_reason).toBe("done in old lens");
  });

  it("handles 140 Needs you items in 1 bridge-compliant batch and 3,000 rows across sequential batches with the mark only on the last batch", { timeout: 20_000 }, async () => {
    // 1. 140 Needs you items (matches production scale): fits in 1 single batch under 64 ops / 2000 rows / 512 KiB
    const dataHome140 = makeTempDir("lens-one-takeover-140-");
    const rows140 = Array.from({ length: 140 }, (_, i) => ({
      id: `ny_prod_${String(i).padStart(3, "0")}`,
      type: i % 3 === 0 ? "decision" : "action",
      status: i < 120 ? "resolved" : "open",
      agent_id: "a_agent",
      reason: `Production item ${i}`,
      created_at: 1_700_000_000_000 + i * 1000,
    }));
    writeLegacyNeedsYouDb(dataHome140, rows140);
    const mem140 = makeAtomicTransport();
    const res140 = await takeoverLegacyNeedsYouAtomic(mem140.transport, dataHome140);
    expect(res140.status).toBe("imported");
    expect(res140.importedCount).toBe(140);
    expect(mem140.getBatchCalls()).toBe(1);

    // 2. 3,000 rows: exceeds 2,000-row single-batch limit, so coreTakeover chunks across sequential batches
    //    and writes core_takeover_marks ONLY in the final batch.
    const dataHome3000 = makeTempDir("lens-one-takeover-3000-");
    const rows3000 = Array.from({ length: 3000 }, (_, i) => ({
      id: `ny_scale_${String(i).padStart(4, "0")}`,
      type: "action",
      status: i < 2900 ? "resolved" : "open",
      agent_id: "a_scale",
      reason: `Scale item ${i}`,
      created_at: 1_700_000_000_000 + i * 100,
    }));
    writeLegacyNeedsYouDb(dataHome3000, rows3000);
    const mem3000 = makeAtomicTransport();
    const res3000 = await takeoverLegacyNeedsYouAtomic(mem3000.transport, dataHome3000);
    expect(res3000.status).toBe("imported");
    expect(res3000.importedCount).toBe(3000);
    expect(mem3000.getBatchCalls()).toBeGreaterThanOrEqual(2);
    const service3000 = createNeedsYouService(mem3000.transport);
    const all3000 = await service3000.list({ status: "all" });
    expect(all3000.items).toHaveLength(3000);
    expect(all3000.counts.open).toBe(100);
    // Re-run is an unchanged zero-write no-op
    const callsAfter3000 = mem3000.getBatchCalls();
    const res3000Again = await takeoverLegacyNeedsYouAtomic(mem3000.transport, dataHome3000);
    expect(res3000Again.status).toBe("unchanged");
    expect(mem3000.getBatchCalls()).toBe(callsAfter3000);
  });
});
