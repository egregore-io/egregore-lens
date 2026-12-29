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

    // Updates on task-ticket-42 (status_change variants including "Status: ..." and multiword arrow, assignee_change, note)
    db.prepare(`
      INSERT INTO action_item_updates (id, item_id, kind, body, findings_json, author, source, auto, created_at, bus_message_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run("upd-1", "task-ticket-42", "status_change", "todo -> in_progress", null, "builder-a", "auto", 1, t0 + 5_000, null);
    db.prepare(`
      INSERT INTO action_item_updates (id, item_id, kind, body, findings_json, author, source, auto, created_at, bus_message_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run("upd-1b", "task-ticket-42", "status_change", "Status: todo -> in_review", null, "builder-a", "auto", 1, t0 + 5_200, null);
    db.prepare(`
      INSERT INTO action_item_updates (id, item_id, kind, body, findings_json, author, source, auto, created_at, bus_message_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run("upd-1c", "task-ticket-42", "status_change", "In Progress → In Review", null, "builder-a", "auto", 1, t0 + 5_400, null);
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

    // Counters + deleted ticket ref (43 must never be reused; production deleted_tickets.py shape)
    db.prepare("INSERT INTO ref_counters (name, value) VALUES (?, ?)").run("task", 42);
    db.prepare("INSERT INTO ref_counters (name, value) VALUES (?, ?)").run("track", 1);
    db.prepare("INSERT INTO board_deleted_tickets (id, deletion, records) VALUES (?, ?, ?)").run(
      "deleted-task-43",
      "del-43",
      JSON.stringify({
        board_items: [],
        board_aliases: [],
        jira_issue_links: [],
        action_items: [
          {
            id: "deleted-task-43",
            title: "Deleted item",
            ref_number: 43,
            updated_at: t0 + 1_500,
          },
        ],
        action_item_updates: [],
        action_item_documents: [],
        action_item_links: [],
        pruned: [],
        refs: {},
      }),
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
      tickets: 2,
      updates: 5,
      stageHistory: 3,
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
    expect(initialTickets).toHaveLength(2);
    const numberedTicket = initialTickets.find((t) => t.task.id === "task-ticket-42")!;
    expect(numberedTicket.ticket.refNumber).toBe(42);
    expect(numberedTicket.links).toHaveLength(2);
    const projectOnlyTicket = initialTickets.find((t) => t.task.id === "task-proj-noticket")!;
    expect(projectOnlyTicket.ticket.refNumber).toBeNull();
    expect(projectOnlyTicket.task.projectId).toBe("proj-alpha");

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
    expect(byId.get("task-proj-noticket")!.hasTicket).toBe(true);
    expect(byId.get("task-proj-noticket")!.ticket?.refNumber).toBeNull();

    expect(await taskService.countTasks()).toBe(3);
    expect(await ticketService.countTickets()).toBe(2);

    const history = await taskService.listStageHistory();
    expect(history).toHaveLength(3);
    const historyById = new Map(history.map((h) => [h.id, h]));
    expect(historyById.get("sh_mig_upd-1")).toMatchObject({
      fromStatus: "todo",
      toStatus: "in_progress",
      eventKind: "started",
    });
    expect(historyById.get("sh_mig_upd-1b")).toMatchObject({
      fromStatus: "todo",
      toStatus: "in_review",
      eventKind: "sent_to_review",
    });
    expect(historyById.get("sh_mig_upd-1c")).toMatchObject({
      fromStatus: "In Progress",
      toStatus: "In Review",
      eventKind: "sent_to_review",
    });

    const createdTicket = await ticketService.createTicket({
      title: "Add retry jitter",
      projectId: "proj-alpha",
      kind: "feature",
      originJson: JSON.stringify({ source: "cli" }),
      metadataJson: JSON.stringify({ area: "sync" }),
    });
    expect(createdTicket.ticket.refNumber).toBe(44);
    expect(createdTicket.ticket.originJson).toBe(JSON.stringify({ source: "cli" }));
    expect(createdTicket.ticket.metadataJson).toBe(JSON.stringify({ area: "sync" }));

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
    expect(recovered.after.tickets).toBe(2);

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
    expect(resynced.after.tickets).toBe(3);
  });

  it("enforces originJson/metadataJson preservation, explicit refNumber validation, uniqueness, and atomic updateTicket membership checks", async () => {
    const dataHome = makeTempDataHome();
    const legacyDbPath = path.join(dataHome, "cache", "ui-cache.sqlite3");
    seedSyntheticLegacyDb(legacyDbPath);

    const taskStore = guardedStore(taskSchemaSql);
    const ticketStore = guardedStore(ticketSchemaSql);
    const taskTransport = taskStore.client("lens-tasks");
    const ticketTransport = ticketStore.client("lens-tickets");

    await takeoverLegacyBoard({ dataHome, taskTransport, ticketTransport });

    const taskService = createTaskService({ transport: taskTransport });
    const ticketService = createTicketService({ transport: ticketTransport, tasks: taskService });

    const plainTaskBefore = await taskService.getTask("task-plain-1");
    expect(plainTaskBefore?.title).toBe("Buy office adapters");

    // updateTicket on a plain task must reject BEFORE modifying any task field.
    await expect(
      ticketService.updateTicket("task-plain-1", {
        title: "Mutated plain title",
        reviewer: "reviewer-b",
      }),
    ).rejects.toThrow("Ticket for task task-plain-1 not found");
    expect((await taskService.getTask("task-plain-1"))?.title).toBe("Buy office adapters");

    await expect(
      ticketService.updateTicket("task-plain-1", {
        title: "Mutated task-only title",
      }),
    ).rejects.toThrow("Ticket for task task-plain-1 not found");
    expect((await taskService.getTask("task-plain-1"))?.title).toBe("Buy office adapters");

    // promoteTaskToTicket preserves originJson and metadataJson and rejects invalid/duplicate/deleted refs.
    await expect(
      ticketService.promoteTaskToTicket("task-plain-1", { refNumber: 0 }),
    ).rejects.toThrow("Invalid ticket refNumber");
    await expect(
      ticketService.promoteTaskToTicket("task-plain-1", { refNumber: -3 }),
    ).rejects.toThrow("Invalid ticket refNumber");
    await expect(
      ticketService.promoteTaskToTicket("task-plain-1", { refNumber: 1.5 }),
    ).rejects.toThrow("Invalid ticket refNumber");
    await expect(
      ticketService.promoteTaskToTicket("task-plain-1", { refNumber: 42 }),
    ).rejects.toThrow("already in use");
    await expect(
      ticketService.promoteTaskToTicket("task-plain-1", { refNumber: 43 }),
    ).rejects.toThrow("reserved by a deleted ticket");

    const taskCountBefore = (await taskService.listTasks()).length;
    await expect(
      ticketService.createTicket({
        id: "task-orphan-check",
        title: "Should not create orphan task",
        refNumber: 42,
      }),
    ).rejects.toThrow("already in use");
    await expect(
      ticketService.createTicket({
        id: "task-orphan-del",
        title: "Should not reuse deleted ref",
        refNumber: 43,
      }),
    ).rejects.toThrow("reserved by a deleted ticket");
    expect((await taskService.listTasks()).length).toBe(taskCountBefore);
    expect(await taskService.getTask("task-orphan-check")).toBeNull();
    expect(await taskService.getTask("task-orphan-del")).toBeNull();

    const promoted = await ticketService.promoteTaskToTicket("task-plain-1", {
      refNumber: 50,
      originJson: JSON.stringify({ source: "import" }),
      metadataJson: JSON.stringify({ originTag: "promoted" }),
    });
    expect(promoted.ticket.refNumber).toBe(50);
    expect(promoted.ticket.originJson).toBe(JSON.stringify({ source: "import" }));
    expect(promoted.ticket.metadataJson).toBe(JSON.stringify({ originTag: "promoted" }));
    expect((await ticketService.getTicket(50))?.task.id).toBe("task-plain-1");

    // Storage-level UNIQUE constraint rejects a direct duplicate ref_number while allowing multiple NULLs.
    await expect(
      ticketTransport.batch({
        subject: "tickets",
        mutationId: "dup-ref-test",
        expectedRevision: 2,
        operation: "test.dup",
        operations: [
          {
            table: "project_tickets",
            op: "insert",
            row: {
              task_id: "idea-plain-1",
              ref_number: 50,
              kind: "idea",
              track_id: null,
              repo: null,
              acceptance_criteria: "",
              reviewer: null,
              origin_json: null,
              metadata_json: "{}",
              created_at: 1,
              updated_at: 1,
              revision: 1,
            },
          },
        ],
      }),
    ).rejects.toThrow();

    const nullRef = await ticketService.promoteTaskToTicket("idea-plain-1", {
      refNumber: null,
      originJson: JSON.stringify({ source: "manual" }),
      metadataJson: JSON.stringify({ note: "unnumbered" }),
    });
    expect(nullRef.ticket.refNumber).toBeNull();
    expect(nullRef.ticket.originJson).toBe(JSON.stringify({ source: "manual" }));
    expect(nullRef.ticket.metadataJson).toBe(JSON.stringify({ note: "unnumbered" }));

    ticketService.stop();
    taskService.stop();
  });

  it("retries readAll and loadSnapshot on interleaved writes across pages and boot epoch changes", async () => {
    const taskStore = guardedStore(taskSchemaSql);
    const taskBase = taskStore.client("lens-tasks");
    const now = 1_700_000_000_000;

    // Seed 2001 tasks so readAll must read two pages (offset 0 and offset 2000).
    const makeTaskRow = (idx: number) => ({
      id: `tsk_${String(idx).padStart(4, "0")}`,
      title: `Task ${idx}`,
      description: "",
      project_id: "proj-alpha",
      is_idea: 0,
      tags_json: "[]",
      status: "todo",
      priority: "medium",
      assignee_json: null,
      parent_id: null,
      position: idx,
      blocked_reason: null,
      planned_start: null,
      planned_end: null,
      estimate_minutes: null,
      due_at: null,
      status_changed_at: now,
      assigned_at: null,
      completed_at: null,
      archived_at: null,
      archived_by: null,
      archive_reason: null,
      created_at: now,
      updated_at: now,
      revision: 1,
    });

    const firstBatchRes = await taskBase.batch({
      subject: "tasks",
      mutationId: "seed-tasks-1",
      expectedRevision: 0,
      operation: "seed",
      operations: [{ table: "tasks", op: "insert", rows: Array.from({ length: 1001 }, (_, i) => makeTaskRow(i)) }],
    });
    const secondBatchRes = await taskBase.batch({
      subject: "tasks",
      mutationId: "seed-tasks-2",
      expectedRevision: firstBatchRes.revision,
      operation: "seed",
      operations: [{ table: "tasks", op: "insert", rows: Array.from({ length: 1000 }, (_, i) => makeTaskRow(1001 + i)) }],
    });

    let taskPage0Reads = 0;
    let interleavedTaskWrite = false;
    let restartedOnce = false;
    const taskTransport: LensStoreTransport = {
      ...taskBase,
      async read(req) {
        if (req.table === "tasks" && (req.offset ?? 0) === 0) {
          taskPage0Reads += 1;
        }
        if (req.table === "tasks" && req.offset === 2000 && !interleavedTaskWrite) {
          interleavedTaskWrite = true;
          await taskBase.batch({
            subject: "tasks",
            mutationId: "interleaved-task-page1-edit",
            expectedRevision: secondBatchRes.revision,
            operation: "concurrent.edit",
            operations: [
              {
                table: "tasks",
                op: "update",
                set: { title: "Concurrent edit on page 1", updated_at: now + 1000, revision: 2 },
                filter: [{ col: "id", op: "eq", value: "tsk_0000" }],
              },
            ],
          });
        }
        if (req.table === "task_updates" && !restartedOnce) {
          restartedOnce = true;
          taskStore.restart();
        }
        return taskBase.read(req);
      },
    };

    const taskService = createTaskService({ transport: taskTransport });
    const updatedTask = await taskService.updateTask("tsk_0000", {
      description: "Caller description update",
    });

    expect(interleavedTaskWrite).toBe(true);
    expect(restartedOnce).toBe(true);
    expect(taskPage0Reads).toBeGreaterThanOrEqual(2);
    expect(updatedTask.title).toBe("Concurrent edit on page 1");
    expect(updatedTask.description).toBe("Caller description update");

    // Seed 2001 project tickets and interleave a page-1 write during page-2 read.
    const ticketStore = guardedStore(ticketSchemaSql);
    const ticketBase = ticketStore.client("lens-tickets");
    const makeTicketRow = (idx: number) => ({
      task_id: `tsk_${String(idx).padStart(4, "0")}`,
      ref_number: idx + 1,
      kind: "issue",
      track_id: null,
      repo: null,
      acceptance_criteria: "",
      reviewer: "initial-reviewer",
      origin_json: null,
      metadata_json: "{}",
      created_at: now,
      updated_at: now,
      revision: 1,
    });

    const firstTicketBatch = await ticketBase.batch({
      subject: "tickets",
      mutationId: "seed-tickets-first",
      expectedRevision: 0,
      operation: "seed",
      operations: [{ table: "project_tickets", op: "insert", rows: Array.from({ length: 1001 }, (_, i) => makeTicketRow(i)) }],
    });
    const secondTicketBatch = await ticketBase.batch({
      subject: "tickets",
      mutationId: "seed-tickets-second",
      expectedRevision: firstTicketBatch.revision,
      operation: "seed",
      operations: [{ table: "project_tickets", op: "insert", rows: Array.from({ length: 1000 }, (_, i) => makeTicketRow(1001 + i)) }],
    });

    let ticketPage0Reads = 0;
    let interleavedTicketWrite = false;
    const ticketTransport: LensStoreTransport = {
      ...ticketBase,
      async read(req) {
        if (req.table === "project_tickets" && (req.offset ?? 0) === 0) {
          ticketPage0Reads += 1;
        }
        if (req.table === "project_tickets" && req.offset === 2000 && !interleavedTicketWrite) {
          interleavedTicketWrite = true;
          await ticketBase.batch({
            subject: "tickets",
            mutationId: "interleaved-ticket-page1-edit",
            expectedRevision: secondTicketBatch.revision,
            operation: "concurrent.edit",
            operations: [
              {
                table: "project_tickets",
                op: "update",
                set: { reviewer: "concurrent-reviewer", updated_at: now + 1000, revision: 2 },
                filter: [{ col: "task_id", op: "eq", value: "tsk_0000" }],
              },
            ],
          });
        }
        return ticketBase.read(req);
      },
    };

    const ticketService = createTicketService({ transport: ticketTransport, tasks: taskService });
    const updatedTicket = await ticketService.updateTicket("tsk_0000", {
      acceptanceCriteria: "Updated criteria",
    });

    expect(interleavedTicketWrite).toBe(true);
    expect(ticketPage0Reads).toBeGreaterThanOrEqual(2);
    expect(updatedTicket.ticket.reviewer).toBe("concurrent-reviewer");
    expect(updatedTicket.ticket.acceptanceCriteria).toBe("Updated criteria");

    ticketService.stop();
    taskService.stop();
  });

  it("resync removes legacy-deleted tasks without resurrecting deletions or overwriting newer new-store edits", async () => {
    const dataHome = makeTempDataHome();
    const legacyDbPath = path.join(dataHome, "cache", "ui-cache.sqlite3");
    seedSyntheticLegacyDb(legacyDbPath);

    const taskTransport = guardedStore(taskSchemaSql).client("lens-tasks");
    const ticketTransport = guardedStore(ticketSchemaSql).client("lens-tickets");

    const initial = await takeoverLegacyBoard({
      dataHome,
      taskTransport,
      ticketTransport,
      now: () => 1_700_000_100_000,
    });
    expect(initial.after.tasks).toBe(4);
    expect(initial.after.tickets).toBe(2);

    const taskService = createTaskService({ transport: taskTransport });
    const ticketService = createTicketService({ transport: ticketTransport, tasks: taskService });

    // 1. Edit unrelated task and ticket in the new store.
    await taskService.updateTask("task-plain-1", { title: "New store plain edit" });
    await ticketService.updateTicket("task-ticket-42", { reviewer: "new-store-reviewer" });

    // 2. Create a brand-new ticket in the new store (advances counter to 44) plus related rows
    //    (update, document, dependency, ticket link, track, column) that must survive multiple resyncs.
    const createdInNewStore = await ticketService.createTicket({
      id: "task-created-new",
      title: "Created in new store",
      projectId: "proj-alpha",
    });
    expect(createdInNewStore.ticket.refNumber).toBe(44);
    const newStoreUpdate = await taskService.addTaskUpdate({
      id: "upd-new-store-only",
      taskId: "task-created-new",
      kind: "note",
      body: "Note added in new store",
      author: "operator",
    });
    const newStoreDoc = await taskService.addTaskDocument({
      id: "doc-new-store-only",
      taskId: "task-created-new",
      kind: "url",
      target: "https://example.invalid/new-doc",
      label: "New store doc",
      createdBy: "operator",
    });
    await taskService.setTaskDependencies("task-created-new", ["task-plain-1"]);
    const newStoreLink = await ticketService.addTicketLink({
      id: "lnk-new-store-only",
      sourceTaskId: "task-created-new",
      targetTaskId: "task-ticket-42",
      kind: "relates_to",
      createdBy: "operator",
    });
    const newStoreTrack = await ticketService.saveTrack({
      id: "trk-new-store-only",
      projectId: "proj-alpha",
      name: "New store track",
    });
    await taskService.saveColumn({
      scope: "proj-alpha",
      id: "col-new-store-only",
      name: "Custom stage",
      kind: "active",
      position: 5,
    });

    // 3. Delete a legacy-imported item in the new store and record its tombstone (must not resurrect).
    const tombstoneRes = await ticketTransport.read({
      subject: "tickets",
      table: "deleted_ticket_refs",
      limit: 1,
    });
    const dbSeedTombstone = new DatabaseSync(legacyDbPath);
    try {
      dbSeedTombstone.prepare(`
        INSERT INTO action_items (
          id, title, description, status, priority, assignee_json, acceptance_criteria,
          origin_json, parent_id, project_id, repo, metadata_json, item_json,
          created_at, updated_at, completed_at, track_id, ref_number, status_changed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        "task-deleted-in-new",
        "Deleted in new store",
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
        "{}",
        1_700_000_001_000,
        1_700_000_001_000,
        null,
        null,
        41,
        1_700_000_001_000,
      );
    } finally {
      dbSeedTombstone.close();
    }
    await ticketTransport.batch({
      subject: "tickets",
      mutationId: "new-store-tombstone",
      expectedRevision: tombstoneRes.revision,
      operation: "ticket.delete",
      operations: [
        {
          table: "deleted_ticket_refs",
          op: "upsert",
          conflictColumns: ["task_id"],
          row: { task_id: "task-deleted-in-new", ref_number: 41, deleted_at: Date.now() },
        },
      ],
    });

    // 4. Modify the legacy DB: delete task-proj-noticket (with production tombstone) and idea-plain-1
    //    (without tombstone), and write an older stale edit to task-plain-1.
    const db = new DatabaseSync(legacyDbPath);
    try {
      db.prepare("DELETE FROM action_items WHERE id = ?").run("task-proj-noticket");
      db.prepare("INSERT INTO board_deleted_tickets (id, deletion, records) VALUES (?, ?, ?)").run(
        "task-proj-noticket",
        "del-proj-noticket",
        JSON.stringify({
          board_items: [],
          board_aliases: [],
          jira_issue_links: [],
          action_items: [
            {
              id: "task-proj-noticket",
              title: "Draft release notes",
              ref_number: null,
              updated_at: 1_700_000_004_000,
            },
          ],
          action_item_updates: [],
          action_item_documents: [],
          action_item_links: [],
          pruned: [],
          refs: {},
        }),
      );
      db.prepare("DELETE FROM action_items WHERE id = ?").run("idea-plain-1");
      db.prepare("UPDATE action_items SET title = ?, updated_at = ? WHERE id = ?").run(
        "Stale legacy edit",
        1_700_000_002_000,
        "task-plain-1",
      );
    } finally {
      db.close();
    }

    // 5. First resync from legacy DB with completedAt strictly AFTER the new-store creations.
    const firstResyncAt = Date.now() + 60_000;
    const resynced = await takeoverLegacyBoard({
      dataHome,
      taskTransport,
      ticketTransport,
      now: () => firstResyncAt,
    });
    expect(resynced.tasksReport.status).toBe("resynced");
    expect(resynced.ticketsReport.status).toBe("resynced");

    taskService.invalidate();
    ticketService.invalidate();

    // Deleted legacy items are removed.
    expect(await taskService.getTask("task-proj-noticket")).toBeNull();
    expect(await ticketService.getTicket("task-proj-noticket")).toBeNull();
    expect(await taskService.getTask("idea-plain-1")).toBeNull();

    // New-store deletion is not resurrected.
    expect(await taskService.getTask("task-deleted-in-new")).toBeNull();
    expect(await ticketService.getTicket("task-deleted-in-new")).toBeNull();

    // Newer new-store edits are preserved.
    expect((await taskService.getTask("task-plain-1"))?.title).toBe("New store plain edit");
    expect((await ticketService.getTicket("task-ticket-42"))?.ticket.reviewer).toBe("new-store-reviewer");

    // Brand-new new-store ticket and its related rows survive first resync.
    expect((await taskService.getTask("task-created-new"))?.title).toBe("Created in new store");
    expect((await taskService.getTask("task-created-new"))?.blockedBy).toEqual(["task-plain-1"]);
    expect((await taskService.listTaskUpdates("task-created-new")).map((u) => u.id)).toContain(newStoreUpdate.id);
    expect((await taskService.listTaskDocuments("task-created-new")).map((d) => d.id)).toContain(newStoreDoc.id);
    const createdAfterFirstResync = await ticketService.getTicket("task-created-new");
    expect(createdAfterFirstResync?.ticket.refNumber).toBe(44);
    expect(createdAfterFirstResync?.links.map((l) => l.id)).toContain(newStoreLink.id);
    expect((await ticketService.listTracks("proj-alpha")).map((tr) => tr.id)).toContain(newStoreTrack.id);
    expect((await taskService.listColumns("proj-alpha")).map((c) => c.id)).toContain("col-new-store-only");

    // 6. Trigger an unrelated second legacy change and run a SECOND resync (completedAt is now
    //    well past the new-store-only rows' created_at/updated_at).
    const secondLegacyDb = new DatabaseSync(legacyDbPath);
    try {
      secondLegacyDb.prepare("UPDATE action_items SET description = ?, updated_at = ? WHERE id = ?").run(
        "Unrelated legacy update",
        1_700_000_010_000,
        "task-ticket-42",
      );
      secondLegacyDb.prepare("UPDATE action_tracks SET summary = ?, updated_at = ? WHERE id = ?").run(
        "Updated legacy track summary",
        1_700_000_010_000,
        "trk-1",
      );
    } finally {
      secondLegacyDb.close();
    }

    const secondResync = await takeoverLegacyBoard({
      dataHome,
      taskTransport,
      ticketTransport,
      now: () => firstResyncAt + 60_000,
    });
    expect(secondResync.tasksReport.status).toBe("resynced");
    expect(secondResync.ticketsReport.status).toBe("resynced");

    taskService.invalidate();
    ticketService.invalidate();

    // New-store-only task, ticket, and every related row MUST still survive the second resync.
    expect((await taskService.getTask("task-created-new"))?.title).toBe("Created in new store");
    expect((await taskService.getTask("task-created-new"))?.blockedBy).toEqual(["task-plain-1"]);
    expect((await taskService.listTaskUpdates("task-created-new")).map((u) => u.id)).toContain(newStoreUpdate.id);
    expect((await taskService.listTaskDocuments("task-created-new")).map((d) => d.id)).toContain(newStoreDoc.id);
    const createdAfterSecondResync = await ticketService.getTicket("task-created-new");
    expect(createdAfterSecondResync?.ticket.refNumber).toBe(44);
    expect(createdAfterSecondResync?.links.map((l) => l.id)).toContain(newStoreLink.id);
    expect((await ticketService.listTracks("proj-alpha")).map((tr) => tr.id)).toContain(newStoreTrack.id);
    expect((await taskService.listColumns("proj-alpha")).map((c) => c.id)).toContain("col-new-store-only");

    // Counter did not regress below 44 across either resync.
    const nextTicket = await ticketService.createTicket({
      title: "After resync ticket",
      projectId: "proj-alpha",
    });
    expect(nextTicket.ticket.refNumber).toBe(45);

    ticketService.stop();
    taskService.stop();
  });

  it("rolls back the losing task when concurrent createTicket calls race on the same explicit refNumber", async () => {
    const taskStore = guardedStore(taskSchemaSql);
    const ticketStore = guardedStore(ticketSchemaSql);
    const taskTransport = taskStore.client("lens-tasks");
    const ticketBase = ticketStore.client("lens-tickets");

    const taskServiceFirst = createTaskService({ transport: taskTransport });
    const taskServiceSecond = createTaskService({ transport: taskTransport });

    // Hold both preflight reads until both calls have read revision 0.
    let preflightReads = 0;
    let releasePreflight!: () => void;
    const preflightBarrier = new Promise<void>((resolve) => {
      releasePreflight = resolve;
    });
    const makeGatedTicketTransport = (): LensStoreTransport => ({
      ...ticketBase,
      async read(req) {
        const res = await ticketBase.read(req);
        if (req.table === "project_tickets" && preflightReads < 2) {
          preflightReads += 1;
          if (preflightReads === 2) {
            releasePreflight();
          }
          await preflightBarrier;
        }
        return res;
      },
    });

    const ticketServiceFirst = createTicketService({
      transport: makeGatedTicketTransport(),
      tasks: taskServiceFirst,
    });
    const ticketServiceSecond = createTicketService({
      transport: makeGatedTicketTransport(),
      tasks: taskServiceSecond,
    });

    const results = await Promise.allSettled([
      ticketServiceFirst.createTicket({
        title: "Competing ticket one",
        projectId: "proj-alpha",
        refNumber: 77,
      }),
      ticketServiceSecond.createTicket({
        title: "Competing ticket two",
        projectId: "proj-alpha",
        refNumber: 77,
      }),
    ]);

    const fulfilled = results.filter(
      (r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof ticketServiceFirst.createTicket>>> =>
        r.status === "fulfilled",
    );
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(String(rejected[0].reason)).toMatch(/already in use|constraint/i);

    taskServiceFirst.invalidate();
    ticketServiceFirst.invalidate();
    const remainingTasks = await taskServiceFirst.listTasks();
    const remainingTickets = await ticketServiceFirst.listTickets();

    expect(remainingTasks).toHaveLength(1);
    expect(remainingTickets).toHaveLength(1);
    expect(remainingTasks[0].id).toBe(fulfilled[0].value.task.id);
    expect(remainingTickets[0].ticket.refNumber).toBe(77);

    ticketServiceFirst.stop();
    ticketServiceSecond.stop();
    taskServiceFirst.stop();
    taskServiceSecond.stop();
  });

  it("does not re-run promoteTaskToTicket batch when post-commit snapshot refresh is exhausted", async () => {
    const taskStore = guardedStore(taskSchemaSql);
    const ticketStore = guardedStore(ticketSchemaSql);
    const taskTransport = taskStore.client("lens-tasks");
    const ticketBase = ticketStore.client("lens-tickets");

    const taskService = createTaskService({ transport: taskTransport });
    const createdTask = await taskService.createTask({
      id: "task-post-commit-refresh",
      title: "Promote with failing post-commit refresh",
      projectId: "proj-alpha",
    });

    let batchCalls = 0;
    let committed = false;
    let mixedReads = 0;
    const errors: unknown[] = [];
    const ticketTransport: LensStoreTransport = {
      ...ticketBase,
      async batch(req) {
        batchCalls += 1;
        const res = await ticketBase.batch(req);
        committed = true;
        return res;
      },
      async read(req) {
        const res = await ticketBase.read(req);
        if (committed && req.table === "ticket_links") {
          mixedReads += 1;
          return { ...res, revision: res.revision + 1 };
        }
        return res;
      },
    };

    const ticketService = createTicketService({
      transport: ticketTransport,
      tasks: taskService,
      onError: (err) => errors.push(err),
    });

    const promoted = await ticketService.promoteTaskToTicket(createdTask.id, {
      refNumber: 91,
      kind: "feature",
      originJson: JSON.stringify({ source: "api" }),
      metadataJson: JSON.stringify({ verified: true }),
    });

    expect(batchCalls).toBe(1);
    expect(mixedReads).toBeGreaterThanOrEqual(8);
    expect(errors.length).toBeGreaterThanOrEqual(1);
    expect(promoted.task.id).toBe(createdTask.id);
    expect(promoted.ticket.refNumber).toBe(91);
    expect(promoted.ticket.kind).toBe("feature");
    expect(promoted.ticket.originJson).toBe(JSON.stringify({ source: "api" }));
    expect(promoted.ticket.metadataJson).toBe(JSON.stringify({ verified: true }));

    const stored = await ticketBase.read({
      subject: "tickets",
      table: "project_tickets",
      filter: [{ col: "task_id", op: "eq", value: createdTask.id }],
      limit: 5,
    });
    expect(stored.rows).toHaveLength(1);
    expect(stored.rows[0].ref_number).toBe(91);

    ticketService.stop();
    taskService.stop();
  });

  it("detaches locally edited legacy rows missing without a tombstone so they survive two consecutive resyncs", async () => {
    const dataHome = makeTempDataHome();
    const legacyDbPath = path.join(dataHome, "cache", "ui-cache.sqlite3");
    seedSyntheticLegacyDb(legacyDbPath);

    const taskTransport = guardedStore(taskSchemaSql).client("lens-tasks");
    const ticketTransport = guardedStore(ticketSchemaSql).client("lens-tickets");

    await takeoverLegacyBoard({
      dataHome,
      taskTransport,
      ticketTransport,
      now: () => 1_700_000_100_000,
    });

    const taskService = createTaskService({ transport: taskTransport });
    const ticketService = createTicketService({ transport: ticketTransport, tasks: taskService });

    // Edit an imported task and an imported ticket locally.
    await taskService.updateTask("task-plain-1", { title: "Locally edited plain" });
    await ticketService.updateTicket("task-ticket-42", { reviewer: "local-reviewer" });

    // Remove both from legacy WITHOUT writing board_deleted_tickets tombstones,
    // and tombstone task-proj-noticket so we can also confirm clean import-marker removal.
    const firstEditDb = new DatabaseSync(legacyDbPath);
    try {
      firstEditDb.prepare("DELETE FROM action_items WHERE id = ?").run("task-plain-1");
      firstEditDb.prepare("DELETE FROM action_items WHERE id = ?").run("task-ticket-42");
      firstEditDb.prepare("DELETE FROM action_items WHERE id = ?").run("task-proj-noticket");
      firstEditDb.prepare("INSERT INTO board_deleted_tickets (id, deletion, records) VALUES (?, ?, ?)").run(
        "task-proj-noticket",
        "del-proj-noticket",
        JSON.stringify({
          board_items: [],
          board_aliases: [],
          jira_issue_links: [],
          action_items: [
            {
              id: "task-proj-noticket",
              title: "Draft release notes",
              ref_number: null,
              updated_at: 1_700_000_004_000,
            },
          ],
          action_item_updates: [],
          action_item_documents: [],
          action_item_links: [],
          pruned: [],
          refs: {},
        }),
      );
    } finally {
      firstEditDb.close();
    }

    const firstResyncAt = Date.now() + 60_000;
    const firstResync = await takeoverLegacyBoard({
      dataHome,
      taskTransport,
      ticketTransport,
      now: () => firstResyncAt,
    });
    expect(firstResync.tasksReport.status).toBe("resynced");
    expect(firstResync.ticketsReport.status).toBe("resynced");

    taskService.invalidate();
    ticketService.invalidate();

    expect((await taskService.getTask("task-plain-1"))?.title).toBe("Locally edited plain");
    expect((await ticketService.getTicket("task-ticket-42"))?.ticket.reviewer).toBe("local-reviewer");
    expect(await taskService.getTask("task-proj-noticket")).toBeNull();
    expect(await ticketService.getTicket("task-proj-noticket")).toBeNull();

    // Verify legacy_board_imports markers were detached/removed for both kept local edits and tombstoned deletion.
    const taskImports = await taskTransport.read({
      subject: "tasks",
      table: "legacy_board_imports",
      filter: [{ col: "entity_type", op: "eq", value: "task" }],
      limit: 50,
    });
    const remainingTaskImportIds = taskImports.rows.map((r) => String(r.entity_id));
    expect(remainingTaskImportIds).not.toContain("task-plain-1");
    expect(remainingTaskImportIds).not.toContain("task-ticket-42");
    expect(remainingTaskImportIds).not.toContain("task-proj-noticket");

    const ticketImports = await ticketTransport.read({
      subject: "tickets",
      table: "legacy_board_imports",
      filter: [{ col: "entity_type", op: "eq", value: "ticket" }],
      limit: 50,
    });
    const remainingTicketImportIds = ticketImports.rows.map((r) => String(r.entity_id));
    expect(remainingTicketImportIds).not.toContain("task-ticket-42");
    expect(remainingTicketImportIds).not.toContain("task-proj-noticket");

    // Unrelated legacy change triggers a second resync past firstResyncAt.
    const secondEditDb = new DatabaseSync(legacyDbPath);
    try {
      secondEditDb.prepare("UPDATE action_items SET description = ?, updated_at = ? WHERE id = ?").run(
        "Unrelated idea update",
        1_700_000_010_000,
        "idea-plain-1",
      );
      secondEditDb.prepare("UPDATE action_tracks SET summary = ?, updated_at = ? WHERE id = ?").run(
        "Unrelated track update",
        1_700_000_010_000,
        "trk-1",
      );
    } finally {
      secondEditDb.close();
    }

    const secondResync = await takeoverLegacyBoard({
      dataHome,
      taskTransport,
      ticketTransport,
      now: () => firstResyncAt + 60_000,
    });
    expect(secondResync.tasksReport.status).toBe("resynced");
    expect(secondResync.ticketsReport.status).toBe("resynced");

    taskService.invalidate();
    ticketService.invalidate();

    // Both locally edited rows (and the ticket's link) survive the second resync.
    expect((await taskService.getTask("task-plain-1"))?.title).toBe("Locally edited plain");
    const survivedTicket = await ticketService.getTicket("task-ticket-42");
    expect(survivedTicket?.ticket.reviewer).toBe("local-reviewer");
    expect(survivedTicket?.links.map((l) => l.id)).toContain("blnk-1");

    ticketService.stop();
    taskService.stop();
  });

  it("does not delete the winner's task when another writer promotes the same taskId concurrently", async () => {
    const taskStore = guardedStore(taskSchemaSql);
    const ticketStore = guardedStore(ticketSchemaSql);
    const taskTransport = taskStore.client("lens-tasks");
    const ticketBase = ticketStore.client("lens-tickets");

    const taskService = createTaskService({ transport: taskTransport });

    let injectedConcurrentPromote = false;
    const ticketTransport: LensStoreTransport = {
      ...ticketBase,
      async batch(req) {
        if (!injectedConcurrentPromote && req.operation === "ticket.promote") {
          injectedConcurrentPromote = true;
          await ticketBase.batch({
            subject: "tickets",
            mutationId: "external-promote-winner",
            expectedRevision: 0,
            operation: "ticket.promote",
            operations: [
              {
                table: "project_tickets",
                op: "insert",
                row: {
                  task_id: "task-promote-race",
                  ref_number: 88,
                  kind: "issue",
                  track_id: null,
                  repo: null,
                  acceptance_criteria: "",
                  reviewer: "other-writer",
                  origin_json: null,
                  metadata_json: "{}",
                  created_at: 1_700_000_000_000,
                  updated_at: 1_700_000_000_000,
                  revision: 1,
                },
              },
            ],
          });
        }
        return ticketBase.batch(req);
      },
    };

    const ticketService = createTicketService({ transport: ticketTransport, tasks: taskService });

    await expect(
      ticketService.createTicket({
        id: "task-promote-race",
        title: "Winning ticket",
        projectId: "proj-alpha",
      }),
    ).rejects.toThrow("already exists");

    expect(injectedConcurrentPromote).toBe(true);
    taskService.invalidate();
    ticketService.invalidate();

    const survivingTask = await taskService.getTask("task-promote-race");
    expect(survivingTask).not.toBeNull();
    expect(survivingTask?.title).toBe("Winning ticket");

    const survivingTicket = await ticketService.getTicket("task-promote-race");
    expect(survivingTicket).not.toBeNull();
    expect(survivingTicket?.ticket.refNumber).toBe(88);
    expect(survivingTicket?.ticket.reviewer).toBe("other-writer");

    ticketService.stop();
    taskService.stop();
  });

  it("keeps locally edited task and ticket after an intervening resync and subsequent legacy removal", async () => {
    const dataHome = makeTempDataHome();
    const legacyDbPath = path.join(dataHome, "cache", "ui-cache.sqlite3");
    seedSyntheticLegacyDb(legacyDbPath);

    const taskStore = guardedStore(taskSchemaSql);
    const ticketStore = guardedStore(ticketSchemaSql);
    const taskTransport = taskStore.client("lens-tasks");
    const ticketTransport = ticketStore.client("lens-tickets");

    const baseTime = 1_700_000_000_000;
    const initial = await takeoverLegacyBoard({
      dataHome,
      taskTransport,
      ticketTransport,
      now: () => baseTime,
    });
    expect(initial.tasksReport.status).toBe("imported");
    expect(initial.ticketsReport.status).toBe("imported");

    const taskService = createTaskService({ transport: taskTransport });
    const ticketService = createTicketService({ transport: ticketTransport, tasks: taskService });

    await taskService.updateTask("task-plain-1", { title: "Edited plain task" });
    await ticketService.updateTicket("task-ticket-42", { reviewer: "edited-reviewer" });

    // Intervening unrelated resync while both rows are STILL present in legacy.
    const db1 = new DatabaseSync(legacyDbPath);
    try {
      db1.prepare("UPDATE action_items SET description = ?, updated_at = ? WHERE id = ?").run(
        "Unrelated tweak",
        baseTime + 5_000,
        "idea-plain-1",
      );
      db1.prepare("UPDATE action_tracks SET summary = ?, updated_at = ? WHERE id = ?").run(
        "Unrelated track tweak",
        baseTime + 5_000,
        "trk-1",
      );
    } finally {
      db1.close();
    }

    const interveningAt = Date.now() + 10_000;
    const intervening = await takeoverLegacyBoard({
      dataHome,
      taskTransport,
      ticketTransport,
      now: () => interveningAt,
    });
    expect(intervening.tasksReport.status).toBe("resynced");
    expect(intervening.ticketsReport.status).toBe("resynced");

    // Now remove both rows from legacy WITHOUT a tombstone.
    const db2 = new DatabaseSync(legacyDbPath);
    try {
      db2.prepare("DELETE FROM action_items WHERE id IN (?, ?)").run("task-plain-1", "task-ticket-42");
    } finally {
      db2.close();
    }

    const afterRemoval = await takeoverLegacyBoard({
      dataHome,
      taskTransport,
      ticketTransport,
      now: () => interveningAt + 60_000,
    });
    expect(afterRemoval.tasksReport.status).toBe("resynced");
    expect(afterRemoval.ticketsReport.status).toBe("resynced");

    taskService.invalidate();
    ticketService.invalidate();

    expect((await taskService.getTask("task-plain-1"))?.title).toBe("Edited plain task");
    const survived = await ticketService.getTicket("task-ticket-42");
    expect(survived).not.toBeNull();
    expect(survived?.ticket.reviewer).toBe("edited-reviewer");

    ticketService.stop();
    taskService.stop();
  });

  it("does not delete a task when a concurrent promoter claims it between dup-ref failure and rollback", async () => {
    const taskStore = guardedStore(taskSchemaSql);
    const ticketStore = guardedStore(ticketSchemaSql);
    const taskBase = taskStore.client("lens-tasks");
    const ticketBase = ticketStore.client("lens-tickets");

    const taskService1 = createTaskService({ transport: taskBase });
    const taskService2 = createTaskService({ transport: taskBase });
    const ticketService2 = createTicketService({ transport: ticketBase, tasks: taskService2 });

    let injectedRefSteal = false;
    let injectedLatePromote = false;

    const ticketTransport1: LensStoreTransport = {
      ...ticketBase,
      async batch(req) {
        if (!injectedRefSteal && req.operation === "ticket.promote") {
          injectedRefSteal = true;
          // Another writer grabs ref 500 before Writer 1's promote commits.
          await taskService2.createTask({ id: "task-steal-ref", title: "Ref owner", projectId: "proj-alpha" });
          await ticketService2.promoteTaskToTicket("task-steal-ref", { refNumber: 500 });
        }
        return ticketBase.batch(req);
      },
    };

    const taskTransport1: LensStoreTransport = {
      ...taskBase,
      async batch(req) {
        if (!injectedLatePromote && req.operation === "task.delete") {
          injectedLatePromote = true;
          // Right between freshSnap check and task.delete, Writer 2 promotes
          // the same task with a free ref number (501).
          await ticketService2.promoteTaskToTicket("task-dup-race", {
            refNumber: 501,
            reviewer: "late-winner",
          });
        }
        return taskBase.batch(req);
      },
    };

    const taskServiceFor1 = createTaskService({ transport: taskTransport1 });
    const ticketService1 = createTicketService({ transport: ticketTransport1, tasks: taskServiceFor1 });

    await expect(
      ticketService1.createTicket({
        id: "task-dup-race",
        title: "Contended task",
        projectId: "proj-alpha",
        refNumber: 500,
      }),
    ).rejects.toThrow("500");

    expect(injectedRefSteal).toBe(true);
    expect(injectedLatePromote).toBe(true);

    taskService2.invalidate();
    ticketService2.invalidate();

    const winner = await ticketService2.getTicket("task-dup-race");
    expect(winner).not.toBeNull();
    expect(winner?.task.title).toBe("Contended task");
    expect(winner?.ticket.refNumber).toBe(501);
    expect(winner?.ticket.reviewer).toBe("late-winner");

    ticketService1.stop();
    ticketService2.stop();
    taskServiceFor1.stop();
    taskService1.stop();
    taskService2.stop();
  });

  it("keeps both task and ticket halves after a reviewer-only update and legacy removal", async () => {
    const dataHome = makeTempDataHome();
    const legacyDbPath = path.join(dataHome, "cache", "ui-cache.sqlite3");
    seedSyntheticLegacyDb(legacyDbPath);

    const taskStore = guardedStore(taskSchemaSql);
    const ticketStore = guardedStore(ticketSchemaSql);
    const taskTransport = taskStore.client("lens-tasks");
    const ticketTransport = ticketStore.client("lens-tickets");

    const baseTime = 1_700_000_000_000;
    await takeoverLegacyBoard({
      dataHome,
      taskTransport,
      ticketTransport,
      now: () => baseTime,
    });

    const taskService = createTaskService({ transport: taskTransport });
    const ticketService = createTicketService({ transport: ticketTransport, tasks: taskService });

    const beforeTask = await taskService.getTask("task-ticket-42");
    expect(beforeTask).not.toBeNull();

    await ticketService.updateTicket("task-ticket-42", { reviewer: "reviewer-only" });

    taskService.invalidate();
    const afterTask = await taskService.getTask("task-ticket-42");
    expect(afterTask?.revision).toBe((beforeTask?.revision ?? 0) + 1);
    expect(afterTask?.updatedAt).toBeGreaterThan(beforeTask?.updatedAt ?? 0);

    // Also test defense-in-depth: ticket row updated directly without touching tasks row.
    const directTicket = await ticketTransport.read({
      subject: "tickets",
      table: "project_tickets",
      filter: [{ col: "task_id", op: "eq", value: "task-proj-noticket" }],
      limit: 1,
    });
    const rev = Number(directTicket.rows[0].revision ?? 1);
    await ticketTransport.batch({
      subject: "tickets",
      mutationId: "direct-reviewer-only",
      expectedRevision: directTicket.revision,
      operation: "ticket.update",
      operations: [
        {
          table: "project_tickets",
          op: "update",
          set: { reviewer: "direct-reviewer", updated_at: Date.now() + 5_000, revision: rev + 1 },
          filter: [{ col: "task_id", op: "eq", value: "task-proj-noticket" }],
          expectChanges: { min: 1, max: 1 },
        },
      ],
    });

    // Remove both items from legacy without tombstones and resync.
    const db = new DatabaseSync(legacyDbPath);
    try {
      db.prepare("DELETE FROM action_items WHERE id IN (?, ?)").run("task-ticket-42", "task-proj-noticket");
    } finally {
      db.close();
    }

    await takeoverLegacyBoard({
      dataHome,
      taskTransport,
      ticketTransport,
      now: () => baseTime + 60_000,
    });

    taskService.invalidate();
    ticketService.invalidate();

    const survived1 = await ticketService.getTicket("task-ticket-42");
    expect(survived1).not.toBeNull();
    expect(survived1?.task.id).toBe("task-ticket-42");
    expect(survived1?.ticket.reviewer).toBe("reviewer-only");

    const survived2 = await ticketService.getTicket("task-proj-noticket");
    expect(survived2).not.toBeNull();
    expect(survived2?.task.id).toBe("task-proj-noticket");
    expect(survived2?.ticket.reviewer).toBe("direct-reviewer");

    ticketService.stop();
    taskService.stop();
  });

  it("imports a pre-upgrade older legacy database missing newer columns and optional tables", async () => {
    const dataHome = makeTempDataHome();
    const legacyDbPath = path.join(dataHome, "cache", "ui-cache.sqlite3");
    mkdirSync(path.dirname(legacyDbPath), { recursive: true });

    // Simulate an older pre-upgrade ui-cache.sqlite3 with stale meta flags and
    // missing newer columns/tables (similar to the Jira assignee migration gap).
    const db = new DatabaseSync(legacyDbPath);
    try {
      db.exec(`
        CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        INSERT INTO schema_meta (key, value) VALUES ('board_jira_inbound_sync', '1');
        CREATE TABLE action_items (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL,
          priority TEXT NOT NULL,
          project_id TEXT,
          ref_number INTEGER,
          item_json TEXT NOT NULL,
          created_at REAL NOT NULL,
          updated_at REAL NOT NULL
        );
        CREATE TABLE action_item_updates (
          id TEXT PRIMARY KEY,
          item_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          body TEXT NOT NULL,
          author TEXT NOT NULL,
          created_at REAL NOT NULL
        );
        CREATE TABLE action_item_links (
          id TEXT PRIMARY KEY,
          source_item_id TEXT NOT NULL,
          target_item_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          created_at REAL NOT NULL
        );
      `);
      db.prepare(
        "INSERT INTO action_items (id, title, description, status, priority, project_id, ref_number, item_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        "old-task-1",
        "Legacy plain task",
        "Before newer columns existed",
        "todo",
        "medium",
        null,
        null,
        JSON.stringify({ id: "old-task-1", title: "Legacy plain task" }),
        1_690_000_000_000,
        1_690_000_001_000,
      );
      db.prepare(
        "INSERT INTO action_items (id, title, description, status, priority, project_id, ref_number, item_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        "old-ticket-7",
        "Legacy project ticket",
        "Kept intact on upgrade",
        "in_progress",
        "high",
        "proj-old",
        7,
        JSON.stringify({ id: "old-ticket-7", title: "Legacy project ticket", refNumber: 7 }),
        1_690_000_000_000,
        1_690_000_002_000,
      );
      db.prepare(
        "INSERT INTO action_item_updates (id, item_id, kind, body, author, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      ).run("old-upd-1", "old-ticket-7", "status_change", "todo -> in_progress", "operator", 1_690_000_002_000);
      db.prepare(
        "INSERT INTO action_item_links (id, source_item_id, target_item_id, kind, created_at) VALUES (?, ?, ?, ?, ?)",
      ).run("old-lnk-1", "old-task-1", "old-ticket-7", "blocks", 1_690_000_002_000);
    } finally {
      db.close();
    }

    const beforeStat = statSync(legacyDbPath);
    const taskStore = guardedStore(taskSchemaSql);
    const ticketStore = guardedStore(ticketSchemaSql);
    const taskTransport = taskStore.client("lens-tasks");
    const ticketTransport = ticketStore.client("lens-tickets");

    const report = await takeoverLegacyBoard({
      dataHome,
      taskTransport,
      ticketTransport,
      now: () => 1_700_000_000_000,
    });
    expect(report.tasksReport.status).toBe("imported");
    expect(report.ticketsReport.status).toBe("imported");
    expect(report.tasksReport.unreadable).toEqual([]);
    expect(report.ticketsReport.unreadable).toEqual([]);

    const taskService = createTaskService({ transport: taskTransport });
    const ticketService = createTicketService({ transport: ticketTransport, tasks: taskService });

    const plain = await taskService.getTask("old-task-1");
    expect(plain?.title).toBe("Legacy plain task");
    expect(await ticketService.getTicket("old-task-1")).toBeNull();

    const upgraded = await ticketService.getTicket("old-ticket-7");
    expect(upgraded?.task.title).toBe("Legacy project ticket");
    expect(upgraded?.ticket.refNumber).toBe(7);
    expect(upgraded?.task.blockedBy).toEqual(["old-task-1"]);
    expect((await taskService.listStageHistory({ taskId: "old-ticket-7" })).length).toBe(1);

    // Legacy DB remains untouched (read-only).
    const afterStat = statSync(legacyDbPath);
    expect(afterStat.size).toBe(beforeStat.size);
    expect(afterStat.mtimeMs).toBe(beforeStat.mtimeMs);

    // Repeating takeover is a no-op.
    const repeat = await takeoverLegacyBoard({
      dataHome,
      taskTransport,
      ticketTransport,
      now: () => 1_700_000_010_000,
    });
    expect(repeat.skipped).toBe(true);

    ticketService.stop();
    taskService.stop();
  });

  it("protects both task and ticket halves after title-only, review, link, or document edits across intervening resync and removal", async () => {
    const dataHome = makeTempDataHome();
    const legacyDbPath = path.join(dataHome, "cache", "ui-cache.sqlite3");
    seedSyntheticLegacyDb(legacyDbPath);

    const taskStore = guardedStore(taskSchemaSql);
    const ticketStore = guardedStore(ticketSchemaSql);
    const taskTransport = taskStore.client("lens-tasks");
    const ticketTransport = ticketStore.client("lens-tickets");

    const baseTime = 1_700_000_000_000;
    await takeoverLegacyBoard({
      dataHome,
      taskTransport,
      ticketTransport,
      now: () => baseTime,
    });

    const taskService = createTaskService({ transport: taskTransport });
    const ticketService = createTicketService({ transport: ticketTransport, tasks: taskService });

    // Seed three extra imported tickets so each mutation kind is isolated on its own row.
    const dbSeed = new DatabaseSync(legacyDbPath);
    try {
      const insertItem = dbSeed.prepare(`
        INSERT INTO action_items (
          id, title, description, status, priority, assignee_json,
          acceptance_criteria, origin_json, parent_id, project_id, repo,
          metadata_json, item_json, created_at, updated_at, ref_number
        ) VALUES (?, ?, '', 'todo', 'medium', '{}', '', '{}', NULL, 'proj-alpha', '', '{}', ?, ?, ?, ?)
      `);
      for (const [id, ref] of [
        ["task-doc-edit", 101],
        ["task-rev-edit", 102],
        ["task-lnk-edit", 103],
      ] as const) {
        insertItem.run(id, `Ticket ${ref}`, JSON.stringify({ id, title: `Ticket ${ref}`, refNumber: ref }), baseTime, baseTime, ref);
      }
    } finally {
      dbSeed.close();
    }
    await takeoverLegacyBoard({ dataHome, taskTransport, ticketTransport, now: () => baseTime + 1_000 });
    taskService.invalidate();
    ticketService.invalidate();

    // 1. updateTicket({ title }) only (task-side field only)
    await ticketService.updateTicket("task-ticket-42", { title: "Title-only edit" });
    // 2. addTaskDocument only
    await taskService.addTaskDocument({
      id: "doc-local-1",
      taskId: "task-doc-edit",
      kind: "file",
      target: "notes/local.md",
      label: "Local note",
      createdBy: "operator",
    });
    // 3. recordReview only
    await ticketService.recordReview({
      id: "rev-local-1",
      taskId: "task-rev-edit",
      round: 1,
      reviewer: "rev-agent",
      verdict: "pass",
      summary: "Looks good",
    });
    // 4. addTicketLink only
    await ticketService.addTicketLink({
      id: "lnk-local-1",
      sourceTaskId: "task-lnk-edit",
      kind: "relates_to",
      toType: "url",
      toRef: "https://example.com/spec",
      createdBy: "operator",
    });

    // Intervening unrelated resync while all four rows are STILL present in legacy.
    const dbIntervening = new DatabaseSync(legacyDbPath);
    try {
      dbIntervening.prepare("UPDATE action_items SET description = ?, updated_at = ? WHERE id = ?").run(
        "Unrelated edit",
        baseTime + 2_000,
        "idea-plain-1",
      );
      dbIntervening.prepare("UPDATE action_tracks SET summary = ?, updated_at = ? WHERE id = ?").run(
        "Unrelated track edit",
        baseTime + 2_000,
        "trk-1",
      );
    } finally {
      dbIntervening.close();
    }

    const interveningAt = Date.now() + 10_000;
    const intervening = await takeoverLegacyBoard({
      dataHome,
      taskTransport,
      ticketTransport,
      now: () => interveningAt,
    });
    expect(intervening.tasksReport.status).toBe("resynced");
    expect(intervening.ticketsReport.status).toBe("resynced");

    // Now remove all four items from legacy WITHOUT tombstones and run another resync.
    const dbRemove = new DatabaseSync(legacyDbPath);
    try {
      dbRemove
        .prepare("DELETE FROM action_items WHERE id IN (?, ?, ?, ?)")
        .run("task-ticket-42", "task-doc-edit", "task-rev-edit", "task-lnk-edit");
    } finally {
      dbRemove.close();
    }

    const afterRemoval = await takeoverLegacyBoard({
      dataHome,
      taskTransport,
      ticketTransport,
      now: () => interveningAt + 60_000,
    });
    expect(afterRemoval.tasksReport.status).toBe("resynced");
    expect(afterRemoval.ticketsReport.status).toBe("resynced");

    taskService.invalidate();
    ticketService.invalidate();

    // All four tickets, backing tasks, and local child rows survive intact.
    const t42 = await ticketService.getTicket("task-ticket-42");
    expect(t42?.task.title).toBe("Title-only edit");
    expect(t42?.ticket.refNumber).toBe(42);

    const tDoc = await ticketService.getTicket("task-doc-edit");
    expect(tDoc?.ticket.refNumber).toBe(101);
    expect((await taskService.listTaskDocuments("task-doc-edit")).map((d) => d.id)).toContain("doc-local-1");

    const tRev = await ticketService.getTicket("task-rev-edit");
    expect(tRev?.ticket.refNumber).toBe(102);
    expect(tRev?.reviews.map((r) => r.id)).toContain("rev-local-1");

    const tLnk = await ticketService.getTicket("task-lnk-edit");
    expect(tLnk?.ticket.refNumber).toBe(103);
    expect(tLnk?.links.map((l) => l.id)).toContain("lnk-local-1");

    ticketService.stop();
    taskService.stop();
  });

  it("does not replay removed or replaced imported documents on protected tasks and preserves targets of local links", async () => {
    const dataHome = makeTempDataHome();
    const legacyDbPath = path.join(dataHome, "cache", "ui-cache.sqlite3");
    seedSyntheticLegacyDb(legacyDbPath);

    // Seed an imported document D on task-ticket-42 and another ticket B (task-target-b) in legacy.
    const dbSeed = new DatabaseSync(legacyDbPath);
    const baseTime = 1_700_000_000_000;
    try {
      dbSeed.prepare(`
        INSERT INTO action_item_documents (id, item_id, kind, target, label, created_by, created_at)
        VALUES (?, ?, 'file', ?, ?, 'operator', ?)
      `).run("doc-imp-remove", "task-ticket-42", "notes/remove-me.md", "Remove me", baseTime);
      dbSeed.prepare(`
        INSERT INTO action_items (
          id, title, description, status, priority, assignee_json,
          acceptance_criteria, origin_json, parent_id, project_id, repo,
          metadata_json, item_json, created_at, updated_at, ref_number
        ) VALUES (?, ?, '', 'todo', 'medium', '{}', '', '{}', NULL, 'proj-alpha', '', '{}', ?, ?, ?, ?)
      `).run("task-replace-doc", "Replace doc", JSON.stringify({ id: "task-replace-doc", title: "Replace doc", refNumber: 104 }), baseTime, baseTime, 104);
      dbSeed.prepare(`
        INSERT INTO action_item_documents (id, item_id, kind, target, label, created_by, created_at)
        VALUES (?, ?, 'file', ?, ?, 'operator', ?)
      `).run("doc-imp-replace", "task-replace-doc", "notes/same-target.md", "Old doc", baseTime);
      dbSeed.prepare(`
        INSERT INTO action_items (
          id, title, description, status, priority, assignee_json,
          acceptance_criteria, origin_json, parent_id, project_id, repo,
          metadata_json, item_json, created_at, updated_at, ref_number
        ) VALUES (?, ?, '', 'todo', 'medium', '{}', '', '{}', NULL, 'proj-alpha', '', '{}', ?, ?, ?, ?)
      `).run("task-target-b", "Target B", JSON.stringify({ id: "task-target-b", title: "Target B", refNumber: 105 }), baseTime, baseTime, 105);
    } finally {
      dbSeed.close();
    }

    const taskStore = guardedStore(taskSchemaSql);
    const ticketStore = guardedStore(ticketSchemaSql);
    const taskTransport = taskStore.client("lens-tasks");
    const ticketTransport = ticketStore.client("lens-tickets");

    await takeoverLegacyBoard({ dataHome, taskTransport, ticketTransport, now: () => baseTime });
    const taskService = createTaskService({ transport: taskTransport });
    const ticketService = createTicketService({ transport: ticketTransport, tasks: taskService });

    // 1. Remove imported doc D locally on task-ticket-42 (bumps task updated_at/revision -> protected).
    await taskService.removeTaskDocument("doc-imp-remove");
    // 2. Replace imported doc with a new ID at the exact same (task_id, target) unique key.
    await taskService.removeTaskDocument("doc-imp-replace");
    await taskService.addTaskDocument({
      id: "doc-local-replacement",
      taskId: "task-replace-doc",
      kind: "file",
      target: "notes/same-target.md",
      label: "Replacement doc",
      createdBy: "operator",
    });
    // 3. Add a local link from task-proj-noticket -> task-target-b.
    await ticketService.addTicketLink({
      id: "lnk-local-ab",
      sourceTaskId: "task-proj-noticket",
      targetTaskId: "task-target-b",
      kind: "relates_to",
      toType: "item",
      toRef: "task-target-b",
      createdBy: "operator",
    });

    // Unrelated legacy change + remove target B without tombstone.
    const dbResync = new DatabaseSync(legacyDbPath);
    try {
      dbResync.prepare("UPDATE action_items SET description = ?, updated_at = ? WHERE id = ?").run(
        "Unrelated tweak",
        baseTime + 2_000,
        "idea-plain-1",
      );
      dbResync.prepare("DELETE FROM action_items WHERE id = ?").run("task-target-b");
    } finally {
      dbResync.close();
    }

    await takeoverLegacyBoard({ dataHome, taskTransport, ticketTransport, now: () => baseTime + 10_000 });
    taskService.invalidate();
    ticketService.invalidate();

    // Removed doc does NOT return.
    expect((await taskService.listTaskDocuments("task-ticket-42")).map((d) => d.id)).not.toContain("doc-imp-remove");
    // Replaced doc does NOT collide or revert to old ID.
    const replacedDocs = await taskService.listTaskDocuments("task-replace-doc");
    expect(replacedDocs.map((d) => d.id)).toEqual(["doc-local-replacement"]);
    expect(replacedDocs[0].label).toBe("Replacement doc");
    // Local A -> B link and its target B both survive legacy removal of B.
    const srcTicket = await ticketService.getTicket("task-proj-noticket");
    expect(srcTicket?.links.map((l) => l.id)).toContain("lnk-local-ab");
    expect(await ticketService.getTicket("task-target-b")).not.toBeNull();

    ticketService.stop();
    taskService.stop();
  });
});
