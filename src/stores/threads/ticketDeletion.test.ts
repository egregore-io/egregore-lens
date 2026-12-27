// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "./__tests__/parity.setup";
import { link } from "./__tests__/lensClient";
import { createRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";
import type { CommentDelivery } from "@/ports/comments/CommentDeliveryPort";
import { sendComment } from "@/ui/features/comments/sendComment";
import { createFakeActionItemsBackend, domainActionItemsRuntime, domainCommentsRuntime } from "@/runtime/agui/__tests__/fakeActionItemsBackend";
import { commentsOverNexus } from "@/runtime/agui/__tests__/fakeCommentsStore";
import { EMPTY_DRAFT } from "@/ui/extensions/action-board/actionBoardModel";
import type { PersistedActionItem } from "@/runtime/types/projects";

const backend = createFakeActionItemsBackend();
const board = domainActionItemsRuntime();
const comments = domainCommentsRuntime();
const id = "a1";
const ticket = { ...EMPTY_DRAFT, id, ref: "T-7", title: "Original", egregoreProjectId: "p1",
  createdAt: 1, updatedAt: 1, metadata: {} } as PersistedActionItem;
const subject = { kind: "task", taskId: id, v: 1 } as const;
const undo = (deletion: string) => backend.invoke("board.item_undo_delete", { id, deletion });
async function remove() {
  const result = await backend.invoke("board.item_delete", { id, deleteThreads: true }) as { deletion: string };
  expect(result.deletion).toBeTruthy();
  return result.deletion;
}

beforeEach(() => {
  backend.reset();
  backend.install();
  backend.table.set(id, ticket);
});
afterEach(() => { delete window.lensElectron; });

it("retains the original discussion through delete, undo and delete and rejects stale undo", async () => {
  const thread = await comments.openThread(subject);
  const entry = await comments.append(thread.id, { kind: "note", body: "Original note" });
  await expect(board.delete(id)).rejects.toThrow("has 1 comment thread");
  expect(backend.comments.taskThreadCount(id)).toBe(1);
  const first = await remove();
  expect(backend.comments.taskThreadCount(id)).toBe(0);
  expect(commentsOverNexus.use!.taskThreadCount(id)).toBe(1);
  await expect(board.create({ ...ticket, title: "Replacement" })).rejects.toThrow(/reserved/);
  await expect(comments.listThreads({ subject })).rejects.toThrow(/Ticket not found/);
  await expect(comments.listEntries(thread.id)).rejects.toThrow(/Ticket not found/);
  await expect(comments.append(thread.id, { kind: "note", body: "Stale" })).rejects.toThrow(/Ticket not found/);
  expect(() => backend.comments.storeEntry(thread.id, { body: "Late reply" })).toThrow(/Ticket not found/);

  await expect(undo(first)).resolves.toMatchObject({ ok: true });
  expect(backend.table.get(id)).toEqual(ticket);
  const page = await comments.listThreads({ subject });
  expect(page.threads).toMatchObject([{ thread: { id: thread.id }, entries: [{ id: entry.id, body: "Original note" }] }]);
  const second = await remove();
  expect(second).not.toBe(first);
  await expect(undo(first)).resolves.toMatchObject({ ok: false, code: "DELETED_AGAIN" });
  expect(backend.table.has(id)).toBe(false);
  await expect(comments.listThreads({ subject })).rejects.toThrow(/Ticket not found/);
  expect(commentsOverNexus.use!.taskThreadCount(id)).toBe(1);
});

it("reserves the ID even if the deleted ticket had no discussion", async () => {
  await board.delete(id);
  await expect(board.create(ticket)).rejects.toThrow(/reserved/);
});

it("retries a matching undo without overwriting newer work", async () => {
  await expect(undo("unknown")).resolves.toMatchObject({ ok: false, code: "NOT_FOUND" });
  const deletion = await remove();
  const result = await undo(deletion);
  expect(result).toEqual({ ok: true, restored: true, id, deletion, skippedLinks: [] });
  const changed = { ...ticket, title: "Edited after undo" };
  backend.table.set(id, changed);
  await expect(undo(deletion)).resolves.toEqual(result);
  await expect(undo("wrong")).resolves.toMatchObject({ ok: false, code: "CHANGED" });
  expect(backend.table.get(id)).toEqual(changed);
});

it("never calls the provider for a deleted ticket even with a cached entry ID", async () => {
  const port = createRuntimeCommentsPort(comments);
  const thread = await port.openThread(subject);
  const entry = await port.appendComment(thread.id, "Before deletion");
  await remove();
  const send = vi.fn();
  const target = { recipient: { projectId: "p1", kind: link.kind, source: link.source, targetId: link.target_id }, label: "Checker" };
  const results = await sendComment({
    port, entryId: entry.id, delivery: { send } as unknown as CommentDelivery,
    addressing: { recipients: [{ target, role: "owner" }], unreachable: [] } as unknown as Parameters<typeof sendComment>[0]["addressing"],
  });
  expect(results).toMatchObject([{ ok: false, error: expect.stringMatching(/Ticket not found/) }]);
  expect(send).not.toHaveBeenCalled();
});
