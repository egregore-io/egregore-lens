// Board successor 5 (Bravo 2026-11-24): the plan-comment sync decides what to
// write (and whether to write at all) from the LATEST ticket and the columns'
// kinds after its FINAL await, on the reopen and fallback paths as on the
// close path. Lane controls beside Bravo's "b252:" witness.
import { beforeEach, expect, it, vi } from "vitest";
import type { PersistedActionItem, ProjectDoc } from "@/ui/extensions/host";

const host = vi.hoisted(() => ({
  reads: [] as Array<() => Promise<{ items: PersistedActionItem[] }>>,
  update: vi.fn(
    async (id: string, patch: Partial<PersistedActionItem>, _options?: { expectedProjectId?: string }) =>
      ({ id, ...patch }) as PersistedActionItem,
  ),
}));

vi.mock("@/ui/extensions/host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/ui/extensions/host")>()),
  createExtensionStorage: () => ({ readJson: (_k: string, fallback: unknown) => fallback, writeJson: () => undefined }),
  listActionItems: () => host.reads.shift()!(),
  createActionItem: vi.fn(async (item: PersistedActionItem) => item),
  updateActionItem: host.update,
}));

import { __actionColumnsTest, builtInActionColumns } from "@/ui/extensions/host";
import { planCommentActionId, syncPlanCommentActionItem } from "./planCommentStore";

const doc = { slug: "roadmap", title: "Roadmap", path: "plans/roadmap.md", owner: "", repo: "" } as unknown as ProjectDoc;
const ticket = (status: string) =>
  ({ id: planCommentActionId("p1", "roadmap"), status, egregoreProjectId: "p1", metadata: {} }) as unknown as PersistedActionItem;

/** p1's built-in columns with "shipped" added, of the given kind, and the given fallback. */
function board(shippedKind: "done" | "active", fallback: string) {
  const base = builtInActionColumns("p1");
  const done = base.columns.find((column) => column.id === "done")!;
  return {
    ...base,
    fallback_id: fallback,
    columns: [...base.columns, { ...done, id: "shipped", name: "Shipped", kind: shippedKind, position: done.position + 0.5 }],
  };
}

/** The first read answers at once; the final read waits until `release`. */
function reads(first: PersistedActionItem[], final: PersistedActionItem[]) {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let finalStarted!: () => void;
  const started = new Promise<void>((resolve) => { finalStarted = resolve; });
  host.reads = [
    async () => ({ items: first }),
    async () => { finalStarted(); await held; return { items: final }; },
  ];
  return { release, started };
}

beforeEach(() => {
  host.update.mockClear();
  __actionColumnsTest.reset();
});

it("a reopen whose column stopped being done-kind during the final read only refreshes the text", async () => {
  __actionColumnsTest.publish(board("done", "backlog"));
  const gate = reads([ticket("shipped")], [ticket("shipped")]);
  const pending = syncPlanCommentActionItem({ doc, openCount: 1, projectId: "p1", live: () => true });
  await gate.started;
  __actionColumnsTest.publish(board("active", "backlog"));
  gate.release();
  expect(await pending).toBe("updated");
  expect(host.update.mock.calls[0]![1]).not.toHaveProperty("status");
});

it("a reopen goes to the fallback column as it is after the final read", async () => {
  __actionColumnsTest.publish(board("done", "backlog"));
  const gate = reads([ticket("shipped")], [ticket("shipped")]);
  const pending = syncPlanCommentActionItem({ doc, openCount: 1, projectId: "p1", live: () => true });
  await gate.started;
  __actionColumnsTest.publish(board("done", "todo"));
  gate.release();
  expect(await pending).toBe("reopened");
  expect(host.update.mock.calls[0]![1]).toMatchObject({ status: "todo", completedAt: null });
});

it("a ticket that became done-kind during the final read is not closed again", async () => {
  __actionColumnsTest.publish(board("done", "backlog"));
  const gate = reads([ticket("todo")], [ticket("shipped")]);
  const pending = syncPlanCommentActionItem({ doc, openCount: 0, projectId: "p1", live: () => true });
  await gate.started;
  gate.release();
  expect(await pending).toBe("skipped");
  expect(host.update).not.toHaveBeenCalled();
});

it("a ticket gone by the final read gets no write", async () => {
  __actionColumnsTest.publish(board("done", "backlog"));
  const gate = reads([ticket("todo")], []);
  const pending = syncPlanCommentActionItem({ doc, openCount: 1, projectId: "p1", live: () => true });
  await gate.started;
  gate.release();
  expect(await pending).toBe("moved");
  expect(host.update).not.toHaveBeenCalled();
});
