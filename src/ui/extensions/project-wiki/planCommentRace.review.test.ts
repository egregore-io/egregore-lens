// The plan-comment ticket a document keeps on its project's board (board
// successor 2, Bravo 2026-11-24): completion by column KIND, for writers too.
// Created and reopened in the board's fallback column, closed in its
// done-kind column (never the literal "todo" or "done"), skipped when it is
// already done, nothing written when the board's columns are not read or
// have no such column, and nothing written once Lens moved on.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PersistedActionItem, ProjectDoc } from "@/ui/extensions/host";

const host = vi.hoisted(() => ({
  items: [] as PersistedActionItem[],
  create: vi.fn(async (item: PersistedActionItem) => item),
  update: vi.fn(async (id: string, patch: Partial<PersistedActionItem>) => ({ id, ...patch }) as PersistedActionItem),
}));

vi.mock("@/ui/extensions/host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/ui/extensions/host")>()),
  createExtensionStorage: () => ({ readJson: (_k: string, fallback: unknown) => fallback, writeJson: () => undefined }),
  listActionItems: async () => ({ items: host.items }),
  createActionItem: host.create,
  updateActionItem: host.update,
}));

import { __actionColumnsTest, builtInActionColumns } from "@/ui/extensions/host";
import { planCommentActionId, syncPlanCommentActionItem } from "./planCommentStore";

const doc = { slug: "roadmap", title: "Roadmap", path: "plans/roadmap.md", owner: "", repo: "" } as unknown as ProjectDoc;
const ID = planCommentActionId("p1", "roadmap");

function existing(status: string): PersistedActionItem {
  return { id: ID, status, egregoreProjectId: "p1", metadata: { open_comments: 1 } } as unknown as PersistedActionItem;
}

/** p1's columns with the id "done" re-kinded active, "shipped" of the done kind, and "backlog" the fallback. */
function shippedBoard() {
  const base = builtInActionColumns("p1");
  return {
    ...base,
    fallback_id: "backlog",
    columns: base.columns.flatMap((column) => column.id !== "done"
      ? [column.id === "backlog" ? { ...column, kind: "not_started" as const } : column]
      : [{ ...column, kind: "active" as const }, { ...column, id: "shipped", name: "Shipped", position: column.position + 0.5 }]),
  };
}

beforeEach(() => {
  host.items = [];
  host.create.mockClear();
  host.update.mockClear();
  __actionColumnsTest.reset();
});

describe("plan-comment sync by column kind", () => {
  it("b252: a column re-kind during the new final list must not write the old done id", async()=>{
    __actionColumnsTest.publish(builtInActionColumns("p1"));
    host.items=[existing("todo")];
    const pending=syncPlanCommentActionItem({doc,openCount:0,projectId:"p1",live:()=>true});
    await Promise.resolve();
    __actionColumnsTest.publish(shippedBoard());
    await pending;
    expect(host.update.mock.calls.map(([,p])=>p.status)).not.toContain("done");
  });
  it("review: a P1 list result is not permission to close a ticket now in P2", async () => {
    __actionColumnsTest.publish(builtInActionColumns("p1"));
    __actionColumnsTest.publish(builtInActionColumns("p2"));
    host.items = [existing("todo")];
    const pending = syncPlanCommentActionItem({doc, openCount:0, projectId:"p1", live:()=>true});
    // listActionItems already took its snapshot on P1. An independent move commits
    // before the awaiting sync continues. Both boards accept the same done id.
    host.items = [{...host.items[0]!, egregoreProjectId:"p2"}];
    await pending;
    expect(host.update.mock.calls).toEqual([]);
  });
  it("review: a wiki ticket moved to another project never receives its old project's completion", async () => {
    __actionColumnsTest.publish(shippedBoard());
    __actionColumnsTest.publish(builtInActionColumns("p2"));
    host.items = [{ ...existing("todo"), egregoreProjectId:"p2" }];
    await syncPlanCommentActionItem({ doc, openCount: 0, projectId:"p1", live:()=>true });
    expect(host.update).not.toHaveBeenCalled();
  });
  it("closes into the board's done-kind column, never the literal done", async () => {
    __actionColumnsTest.publish(shippedBoard());
    host.items = [existing("todo")];
    expect(await syncPlanCommentActionItem({ doc, openCount: 0, projectId: "p1", live: () => true })).toBe("closed");
    expect(host.update).toHaveBeenCalledTimes(1);
    expect(host.update.mock.calls[0]![1]).toMatchObject({ status: "shipped" });
  });

  it("skips a ticket already in a done-kind column", async () => {
    __actionColumnsTest.publish(shippedBoard());
    host.items = [existing("shipped")];
    expect(await syncPlanCommentActionItem({ doc, openCount: 0, projectId: "p1", live: () => true })).toBe("skipped");
    expect(host.update).not.toHaveBeenCalled();
  });

  it("creates in the board's fallback column, never the literal todo", async () => {
    __actionColumnsTest.publish(shippedBoard());
    expect(await syncPlanCommentActionItem({ doc, openCount: 2, projectId: "p1", live: () => true })).toBe("created");
    expect(host.create.mock.calls[0]![0]).toMatchObject({ id: ID, status: "backlog", egregoreProjectId: "p1" });
  });

  it("reopens a done-kind ticket into the fallback column; an open one keeps its column", async () => {
    __actionColumnsTest.publish(shippedBoard());
    host.items = [existing("shipped")];
    expect(await syncPlanCommentActionItem({ doc, openCount: 1, projectId: "p1", live: () => true })).toBe("reopened");
    expect(host.update.mock.calls[0]![1]).toMatchObject({ status: "backlog", completedAt: null });
    host.update.mockClear();
    host.items = [existing("in_progress")];
    expect(await syncPlanCommentActionItem({ doc, openCount: 1, projectId: "p1", live: () => true })).toBe("updated");
    expect(host.update.mock.calls[0]![1]).not.toHaveProperty("status");
  });

  it("writes no substitute when the board has no done-kind column or its columns are not read", async () => {
    const base = builtInActionColumns("p1");
    __actionColumnsTest.publish({ ...base, columns: base.columns.map((column) => (column.kind === "done" ? { ...column, kind: "active" as const } : column)) });
    host.items = [existing("todo")];
    expect(await syncPlanCommentActionItem({ doc, openCount: 0, projectId: "p1", live: () => true })).toBe("unavailable");
    __actionColumnsTest.reset();
    expect(await syncPlanCommentActionItem({ doc, openCount: 2, projectId: "p2", live: () => true })).toBe("unavailable");
    expect(host.update).not.toHaveBeenCalled();
    expect(host.create).not.toHaveBeenCalled();
  });

  it("writes nothing once the project or visit it started on is gone", async () => {
    __actionColumnsTest.publish(shippedBoard());
    host.items = [existing("todo")];
    let current = true;
    const pending = syncPlanCommentActionItem({ doc, openCount: 0, projectId: "p1", live: () => current });
    current = false;
    expect(await pending).toBe("stopped");
    expect(host.update).not.toHaveBeenCalled();
  });
});
