// @vitest-environment node
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { guardedStore } from "@/stores/threads/__tests__/guardedStore";
import { taskTables } from "@/tasks/core/schema";
import { ticketTables } from "@/tickets/core/schema";
import { LensStoreError } from "@/threads/storage/transport";
import { coreTakeoverTables } from "./coreTakeover";
import { sharedBoardHost } from "./sharedBoardHost";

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
  const dir = mkdtempSync(path.join(os.tmpdir(), "lens-shared-board-host-"));
  tempDirs.push(dir);
  return dir;
}

function seedLegacyBoardDb(dbPath: string): void {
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
        created_at REAL NOT NULL,
        created_by TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE board_columns (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        colour TEXT NOT NULL DEFAULT '',
        position INTEGER NOT NULL DEFAULT 0,
        counts_in_metrics INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE board_column_scopes (
        scope TEXT PRIMARY KEY,
        updated_at REAL NOT NULL
      );
      CREATE TABLE project_tracks (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        name TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        position INTEGER NOT NULL DEFAULT 0,
        state TEXT NOT NULL DEFAULT 'active',
        created_at REAL NOT NULL,
        updated_at REAL NOT NULL
      );
      CREATE TABLE deleted_ticket_refs (
        item_id TEXT PRIMARY KEY,
        ref_number INTEGER,
        deleted_at REAL NOT NULL
      );
      CREATE TABLE ticket_ref_counters (
        name TEXT PRIMARY KEY,
        next_value INTEGER NOT NULL
      );
      CREATE TABLE stage_history (
        id TEXT PRIMARY KEY,
        item_id TEXT NOT NULL,
        from_status TEXT,
        to_status TEXT NOT NULL,
        actor TEXT NOT NULL,
        changed_at REAL NOT NULL,
        note TEXT NOT NULL DEFAULT ''
      );
    `);
    const now = 1_700_000_000_000;
    db.prepare(`
      INSERT INTO action_items (
        id, title, description, status, priority, assignee_json, acceptance_criteria,
        origin_json, project_id, metadata_json, item_json, created_at, updated_at,
        ref_number, status_changed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      "legacy-1",
      "Imported legacy item",
      "Brought over from old store",
      "todo",
      "medium",
      "{}",
      "",
      "{}",
      "proj-1",
      JSON.stringify({ ticketType: "feature" }),
      JSON.stringify({ id: "legacy-1", ref: "T-7", kind: "ticket", projectId: "proj-1" }),
      now,
      now,
      7,
      now,
    );
    db.prepare("INSERT INTO ticket_ref_counters (name, next_value) VALUES ('default', 8)").run();
  } finally {
    db.close();
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("sharedBoardHost", () => {
  it("runs tasks cleanly with Project Management disabled and never touches ticketStorage", async () => {
    const dataHome = makeTempDataHome();
    const taskDb = guardedStore(taskSchemaSql);
    const taskTransport = taskDb.client("lens-tasks");
    const ticketStorage = vi.fn(async () => {
      throw new Error("ticketStorage should not be called when PM is off");
    });

    const host = sharedBoardHost({
      dataHome,
      taskStorage: async () => taskTransport,
      ticketStorage,
      projectManagementEnabled: false,
    });

    try {
      expect(await host.start()).toBe(true);
      expect(host.projectManagementEnabled()).toBe(false);
      expect(ticketStorage).not.toHaveBeenCalled();

      const created = await host.tasks.createTask({
        title: "Personal errand",
        description: "No project attached",
      });
      const fetched = await host.tasks.getTask(created.id);
      expect(fetched?.title).toBe("Personal errand");
      expect(fetched?.ticket).toBeNull();

      await expect(host.tickets.listTickets()).rejects.toMatchObject({
        name: "LensStoreError",
        kind: "plugin_required",
      });
    } finally {
      host.stop();
    }
  });

  it("preserves ticket data, links, reviews, tracks, and decisions across PM off/on without loss", async () => {
    const dataHome = makeTempDataHome();
    const taskDb = guardedStore(taskSchemaSql);
    const ticketDb = guardedStore(ticketSchemaSql);
    const taskTransport = taskDb.client("lens-tasks");
    const ticketTransport = ticketDb.client("lens-tickets");

    const host = sharedBoardHost({
      dataHome,
      taskStorage: async () => taskTransport,
      ticketStorage: async () => ticketTransport,
      projectManagementEnabled: true,
    });

    try {
      expect(await host.start()).toBe(true);

      const track = await host.tickets.saveTrack({
        projectId: "proj-1",
        name: "Core track",
        summary: "Storage separation",
      });
      const created = await host.tickets.createTicket({
        title: "Split tasks and tickets",
        projectId: "proj-1",
        kind: "feature",
        refNumber: 42,
        trackId: track.id,
        reviewer: "reviewer-a",
      });
      await host.tickets.recordReview({
        taskId: created.task.id,
        round: 1,
        reviewer: "reviewer-a",
        verdict: "pass",
        summary: "Looks clean",
      });
      await host.tickets.addTicketLink({
        sourceTaskId: created.task.id,
        kind: "pr",
        toType: "pull_request",
        toRef: "org/repo#38",
        createdBy: "builder-a",
      });
      await host.tickets.saveDecision({
        projectId: "proj-1",
        title: "One task store",
        summary: "PM overlays ticket rows by task_id",
      });

      // Turn PM off: ticket access refuses cleanly, task access continues uninterrupted.
      expect(await host.setProjectManagementEnabled(false)).toBe(true);
      expect(host.projectManagementEnabled()).toBe(false);
      await expect(host.tickets.getTicket(42)).rejects.toBeInstanceOf(LensStoreError);

      const whileOff = await host.tasks.getTask(created.task.id);
      expect(whileOff?.title).toBe("Split tasks and tickets");
      expect(whileOff?.ticket).toBeNull();

      const pureTask = await host.tasks.createTask({
        title: "Standalone task while PM is off",
      });
      expect((await host.tasks.getTask(pureTask.id))?.ticket).toBeNull();

      // Turn PM back on: all ticket metadata, links, reviews, tracks, and decisions return.
      expect(await host.setProjectManagementEnabled(true)).toBe(true);
      expect(host.projectManagementEnabled()).toBe(true);

      const restored = await host.tickets.getTicket(42);
      expect(restored).not.toBeNull();
      expect(restored!.task.id).toBe(created.task.id);
      expect(restored!.ticket.refNumber).toBe(42);
      expect(restored!.ticket.reviewer).toBe("reviewer-a");
      expect(restored!.reviews).toHaveLength(1);
      expect(restored!.reviews[0]?.verdict).toBe("pass");
      expect(restored!.links).toHaveLength(1);
      expect(restored!.links[0]?.toRef).toBe("org/repo#38");

      expect((await host.tasks.getTask(created.task.id))?.ticket?.refNumber).toBe(42);
      expect((await host.tasks.getTask(pureTask.id))?.ticket).toBeNull();
      expect(await host.tickets.listTracks("proj-1")).toHaveLength(1);
      expect(await host.tickets.listDecisions("proj-1")).toHaveLength(1);
    } finally {
      host.stop();
    }
  });

  it("imports legacy tasks on first boot with PM off and attaches legacy tickets when PM turns on", async () => {
    const dataHome = makeTempDataHome();
    seedLegacyBoardDb(path.join(dataHome, "cache", "ui-cache.sqlite3"));
    const taskTransport = guardedStore(taskSchemaSql).client("lens-tasks");
    const ticketTransport = guardedStore(ticketSchemaSql).client("lens-tickets");
    const ticketStorage = vi.fn(async () => ticketTransport);

    const host = sharedBoardHost({
      dataHome,
      taskStorage: async () => taskTransport,
      ticketStorage,
      projectManagementEnabled: false,
    });

    try {
      expect(await host.start()).toBe(true);
      expect(ticketStorage).not.toHaveBeenCalled();
      expect(host.tasksTakeover()?.status).toBe("imported");

      const importedTask = await host.tasks.getTask("legacy-1");
      expect(importedTask?.title).toBe("Imported legacy item");
      expect(importedTask?.ticket).toBeNull();

      expect(await host.setProjectManagementEnabled(true)).toBe(true);
      expect(ticketStorage).toHaveBeenCalledTimes(1);
      expect(host.lastTakeover()?.tasksReport.status).toBe("unchanged");
      expect(host.lastTakeover()?.ticketsReport.status).toBe("imported");
      expect((await host.tickets.getTicket(7))?.task.id).toBe("legacy-1");
      expect((await host.tasks.getTask("legacy-1"))?.ticket?.refNumber).toBe(7);
    } finally {
      host.stop();
    }
  });

  it("imports legacy tasks when ticket startup fails and attaches overlay on retryPlugin", async () => {
    const dataHome = makeTempDataHome();
    seedLegacyBoardDb(path.join(dataHome, "cache", "ui-cache.sqlite3"));
    const taskTransport = guardedStore(taskSchemaSql).client("lens-tasks");
    const ticketTransport = guardedStore(ticketSchemaSql).client("lens-tickets");
    let failTicket = true;
    const ticketStorage = vi.fn(async () => {
      if (failTicket) {
        throw new LensStoreError("plugin_required", "Ticket plugin unavailable");
      }
      return ticketTransport;
    });

    const host = sharedBoardHost({
      dataHome,
      taskStorage: async () => taskTransport,
      ticketStorage,
      projectManagementEnabled: true,
    });

    try {
      expect(await host.start()).toBe(true);
      expect(host.pluginRequired()).toBe(true);
      expect((await host.tasks.getTask("legacy-1"))?.title).toBe("Imported legacy item");
      expect((await host.tasks.getTask("legacy-1"))?.ticket).toBeNull();

      failTicket = false;
      host.retryPlugin();
      await vi.waitFor(async () => {
        expect(host.pluginRequired()).toBe(false);
        expect((await host.tickets.getTicket(7))?.task.id).toBe("legacy-1");
      });
      expect((await host.tasks.getTask("legacy-1"))?.ticket?.refNumber).toBe(7);
      expect(ticketStorage).toHaveBeenCalledTimes(2);
    } finally {
      host.stop();
    }
  });

  it.each(["resolve", "reject"] as const)(
    "isolates stale ticket startup %s across off/on so the newer overlay stays live",
    async (staleOutcome) => {
      const dataHome = makeTempDataHome();
      const taskTransport = guardedStore(taskSchemaSql).client("lens-tasks");
      const ticketTransport = guardedStore(ticketSchemaSql).client("lens-tickets");
      const staleGate = deferred<void>();
      let attempt = 0;

      const host = sharedBoardHost({
        dataHome,
        taskStorage: async () => taskTransport,
        ticketStorage: async () => {
          attempt += 1;
          if (attempt === 1) {
            return {
              ...ticketTransport,
              read: async (req) => {
                await staleGate.promise;
                if (staleOutcome === "reject") {
                  throw new LensStoreError("plugin_required", "Stale attempt failed");
                }
                return ticketTransport.read(req);
              },
            };
          }
          return ticketTransport;
        },
        projectManagementEnabled: true,
      });

      try {
        const firstStart = host.start();
        await vi.waitFor(() => expect(attempt).toBe(1));

        expect(await host.setProjectManagementEnabled(false)).toBe(true);
        expect(await host.setProjectManagementEnabled(true)).toBe(true);

        const created = await host.tickets.createTicket({
          title: "Overlay winner",
          projectId: "proj-1",
          kind: "feature",
          refNumber: staleOutcome === "resolve" ? 77 : 88,
        });

        staleGate.resolve();
        await firstStart;

        const expectedRef = staleOutcome === "resolve" ? 77 : 88;
        expect(host.pluginRequired()).toBe(false);
        expect((await host.tickets.getTicket(expectedRef))?.task.id).toBe(created.task.id);
        expect((await host.tasks.getTask(created.task.id))?.ticket?.refNumber).toBe(expectedRef);
      } finally {
        host.stop();
      }
    },
  );

  it("never attaches an already-captured stale snapshot after PM turns off or switches off/on", async () => {
    const dataHome = makeTempDataHome();
    const taskTransport = guardedStore(taskSchemaSql).client("lens-tasks");
    const oldTicketTransport = guardedStore(ticketSchemaSql).client("lens-tickets");
    const newTicketTransport = guardedStore(ticketSchemaSql).client("lens-tickets");

    const seedHost = sharedBoardHost({
      dataHome,
      taskStorage: async () => taskTransport,
      ticketStorage: async () => oldTicketTransport,
      projectManagementEnabled: true,
    });
    expect(await seedHost.start()).toBe(true);
    const sharedTask = await seedHost.tickets.createTicket({
      title: "Shared task across snapshots",
      projectId: "proj-1",
      kind: "feature",
      refNumber: 11,
      reviewer: "old-reviewer",
    });
    seedHost.stop();

    // Seed the replacement ticket store with different overlay metadata for the same task.
    const seedNew = sharedBoardHost({
      dataHome,
      taskStorage: async () => taskTransport,
      ticketStorage: async () => newTicketTransport,
      projectManagementEnabled: true,
    });
    expect(await seedNew.start()).toBe(true);
    await seedNew.tickets.promoteTaskToTicket(sharedTask.task.id, {
      kind: "bug",
      refNumber: 99,
      reviewer: "new-reviewer",
    });
    seedNew.stop();

    // Delay returning the already-read old snapshot page from attempt 1.
    const snapshotGate = deferred<void>();
    const readEntered = deferred<void>();
    let attempt = 0;

    const host = sharedBoardHost({
      dataHome,
      taskStorage: async () => taskTransport,
      ticketStorage: async () => {
        attempt += 1;
        if (attempt === 1) {
          return {
            ...oldTicketTransport,
            read: async (req) => {
              const captured = await oldTicketTransport.read(req);
              if (req.table === "project_tickets") {
                readEntered.resolve();
                await snapshotGate.promise;
              }
              return captured;
            },
          };
        }
        return newTicketTransport;
      },
      projectManagementEnabled: true,
    });

    try {
      const firstStart = host.start();
      await readEntered.promise;

      // Turning PM off while the old snapshot is in flight keeps task free of ticket fields.
      expect(await host.setProjectManagementEnabled(false)).toBe(true);
      expect((await host.tasks.getTask(sharedTask.task.id))?.ticket).toBeNull();

      // Releasing the stale snapshot while PM is off must NOT attach old ticket fields.
      snapshotGate.resolve();
      await firstStart;
      expect((await host.tasks.getTask(sharedTask.task.id))?.ticket).toBeNull();

      // Turning PM back on attaches only the new overlay metadata.
      expect(await host.setProjectManagementEnabled(true)).toBe(true);
      expect((await host.tasks.getTask(sharedTask.task.id))?.ticket?.refNumber).toBe(99);
      expect((await host.tasks.getTask(sharedTask.task.id))?.ticket?.kind).toBe("bug");
    } finally {
      host.stop();
    }

    // Also test releasing the already-captured old snapshot AFTER off -> on completes.
    const secondGate = deferred<void>();
    const secondReadEntered = deferred<void>();
    let secondAttempt = 0;
    const host2 = sharedBoardHost({
      dataHome,
      taskStorage: async () => taskTransport,
      ticketStorage: async () => {
        secondAttempt += 1;
        if (secondAttempt === 1) {
          return {
            ...oldTicketTransport,
            read: async (req) => {
              const captured = await oldTicketTransport.read(req);
              if (req.table === "project_tickets") {
                secondReadEntered.resolve();
                await secondGate.promise;
              }
              return captured;
            },
          };
        }
        return newTicketTransport;
      },
      projectManagementEnabled: true,
    });

    try {
      const firstStart = host2.start();
      await secondReadEntered.promise;

      expect(await host2.setProjectManagementEnabled(false)).toBe(true);
      expect((await host2.tasks.getTask(sharedTask.task.id))?.ticket).toBeNull();

      expect(await host2.setProjectManagementEnabled(true)).toBe(true);
      expect((await host2.tasks.getTask(sharedTask.task.id))?.ticket?.refNumber).toBe(99);

      secondGate.resolve();
      await firstStart;

      expect((await host2.tasks.getTask(sharedTask.task.id))?.ticket?.refNumber).toBe(99);
      expect((await host2.tasks.getTask(sharedTask.task.id))?.ticket?.kind).toBe("bug");
    } finally {
      host2.stop();
    }
  });

  it("keeps src/tasks/core free of any imports from tickets/core", () => {
    const tasksCoreDir = path.resolve(process.cwd(), "src/tasks/core");
    for (const file of readdirSync(tasksCoreDir)) {
      if (!file.endsWith(".ts")) continue;
      const content = readFileSync(path.join(tasksCoreDir, file), "utf8");
      expect(content, file).not.toMatch(/tickets\/core/);
    }
  });
});
