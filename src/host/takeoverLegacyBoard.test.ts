// @vitest-environment node
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { guardedStore } from "@/stores/threads/__tests__/guardedStore";
import type { LensStoreTransport } from "@/threads/storage/transport";
import { taskTables } from "@/tasks/core/schema";
import { createTaskService } from "@/tasks/core/service";
import { ticketTables } from "@/tickets/core/schema";
import { createTicketService } from "@/tickets/core/service";
import { coreTakeoverTables, readTakeoverMark } from "./coreTakeover";
import { takeoverLegacyBoard } from "./takeoverLegacyBoard";

function tablesToSql(
  tables: ReadonlyArray<{
    readonly name: string;
    readonly columns: ReadonlyArray<{ readonly name: string; readonly type: string; readonly notNull?: boolean }>;
    readonly unique?: ReadonlyArray<ReadonlyArray<string>>;
  }>,
): string {
  return tables
    .map((t) => {
      const cols = t.columns.map((c) => `"${c.name}" ${c.type}${c.notNull ? " NOT NULL" : ""}`);
      const uniq = (t.unique ?? []).map((u) => `UNIQUE(${u.map((c) => `"${c}"`).join(", ")})`);
      return `CREATE TABLE IF NOT EXISTS "${t.name}" (${[...cols, ...uniq].join(", ")});`;
    })
    .join("\n");
}

const taskSchemaSql = tablesToSql([...taskTables, ...coreTakeoverTables]);
const ticketSchemaSql = tablesToSql([...ticketTables, ...coreTakeoverTables]);

const tempDirs: string[] = [];

function makeTempDataHome(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "lens-board-takeover-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function seedSyntheticLegacyDb(dbPath: string, options: { includeCorruptRow?: boolean } = {}): void {
  mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE action_items (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL,
        priority TEXT NOT NULL,
        assignee_json TEXT NOT NULL DEFAULT '{}',
        acceptance_criteria TEXT NOT NULL DEFAULT '',
        origin_json TEXT NOT NULL DEFAULT '{}',
        parent_id TEXT,
        project_id TEXT,
        repo TEXT NOT NULL DEFAULT '',
        metadata_json TEXT NOT NULL DEFAULT '{}',
        item_json TEXT NOT NULL,
        created_at REAL NOT NULL,
        updated_at REAL NOT NULL,
        completed_at REAL,
        track_id TEXT,
        ref_number INTEGER,
        status_changed_at REAL,
        archived_at REAL,
        archived_by TEXT,
        archive_reason TEXT
      );
      CREATE TABLE action_item_updates (
        id TEXT PRIMARY KEY,
        item_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        body TEXT NOT NULL,
        findings_json TEXT,
        author TEXT NOT NULL,
        source TEXT NOT NULL,
        auto INTEGER NOT NULL DEFAULT 0,
        created_at REAL NOT NULL,
        bus_message_id TEXT
      );
      CREATE TABLE action_item_documents (
        id TEXT PRIMARY KEY,
        item_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        target TEXT NOT NULL,
        label TEXT NOT NULL DEFAULT '',
        created_at REAL NOT NULL,
        created_by TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE action_item_links (
        id TEXT PRIMARY KEY,
        source_item_id TEXT NOT NULL,
        target_item_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        created_at REAL NOT NULL,
        created_by TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE board_links (
        id TEXT PRIMARY KEY,
        from_id TEXT NOT NULL,
        to_type TEXT NOT NULL,
        to_ref TEXT NOT NULL,
        to_version TEXT,
        kind TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'active',
        metadata_json TEXT NOT NULL DEFAULT '{}',
        revision INTEGER NOT NULL DEFAULT 1,
        last_seq INTEGER,
        created_at REAL NOT NULL,
        updated_at REAL NOT NULL
      );
      CREATE TABLE action_columns (
        project_scope TEXT NOT NULL,
        id TEXT NOT NULL,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        colour TEXT NOT NULL DEFAULT '',
        position INTEGER NOT NULL,
        counts_in_metrics INTEGER,
        created_at REAL NOT NULL,
        updated_at REAL NOT NULL
      );
      CREATE TABLE action_column_scopes (
        project_scope TEXT PRIMARY KEY,
        fallback_id TEXT NOT NULL,
        updated_at REAL NOT NULL
      );
      CREATE TABLE action_tracks (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        ref_number INTEGER,
        name TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        position INTEGER NOT NULL,
        state TEXT NOT NULL DEFAULT 'active',
        created_at REAL NOT NULL,
        updated_at REAL NOT NULL
      );
      CREATE TABLE ref_counters (
        name TEXT PRIMARY KEY,
        value INTEGER NOT NULL
      );
      CREATE TABLE board_deleted_tickets (
        id TEXT PRIMARY KEY,
        deletion TEXT NOT NULL UNIQUE,
        records TEXT NOT NULL
      );
    `);

    const t0 = 1_700_000_000_000;

    // 1. Plain task (no project, no ticket part, tags + schedule)
    db.prepare(`
      INSERT INTO action_items (
        id, title, description, status, priority, assignee_json, acceptance_criteria,
        origin_json, parent_id, project_id, repo, metadata_json, item_json,
        created_at, updated_at, completed_at, track_id, ref_number, status_changed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      "task-plain-1",
      "Buy office adapters",
      "Need two USB-C hubs",
      "todo",
      "medium",
      "{}",
      "",
      "{}",
      null,
      null,
      "",
      "{}",
      JSON.stringify({
        tags: ["errands", "hardware"],
        plannedStart: t0 + 10_000,
        plannedEnd: t0 + 20_000,
        estimateMinutes: 45,
      }),
      t0,
      t0 + 1_000,
      null,
      null,
      null,
      t0,
    );

    // 2. Plain idea without a project (must keep isIdea=true and never count in metrics)
    db.prepare(`
      INSERT INTO action_items (
        id, title, description, status, priority, assignee_json, acceptance_criteria,
        origin_json, parent_id, project_id, repo, metadata_json, item_json,
        created_at, updated_at, completed_at, track_id, ref_number, status_changed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      "idea-plain-1",
      "Explore voice shortcuts",
      "Rough concept for later",
      "backlog",
      "low",
      "{}",
      "",
      "{}",
      null,
      null,
      "",
      "{}",
      JSON.stringify({ kind: "idea", tags: ["voice"] }),
      t0 + 2_000,
      t0 + 2_000,
      null,
      null,
      null,
      t0 + 2_000,
    );

    // 3. Project task WITH ticket part (ref_number = 42, blocked, updates, document, links)
    db.prepare(`
      INSERT INTO action_items (
        id, title, description, status, priority, assignee_json, acceptance_criteria,
        origin_json, parent_id, project_id, repo, metadata_json, item_json,
        created_at, updated_at, completed_at, track_id, ref_number, status_changed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      "task-ticket-42",
      "Fix reconnect jitter",
      "Socket stalls under packet loss",
      "blocked",
      "high",
      JSON.stringify({ id: "u-builder", name: "builder-a", kind: "agent" }),
      "Reconnect succeeds within 2s",
      JSON.stringify({ source: "cli" }),
      null,
      "proj-alpha",
      "core-repo",
      JSON.stringify({ reviewer: "reviewer-a" }),
      JSON.stringify({
        kind: "bug",
        tags: ["network"],
        blockedReason: "Waiting on adapter",
        reviewer: "reviewer-a",
      }),
      t0 + 3_000,
      t0 + 9_000,
      null,
      "trk-1",
      42,
      t0 + 7_000,
    );

    // 4. Project task WITHOUT ticket part (belongs to project, no ref_number or ticket fields)
    db.prepare(`
      INSERT INTO action_items (
        id, title, description, status, priority, assignee_json, acceptance_criteria,
        origin_json, parent_id, project_id, repo, metadata_json, item_json,
        created_at, updated_at, completed_at, track_id, ref_number, status_changed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      "task-proj-noticket",
      "Draft release notes",
      "Plain task inside a project",
      "todo",
      "medium",
      "{}",
      "",
      "{}",
      null,
      "proj-alpha",
      "",
      "{}",
      JSON.stringify({ tags: ["docs"] }),
      t0 + 4_000,
      t0 + 4_000,
      null,
      null,
      null,
      t0 + 4_000,
    );

    if (options.includeCorruptRow) {
      db.prepare(`
        INSERT INTO action_items (
          id, title, description, status, priority, assignee_json, acceptance_criteria,
          origin_json, parent_id, project_id, repo, metadata_json, item_json,
          created_at, updated_at, completed_at, track_id, ref_number, status_changed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        "corrupt-row-1",
        "",
        "",
        "todo",
        "low",
        "{}",
        "",
        "{}",
        null,
        null,
        "",
        "{}",
        "{not-valid-json",
        t0 + 4_500,
        t0 + 4_500,
        null,
        null,
        null,
        t0 + 4_500,
      );
    }

    // Updates on task-ticket-42 (one status_change, one assignee_change, one note)
    db.prepare(`
      INSERT INTO action_item_updates (id, item_id, kind, body, findings_json, author, source, auto, created_at, bus_message_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run("upd-1", "task-ticket-42", "status_change", "todo -> in_progress", null, "builder-a", "auto", 1, t0 + 5_000, null);
    db.prepare(`
      INSERT INTO action_item_updates (id, item_id, kind, body, findings_json, author, source, auto, created_at, bus_message_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run("upd-2", "task-ticket-42", "assignee_change", "Assigned to builder-a", null, "lead-a", "auto", 1, t0 + 6_000, null);
    db.prepare(`
      INSERT INTO action_item_updates (id, item_id, kind, body, findings_json, author, source, auto, created_at, bus_message_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run("upd-3", "task-ticket-42", "note", "Captured failing trace", null, "builder-a", "ui", 0, t0 + 8_000, null);

    // Document attached to task-ticket-42
    db.prepare(`
      INSERT INTO action_item_documents (id, item_id, kind, target, label, created_at, created_by)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run("doc-1", "task-ticket-42", "file", "/docs/trace.md", "Trace notes", t0 + 8_500, "builder-a");

    // Links: blocks -> task_dependencies, relates_to -> ticket_links
    db.prepare(`
      INSERT INTO action_item_links (id, source_item_id, target_item_id, kind, created_at, created_by)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run("lnk-blk-1", "task-plain-1", "task-ticket-42", "blocks", t0 + 6_500, "lead-a");
    db.prepare(`
      INSERT INTO action_item_links (id, source_item_id, target_item_id, kind, created_at, created_by)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run("lnk-rel-1", "task-ticket-42", "task-proj-noticket", "relates_to", t0 + 6_600, "lead-a");

    // External board link -> ticket_links
    db.prepare(`
      INSERT INTO board_links (id, from_id, to_type, to_ref, to_version, kind, state, metadata_json, revision, last_seq, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run("blnk-1", "task-ticket-42", "plan", "plans/network.md", "1", "implements", "active", "{}", 1, 1, t0 + 6_700, t0 + 6_700);

    // Columns + scope + track
    db.prepare(`
      INSERT INTO action_columns (project_scope, id, name, kind, colour, position, counts_in_metrics, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run("*", "todo", "To do", "not_started", "#888888", 0, 1, t0, t0);
    db.prepare(`
      INSERT INTO action_column_scopes (project_scope, fallback_id, updated_at)
      VALUES (?, ?, ?)
    `).run("*", "todo", t0);
    db.prepare(`
      INSERT INTO action_tracks (id, project_id, ref_number, name, summary, position, state, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run("trk-1", "proj-alpha", 1, "Reliability", "Core stability work", 0, "active", t0, t0);

    // Counters + deleted ticket ref (43 must never be reused)
    db.prepare("INSERT INTO ref_counters (name, value) VALUES (?, ?)").run("task", 42);
    db.prepare("INSERT INTO ref_counters (name, value) VALUES (?, ?)").run("track", 1);
    db.prepare("INSERT INTO board_deleted_tickets (id, deletion, records) VALUES (?, ?, ?)").run(
      "deleted-task-43",
      "del-43",
      JSON.stringify({ ref_number: 43, deleted_at: t0 + 1_500 }),
    );
  } finally {
    db.close();
  }
}

describe("tasks and tickets split storage + unified coreTakeover", () => {
  it("takes over synthetic ui-cache.sqlite3 read-only via atomic core_takeover_marks, preserves IDs/refs, and supports PM off/on and live events", async () => {
    const dataHome = makeTempDataHome();
    const legacyDbPath = path.join(dataHome, "cache", "ui-cache.sqlite3");
    seedSyntheticLegacyDb(legacyDbPath);

    const beforeStat = statSync(legacyDbPath);

    const taskTransport = guardedStore(taskSchemaSql).client("lens-tasks");
    const ticketTransport = guardedStore(ticketSchemaSql).client("lens-tickets");

    const report = await takeoverLegacyBoard({
      dataHome,
      taskTransport,
      ticketTransport,
    });

    expect(report.skipped).toBe(false);
    expect(report.tasksReport.status).toBe("imported");
    expect(report.ticketsReport.status).toBe("imported");
    expect(report.before).toEqual({
      tasks: 4,
      tickets: 1,
      updates: 3,
      stageHistory: 1,
      dependencies: 1,
      ticketLinks: 2,
      documents: 1,
      columns: 1,
      tracks: 1,
      deletedRefs: 1,
      refCounters: 2,
    });
    expect(report.after).toEqual(report.before);

    // Legacy DB untouched and NO separate marker file created on disk.
    const afterStat = statSync(legacyDbPath);
    expect(afterStat.mtimeMs).toBe(beforeStat.mtimeMs);
    expect(afterStat.size).toBe(beforeStat.size);
    expect(readdirSync(dataHome)).toEqual(["cache"]);

    // Repeated takeover skips cleanly via the in-DB fingerprint mark.
    const secondReport = await takeoverLegacyBoard({
      dataHome,
      taskTransport,
      ticketTransport,
    });
    expect(secondReport.skipped).toBe(true);
    expect(secondReport.tasksReport.status).toBe("unchanged");
    expect(secondReport.ticketsReport.status).toBe("unchanged");

    const taskService = createTaskService({ transport: taskTransport });
    const ticketService = createTicketService({ transport: ticketTransport, tasks: taskService });

    const initialTickets = await ticketService.listTickets();
    expect(initialTickets).toHaveLength(1);
    expect(initialTickets[0].ticket.refNumber).toBe(42);
    expect(initialTickets[0].links).toHaveLength(2);

    const allTasks = await taskService.listTasks();
    expect(allTasks).toHaveLength(4);

    const byId = new Map(allTasks.map((t) => [t.id, t]));
    expect(byId.get("task-plain-1")!.hasTicket).toBe(false);
    expect(byId.get("idea-plain-1")!.isIdea).toBe(true);
    expect(byId.get("task-ticket-42")!.hasTicket).toBe(true);
    expect(byId.get("task-ticket-42")!.ticket?.refNumber).toBe(42);
    expect(byId.get("task-ticket-42")!.blockedBy).toEqual(["task-plain-1"]);
    expect(byId.get("task-ticket-42")!.lastActor).toBe("builder-a");
    expect(byId.get("task-ticket-42")!.lastUpdateText).toBe("Captured failing trace");
    expect(byId.get("task-proj-noticket")!.projectId).toBe("proj-alpha");
    expect(byId.get("task-proj-noticket")!.hasTicket).toBe(false);

    expect(await taskService.countTasks()).toBe(3);
    expect(await ticketService.countTickets()).toBe(1);

    const history = await taskService.listStageHistory();
    expect(history).toHaveLength(1);
    expect(history[0].eventKind).toBe("started");

    const createdTicket = await ticketService.createTicket({
      title: "Add retry jitter",
      projectId: "proj-alpha",
      kind: "feature",
    });
    expect(createdTicket.ticket.refNumber).toBe(44);

    const events: Array<{ operation: string; taskId?: string }> = [];
    const unsubscribe = taskService.subscribe((ev) => {
      events.push({ operation: ev.operation, taskId: ev.taskId });
    });
    await taskService.moveTask("task-plain-1", "in_progress", { actor: "operator" });
    expect(events.some((e) => e.operation === "task.update" && e.taskId === "task-plain-1")).toBe(true);
    unsubscribe();

    ticketService.stop();
    const whileOff = (await taskService.listTasks()).find((t) => t.id === "task-ticket-42")!;
    expect(whileOff.projectId).toBe("proj-alpha");
    expect(whileOff.hasTicket).toBe(false);
    await taskService.updateTask("task-ticket-42", { note: "Updated while PM is off", actor: "operator" });

    const restartedTickets = createTicketService({ transport: ticketTransport, tasks: taskService });
    const reattached = await restartedTickets.getTicket("T-42");
    expect(reattached!.task.hasTicket).toBe(true);
    expect(reattached!.task.lastUpdateText).toBe("Updated while PM is off");
    restartedTickets.stop();
    taskService.stop();
  });

  it("handles interrupted takeover, back-and-forward resync, odd unreadable rows, and offline bridge", async () => {
    const dataHome = makeTempDataHome();
    const legacyDbPath = path.join(dataHome, "cache", "ui-cache.sqlite3");
    seedSyntheticLegacyDb(legacyDbPath, { includeCorruptRow: true });

    const taskTransport = guardedStore(taskSchemaSql).client("lens-tasks");
    const ticketTransport = guardedStore(ticketSchemaSql).client("lens-tickets");

    // 1. Offline bridge fails cleanly without touching legacy DB or leaving marks.
    const offlineTransport: LensStoreTransport = {
      ...taskTransport,
      read: async () => {
        throw new Error("bridge offline");
      },
    };
    await expect(
      takeoverLegacyBoard({ dataHome, taskTransport: offlineTransport, ticketTransport }),
    ).rejects.toThrow("bridge offline");
    expect((await readTakeoverMark(taskTransport, "tasks", "tasks")).mark).toBeNull();

    // 2. Broken off in the middle (batch fails once): mark is NOT written; retry finishes cleanly.
    let failOnce = true;
    const flakyTaskTransport: LensStoreTransport = {
      ...taskTransport,
      batch: async (req) => {
        if (failOnce) {
          failOnce = false;
          throw new Error("connection dropped mid-batch");
        }
        return taskTransport.batch(req);
      },
    };
    await expect(
      takeoverLegacyBoard({ dataHome, taskTransport: flakyTaskTransport, ticketTransport }),
    ).rejects.toThrow("connection dropped mid-batch");
    expect((await readTakeoverMark(taskTransport, "tasks", "tasks")).mark).toBeNull();

    // Retry succeeds; odd corrupt row is skipped with a plain-words notice while all 4 valid tasks come over.
    const recovered = await takeoverLegacyBoard({ dataHome, taskTransport, ticketTransport });
    expect(recovered.tasksReport.status).toBe("imported");
    expect(recovered.tasksReport.unreadable).toEqual([
      { id: "corrupt-row-1", reason: "corrupt item_json and missing title" },
    ]);
    expect(recovered.tasksReport.notice).toContain("corrupt-row-1");
    expect(recovered.after.tasks).toBe(4);
    expect(recovered.after.tickets).toBe(1);

    // 3. Back and forward again: a new item written in the legacy DB triggers a clean resync.
    const db = new DatabaseSync(legacyDbPath);
    try {
      db.prepare(`
        INSERT INTO action_items (
          id, title, description, status, priority, assignee_json, acceptance_criteria,
          origin_json, parent_id, project_id, repo, metadata_json, item_json,
          created_at, updated_at, completed_at, track_id, ref_number, status_changed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        "task-back-again",
        "Added while back on old version",
        "",
        "todo",
        "medium",
        "{}",
        "",
        "{}",
        null,
        "proj-alpha",
        "",
        "{}",
        JSON.stringify({ kind: "feature" }),
        1_700_000_050_000,
        1_700_000_050_000,
        null,
        null,
        45,
        1_700_000_050_000,
      );
    } finally {
      db.close();
    }

    const resynced = await takeoverLegacyBoard({ dataHome, taskTransport, ticketTransport });
    expect(resynced.tasksReport.status).toBe("resynced");
    expect(resynced.ticketsReport.status).toBe("resynced");
    expect(resynced.after.tasks).toBe(5);
    expect(resynced.after.tickets).toBe(2);
  });
});
