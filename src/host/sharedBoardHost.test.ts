// @vitest-environment node
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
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

  it("keeps src/tasks/core free of any imports from tickets/core", () => {
    const tasksCoreDir = path.resolve(process.cwd(), "src/tasks/core");
    for (const file of readdirSync(tasksCoreDir)) {
      if (!file.endsWith(".ts")) continue;
      const content = readFileSync(path.join(tasksCoreDir, file), "utf8");
      expect(content, file).not.toMatch(/tickets\/core/);
    }
  });
});
