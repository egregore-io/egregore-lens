// @vitest-environment jsdom
import { createFakeActionItemsBackend, domainActionItemsRuntime } from "@/runtime/agui/__tests__/fakeActionItemsBackend";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { installLensRuntime, lensRuntimeVisitFor } from "@/runtime/LensRuntimeProvider";
import type { PersistedActionItem } from "@/runtime/types/projects";
import { expect, it, vi } from "vitest";
import { boardThreadOwner, boardThreadSubject, prepareBoardTransition } from "./threadLifecycle";
import type { LensStoreTransport } from "@/threads/storage/transport";

const task = { kind: "task", subject: JSON.stringify(["lens.action-board", "task", 1, "item"]), projectId: "p", key: "item", subjectRef: "T-7" } as const;
const decision = { ...task, kind: "decision", subject: JSON.stringify(["lens.action-board", "decision", 1, "decision"]), key: "decision", subjectRef: "D-4" } as const;
const intent = { mutationId: "board-change-37", nowMs: 3000, state: "done", ownerRevision: 12 };

function fixture() {
  const column = { id: "shipped", project_scope: "p", kind: "done" as "done" | "active" };
  const ticket = { id: "item", egregoreProjectId: "p", ref: "T-7", status: "shipped", updatedAt: 12 };
  const choice = { id: "decision", project_id: "p", ref: "D-4", state: "decided" as const, revision: 5 };
  const list = vi.fn(async () => ({ items: [ticket] }));
  const listColumns = vi.fn(async (_project: string) => ({ project_scope: "p", columns: [column] }));
  const listDecisions = vi.fn(async (_options: { cursor?: string }) => ({
    decisions: [choice], has_more: false, next_cursor: null as string | null,
  }));
  const generation = vi.fn(() => 1);
  const source = { actionItems: { list, listColumns, listDecisions }, generation };
  const read = vi.fn<LensStoreTransport["read"]>().mockResolvedValue({
    rows: [{ id: "a" }], seq: 7, revision: 6, bootEpoch: "b", elapsedMs: 1, truncated: false,
  });
  const store = { read, batch: vi.fn() };
  return { store, source, ticket, choice, column, generation, list, listColumns, listDecisions };
}

it("closes a ticket in a custom completion column using fresh evidence and the independent thread revision", async () => {
  const { store, source, listColumns, list } = fixture();
  const close = await prepareBoardTransition(store, source, task, intent);
  expect(store.batch).not.toHaveBeenCalled();
  expect(await Promise.all([close(), close()])).toEqual([["a"], ["a"]]);
  expect(listColumns.mock.calls).toEqual([["p"], ["p"]]);
  expect(list).toHaveBeenCalledTimes(2);
  expect(store.batch).toHaveBeenCalledOnce();
  expect(store.batch.mock.calls[0][0]).toMatchObject({
    expectedRevision: 6, mutationId: intent.mutationId, subject: task.subject,
    operations: [{ table: "comment_threads" }, { table: "comment_reply_capabilities" },
      { row: { reason: "ticket done", subject_ref: "T-7" } }],
  });
});

it.each(["retyped", "moved", "edited", "missing", "replaced"])("refuses a %s ticket before dispatch", async change => {
  const f = fixture();
  const close = await prepareBoardTransition(f.store, f.source, task, intent);
  if (change === "retyped") f.column.kind = "active";
  if (change === "moved") f.ticket.egregoreProjectId = "another";
  if (change === "edited") f.ticket.updatedAt++;
  if (change === "missing") f.list.mockResolvedValue({ items: [] });
  if (change === "replaced") f.generation.mockReturnValue(2);
  await expect(close()).rejects.toThrow();
  expect(f.store.batch).not.toHaveBeenCalled();
});

it("does not fall back to the built-in status when the current columns are missing", async () => {
  const f = fixture();
  f.ticket.status = "done";
  await expect(boardThreadOwner(f.source, task)).rejects.toThrow();
  f.column.id = "done";
  f.column.project_scope = "other";
  await expect(boardThreadOwner(f.source, task)).rejects.toThrow();
});

it("refuses old events before reading the thread store", async () => {
  const f = fixture();
  await expect(prepareBoardTransition(f.store, f.source, task, { ...intent, ownerRevision: 11 })).rejects.toThrow();
  await expect(prepareBoardTransition(f.store, f.source, task, { ...intent, state: "active" })).rejects.toThrow();
  expect(f.store.read).not.toHaveBeenCalled();
});

it.each(["revision", "project", "ref", "id", "visit", "missing"])("rechecks the decision by ID without paging after a changed %s", async change => {
  const f = fixture();
  const getDecision = vi.fn(async (_id: string) => f.choice);
  const source = { ...f.source, actionItems: { ...f.source.actionItems, getDecision } };
  const owner = await boardThreadOwner(source, decision);
  expect(owner.ownerRevision).toBe(5);
  if (change === "revision") f.choice.revision++;
  if (change === "project") f.choice.project_id = "another";
  if (change === "ref") f.choice.ref = "D-5";
  if (change === "id") f.choice.id = "other";
  if (change === "visit") getDecision.mockImplementation(async () => {
    f.generation.mockReturnValue(2);
    return f.choice;
  });
  if (change === "missing") getDecision.mockRejectedValue(new Error("missing"));
  await expect(owner.assertCurrent()).rejects.toThrow();
  expect(getDecision.mock.calls).toEqual([["decision"], ["decision"]]);
  expect(f.listDecisions).not.toHaveBeenCalled();
});

it("looks up a decision by its immutable ID on later pages and rejects a later decision revision", async () => {
  const f = fixture();
  f.listDecisions.mockImplementation(async ({ cursor }) => cursor === "next"
    ? { decisions: [f.choice], has_more: false, next_cursor: null }
    : { decisions: [], has_more: true, next_cursor: "next" });
  const owner = await boardThreadOwner(f.source, decision);
  expect(owner).toMatchObject({ closedReason: "decision decided", subjectClosed: null, ownerRevision: 5 });
  expect(f.listDecisions.mock.calls).toEqual([[{ project_id: "p", limit: 100 }],
    [{ project_id: "p", limit: 100, cursor: "next" }]]);
  f.choice.revision++;
  await expect(owner.assertCurrent()).rejects.toThrow();
});

it("rejects repeated cursors and a changed visit while reading the board", async () => {
  const f = fixture();
  f.listDecisions.mockResolvedValue({ decisions: [], has_more: true, next_cursor: "same" });
  await expect(boardThreadOwner(f.source, decision)).rejects.toThrow();
  expect(f.listDecisions).toHaveBeenCalledTimes(2);
  f.list.mockImplementation(async () => {
    f.generation.mockReturnValue(2);
    return { items: [f.ticket] };
  });
  await expect(boardThreadOwner(f.source, task)).rejects.toThrow();
  expect(f.listColumns).not.toHaveBeenCalled();
});

it("never reopens a discussion when the owner returns to active", async () => {
  const f = fixture();
  f.column.kind = "active";
  const apply = await prepareBoardTransition(f.store, f.source, task, { ...intent, state: "active" });
  expect(await apply()).toEqual([]);
  expect(f.store.read).not.toHaveBeenCalled();
  expect(f.store.batch).not.toHaveBeenCalled();
});

it("uses the Board close response and refuses a subsequent visit of the same runtime", async () => {
  const backend = createFakeActionItemsBackend();
  const runtime = createTestRuntime({ actionItems: domainActionItemsRuntime() });
  const source = { actionItems: runtime.actionItems, generation: () => lensRuntimeVisitFor(runtime) };
  const { store } = fixture();
  backend.install();
  installLensRuntime(runtime);
  try {
    backend.table.set("item", {
      id: "item", ref: "T-7", title: "Issue", egregoreProjectId: "p1", status: "ready", updatedAt: 1,
    } as PersistedActionItem);
    const result = await runtime.actionItems.closeBoardItem!({ itemId: "item", expectedProjectId: "p1", expectedUpdatedAt: 1 });
    if (!result.ok || !result.canonicalItem) throw new Error("Board close failed");
    const scope = { ...task, projectId: "p1" };
    const close = await prepareBoardTransition(store, source, scope, { ...intent, ownerRevision: result.canonicalItem.updatedAt });
    expect(await close()).toEqual(["a"]);
    const owner = await boardThreadOwner(source, scope);
    expect(owner.closedReason).toBe("ticket done");
    installLensRuntime(runtime);
    await expect(owner.assertCurrent()).rejects.toThrow();
  } finally {
    backend.reset();
    delete window.lensElectron;
  }
});

it("uses one trusted subject across a project move and closes the original discussions", async () => {
  const f = fixture();
  expect(boardThreadSubject("task", task.key)).toBe(task.subject);
  const original = await boardThreadOwner(f.source, task);
  f.ticket.egregoreProjectId = "q";
  f.column.project_scope = "q";
  f.listColumns.mockResolvedValue({ project_scope: "q", columns: [f.column] });
  const moved = { ...task, projectId: "q" };
  await expect(original.assertCurrent()).rejects.toThrow();
  const current = await boardThreadOwner(f.source, moved);
  expect(current.subject).toBe(original.subject);
  const close = await prepareBoardTransition(f.store, f.source, moved, intent);
  await close();
  expect(f.store.read.mock.calls[0][0].filter?.some(condition => condition.col === "project_id")).toBe(false);
  const { operations, subject } = f.store.batch.mock.calls[0][0];
  expect(subject).toBe(original.subject);
  expect(operations[0].filter).not.toContainEqual(expect.objectContaining({ col: "project_id" }));
  expect(operations[0].set).toEqual({ state: "closed", closed_at: 3 });
  expect(operations[1]).toMatchObject({ table: "comment_reply_capabilities",
    filter: expect.arrayContaining([{ col: "thread_id", op: "in", value: ["a"] }]), set: { state: "revoked" } });
});

it("rejects a foreign revision key even when the ticket and project evidence is valid", async () => {
  const f = fixture();
  for (const subject of ["t:p:7", decision.subject, boardThreadSubject("task", "other")]) {
    await expect(prepareBoardTransition(f.store, f.source, { ...task, subject }, intent)).rejects.toThrow();
  }
  expect(f.store.read).not.toHaveBeenCalled();
});
