import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  LensStoreError,
  type LensFilter,
  type LensRow,
  type LensWriteOp,
} from "../../threads/storage/transport";
import type { PluginCall } from "../pluginStore";
import {
  applyLegacyNeedsYouTakeover,
  createNeedsYouService,
  openNeedsYouStore,
  wireNeedsYouPushForwarder,
  type NeedsYouChangeEvent,
  type NeedsYouPushPayload,
} from "./index";
import { CoreFtsIndex, searchWorkspaceText } from "../search";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeFakeBridge(): PluginCall {
  const tables = new Map<string, LensRow[]>();
  let seq = 0;
  let revision = 0;

  function matchesFilter(row: LensRow, filters?: readonly LensFilter[]): boolean {
    if (!filters?.length) return true;
    return filters.every((f) => {
      if (f.op === "eq") return row[f.col] === f.value;
      return true;
    });
  }

  return async (method, args) => {
    if (method === "tables") {
      const defs = (args.tables as Array<{ name: string }>) ?? [];
      for (const def of defs) {
        if (!tables.has(def.name)) tables.set(def.name, []);
      }
      revision = 1;
      return { revision, mutationId: args.mutationId, seq };
    }
    if (method === "read") {
      const table = String(args.table);
      const rows = (tables.get(table) ?? []).filter((r) => matchesFilter(r, args.filter as LensFilter[] | undefined));
      return { rows: rows.map((r) => ({ ...r })), seq, revision, bootEpoch: "boot-1", truncated: false, elapsedMs: 1 };
    }
    if (method === "batch") {
      if (typeof args.expectedSeq === "number" && args.expectedSeq !== seq) {
        throw new LensStoreError("stale_position", "seq mismatch");
      }
      const ops = (args.operations as LensWriteOp[]) ?? [];
      for (const op of ops) {
        const list = tables.get(op.table) ?? [];
        if (op.op === "insert" && op.row) {
          list.push({ ...(op.row as LensRow) });
        } else if (op.op === "upsert") {
          const cols = op.conflictColumns ?? ["id"];
          const rows = "rows" in op && Array.isArray((op as unknown as { rows?: readonly LensRow[] }).rows)
            ? (op as unknown as { rows: readonly LensRow[] }).rows
            : op.row
              ? [op.row as LensRow]
              : [];
          for (const rawRow of rows) {
            const row = { ...rawRow };
            const idx = list.findIndex((existing) => cols.every((c) => existing[c] === row[c]));
            if (idx >= 0) list[idx] = { ...list[idx], ...row };
            else list.push(row);
          }
        } else if (op.op === "update") {
          for (const row of list) {
            if (matchesFilter(row, op.filter)) {
              Object.assign(row, op.set);
            }
          }
        }
        tables.set(op.table, list);
      }
      seq++;
      revision++;
      return {
        seq,
        revision,
        bootEpoch: "boot-1",
        subject: args.subject,
        mutationId: args.mutationId,
        replayed: false,
        committedAtMs: Date.now(),
        queueWaitMs: 0,
        elapsedMs: 1,
        operationChanges: ops.map(() => 1),
      };
    }
    if (method === "receipt") return { found: false, bootEpoch: "boot-1" };
    if (method === "changes") return { seq, bootEpoch: "boot-1", changes: [], reset: false };
    throw new Error(`Unexpected method: ${method}`);
  };
}

describe("core Needs you service", () => {
  it("deduplicates open requests, leaves a question open after a message, closes it with its answers, and emits live events", async () => {
    const store = await openNeedsYouStore(makeFakeBridge());
    const service = createNeedsYouService(store);
    const events: NeedsYouChangeEvent[] = [];
    service.subscribe((ev) => events.push(ev));

    const first = await service.request({
      type: "conversation",
      agent_id: "a_1",
      agent_name: "coordinator",
      session_id: "s_1",
      reason: "Approve deploy?",
      dedupe_key: "deploy-1",
    });
    expect(first.deduplicated).toBe(false);
    expect(first.item.request_count).toBe(1);

    const dup = await service.request({
      type: "conversation",
      agent_id: "a_1",
      session_id: "s_1",
      reason: "Approve deploy? (reminder)",
      dedupe_key: "deploy-1",
      ask_user_json: JSON.stringify({ set_id: "ask_1" }),
    });
    expect(dup.deduplicated).toBe(true);
    expect(dup.item.id).toBe(first.item.id);
    expect(dup.item.request_count).toBe(2);
    expect(dup.item.revision).toBe(2);

    // A message closes nothing. The question keeps its time, and the asker is told once.
    const noted = await service.noteMessage({ session_id: "s_1" });
    expect([noted.closed.length, noted.asked_again.length]).toEqual([0, 1]);
    expect((await service.noteMessage({ session_id: "s_1" })).asked_again).toEqual([]);
    expect((await service.noteMessage({ session_id: "s_1", answered_set_id: "ask_other" })).closed).toEqual([]);
    const waiting = await service.list({ status: "open" });
    expect(JSON.parse(waiting.items[0]!.metadata_json)).toEqual({ personWroteAt: expect.any(Number) });

    const closed = await service.noteMessage({ session_id: "s_1", answered_set_id: "ask_1" });
    expect(closed.closed).toHaveLength(1);
    const after = await service.list({ status: "open" });
    expect(after.items).toHaveLength(0);
    expect(after.counts.open).toBe(0);
    expect(after.counts.total).toBe(1);

    expect(events.map((e) => e.type)).toEqual([
      "needs_you.created",
      "needs_you.updated",
      "needs_you.updated",
      "needs_you.updated",
      "needs_you.resolved",
    ]);
  });

  it("performs one-time read-only takeover from legacy ui-cache.sqlite3 without modifying it", async () => {
    const dataHome = makeTempDir("lens-needs-you-takeover-");
    const legacyPath = path.join(dataHome, "ui-cache.sqlite3");
    const db = new DatabaseSync(legacyPath);
    db.exec(`
      CREATE TABLE needs_you_items (
        id TEXT PRIMARY KEY, type TEXT, status TEXT, project_id TEXT,
        agent_id TEXT, agent_name TEXT, reason TEXT, detail TEXT, link TEXT,
        dedupe_key TEXT, version_key TEXT, action_kind TEXT, command TEXT,
        cwd TEXT, sign_in_url TEXT, session_id TEXT, message_id TEXT,
        gateway_url TEXT, ask_user_json TEXT, metadata_json TEXT,
        created_at REAL, updated_at REAL
      );
    `);
    db.prepare(`
      INSERT INTO needs_you_items (id, type, status, agent_id, agent_name, reason, detail, link, dedupe_key, created_at, updated_at)
      VALUES ('ny_old_1', 'action', 'open', 'a_2', 'scout', 'Sign in to Google', 'Needs OAuth', '', 'signin-1', 100, 100),
             ('ny_old_2', 'action', 'resolved', 'a_2', 'scout', 'Already done', '', '', 'done-1', 90, 95)
    `).run();
    db.close();

    const store = await openNeedsYouStore(makeFakeBridge());
    const service = createNeedsYouService(store);
    const first = await applyLegacyNeedsYouTakeover(store, dataHome);
    expect(first.status).toBe("imported");
    expect(first.importedCount).toBe(2);

    const second = await applyLegacyNeedsYouTakeover(store, dataHome);
    expect(second.status).toBe("unchanged");
    expect(second.importedCount).toBe(0);

    const openListed = await service.list({ status: "open" });
    expect(openListed.items).toHaveLength(1);
    expect(openListed.items[0].id).toBe("ny_old_1");
    expect(openListed.items[0].reason).toBe("Sign in to Google");
    expect(openListed.items[0].created_at).toBe(100);

    const allListed = await service.list({ status: "all" });
    expect(allListed.items).toHaveLength(2);
    expect(allListed.items.find((i) => i.id === "ny_old_2")?.status).toBe("resolved");
  });

  it("forwards a newly created core item to Web Push once, and never pushes resolved or deduplicated items", async () => {
    const store = await openNeedsYouStore(makeFakeBridge());
    const service = createNeedsYouService(store);
    const pushed: NeedsYouPushPayload[] = [];
    wireNeedsYouPushForwarder(service, (payload) => {
      pushed.push(payload);
    });

    const created = await service.request({
      type: "decision",
      agent_id: "a_1",
      agent_name: "coordinator",
      reason: "Approve release?",
      dedupe_key: "rel-1",
    });
    expect(pushed).toHaveLength(1);
    expect(pushed[0].event).toBe("needs_you.created");
    expect(pushed[0].id).toBe(created.item.id);

    // Duplicate open request updates existing item -> must NOT fire a second push
    await service.request({
      type: "decision",
      agent_id: "a_1",
      agent_name: "coordinator",
      reason: "Approve release? (ping)",
      dedupe_key: "rel-1",
    });
    expect(pushed).toHaveLength(1);

    // Resolving the item must NOT fire a push
    const resolved = await service.resolve({ id: created.item.id, resolved_by: "owner" });
    expect(resolved.changed).toBe(true);
    expect(pushed).toHaveLength(1);
  });
});

describe("core text search", () => {
  it("searches workspace text files while skipping build dirs and binaries, and ranks FTS5 documents", () => {
    const root = makeTempDir("lens-text-search-");
    fs.mkdirSync(path.join(root, "node_modules"));
    fs.mkdirSync(path.join(root, "docs"));
    fs.writeFileSync(path.join(root, "node_modules", "ignored.js"), "needle here\n", "utf8");
    fs.writeFileSync(path.join(root, "docs", "guide.md"), "# Guide\nFind the golden needle here.\n", "utf8");
    fs.writeFileSync(path.join(root, "docs", "bin.dat"), Buffer.from([0x00, 0x6e, 0x65, 0x65, 0x64, 0x6c, 0x65]));

    const ws = searchWorkspaceText({ root, query: "golden needle" });
    expect(ws.error).toBeUndefined();
    expect(ws.hits).toHaveLength(1);
    expect(ws.hits[0].relativePath).toBe(path.join("docs", "guide.md"));
    expect(ws.hits[0].lineNumber).toBe(2);

    const fts = new CoreFtsIndex(":memory:");
    try {
      fts.upsert({ id: "d1", scope: "proj-a", title: "Nexus Plugin", body: "Core storage bridge over five calls." });
      fts.upsert({ id: "d2", scope: "proj-b", title: "Unrelated", body: "Completely different topic." });
      const hits = fts.search("storage bridge", { scope: "proj-a" });
      expect(hits).toHaveLength(1);
      expect(hits[0].id).toBe("d1");
      expect(hits[0].snippet).toContain("[storage]");
    } finally {
      fts.close();
    }
  });
});
