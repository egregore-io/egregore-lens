import { describe, expect, it, vi } from "vitest";
import { lastSent, prepareRecipientRemove, recipientsList } from "./participants";
import type { LensRow, LensStoreTransport } from "./transport";

const current = { subject: "board-item", revision: 3,
  thread: { id: "t", subject_kind: "task", subject_key: "a", project_id: "p" } };
const identity = { project_id: "p", kind: "agent", source: "local", target_id: "bob" };
const member = { ...identity, id: "r", thread_id: "t", added_at: 1.5, removed_at: null };
const args = { thread_id: "t", recipient_id: "r" };
const intent = { nowMs: 3456, mutationId: "mut" };
const reply = { thread_id: "t", id: "e", author_type: "agent", author_id: "amy", author_label: "Amy", created_at: 3,
  source: "relay", relay_provider_id: "lens.thread-script", relay_message_id: "e" };
function fixture(tables: Record<string, LensRow[]> = {}) {
  const owner = { subject: "board-item", key: "a", kind: "task" as const, projectId: "p", subjectRef: "T-1",
    assertCurrent: vi.fn(async () => {}), tidyCredentials: vi.fn() };
  const snapshot = { seq: 5, revision: 3, bootEpoch: "boot", elapsedMs: 0 };
  const read = vi.fn<LensStoreTransport["read"]>(async ({ table, filter, offset = 0, limit = 2000 }) => {
    const rows = (tables[table] ?? []).filter(row => filter?.every(({ col, op, value }) => {
      if (op === "eq") return row[col] === value;
      if (op === "ne") return row[col] !== value && row[col] != null;
      if (op === "is_null") return row[col] === null;
      if (op === "in") return Array.isArray(value) && value.includes(row[col]);
      throw new Error("unexpected predicate " + op);
    }));
    return { ...snapshot, rows: rows.slice(offset, offset + limit), truncated: rows.length > offset + limit };
  });
  const store = { read, batch: vi.fn() };
  return { owner, store, snapshot };
}
describe("comment participants", () => {
  it("keeps tombstones only on request and suggests repliers by arrival and newest label", async () => {
    const { store, owner } = fixture({
      comment_thread_recipients: [{ ...member, id: "old", removed_at: 2 }, member, { ...member, project_id: "" }],
      comment_entries: [reply, { ...reply, id: "older", relay_message_id: "older", author_label: "Old" },
        { ...reply, id: "relay", created_at: 2, author_label: null }, { ...reply, author_id: "" },
        { ...reply, author_type: "user" }, { ...reply, thread_id: "another" }],
    });
    const result = await recipientsList(store, current, {}, owner);
    expect(result).toEqual({ thread_id: "t", recipients: [{ thread_id: "t", id: "r", recipient: identity,
      added_at: 1500, removed_at: null }], repliers: [
      { author_id: "amy", author_label: "Amy", last_reply_at: 3000, source: "local_script" },
      { author_id: "amy", author_label: "", last_reply_at: 2000, source: "relay" },
    ] });
    expect(store.read.mock.calls[0][0].orderBy).toEqual([{ col: "added_at" }, { col: "insertion_order" }]);
    expect(store.read.mock.calls[1][0].orderBy).toEqual([{ col: "created_at", dir: "desc" }, { col: "number", dir: "desc" }]);
    const history = await recipientsList(store, current, { include_removed: true }, owner);
    expect(history.recipients).toMatchObject([{ id: "old", removed_at: 2000 }, { id: "r", removed_at: null }]);
    expect(store.batch).not.toHaveBeenCalled();
  });
  it("caps the suggestion list at 32 from the newest 500 rows", async () => {
    const { store, owner } = fixture({ comment_entries: Array.from({ length: 501 }, (_, i) =>
      ({ ...reply, id: String(i), author_id: String(i) })) });
    const { repliers } = await recipientsList(store, current, {}, owner);
    expect(repliers).toHaveLength(32);
    expect(store.read.mock.calls[1][0].limit).toBe(500);
  });
  it("tombstones and revokes only issued capabilities for this registration in one batch", async () => {
    const cap = { state: "issued", thread_id: "t", entry_recipient_id: "one", request_id: "first" };
    const { store, owner } = fixture({ comment_thread_recipients: [member], comment_reply_capabilities: [
      cap, { ...cap, entry_recipient_id: "two", request_id: "second" },
      { ...cap, state: "consumed", entry_recipient_id: "three", request_id: "used" }],
      comment_entry_recipients: [{ id: "one", thread_recipient_id: "r" }, { id: "two", thread_recipient_id: "previous" },
        { id: "three", thread_recipient_id: "r" }] });
    const commit = await prepareRecipientRemove(store, current, args, intent, owner);
    store.batch.mockRejectedValueOnce(new Error("failed"));
    await expect(commit()).rejects.toThrow("failed");
    expect(owner.tidyCredentials).not.toHaveBeenCalled();
    expect(await commit()).toEqual({ id: "r", thread_id: "t", added_at: 1500, removed_at: 3456, recipient: identity });
    expect(store.batch.mock.calls[0]).toEqual(store.batch.mock.calls[1]);
    expect(store.batch.mock.calls[1][0]).toMatchObject({ subject: "board-item", expectedRevision: 3,
      operation: "comments.recipient_remove", operations: [
        { op: "update", table: "comment_thread_recipients", set: { removed_at: 3.456 },
          filter: expect.arrayContaining([{ col: "id", op: "eq", value: "r" }, { col: "removed_at", op: "is_null" }]) },
        { op: "update", table: "comment_reply_capabilities", expectChanges: { min: 1, max: 1 },
          filter: expect.arrayContaining([{ col: "entry_recipient_id", op: "in", value: ["one"] },
            { col: "state", op: "eq", value: "issued" }]),
          set: { state: "revoked", revoked_reason: "recipient_removed", state_at_ms: 3456 } },
      ] });
    expect(owner.tidyCredentials).toHaveBeenCalledWith(["first"]);
  });
  it("keeps the committed removal when optional credential cleanup fails", async () => {
    const { store, owner } = fixture({ comment_thread_recipients: [member],
      comment_reply_capabilities: [{ state: "issued", thread_id: "t", entry_recipient_id: "one", request_id: "first" }],
      comment_entry_recipients: [{ id: "one", thread_recipient_id: "r" }] });
    owner.tidyCredentials.mockRejectedValueOnce(new Error("unavailable"));
    const commit = await prepareRecipientRemove(store, current, args, intent, owner);
    await expect(commit()).resolves.toMatchObject({ removed_at: 3456 });
    expect(store.batch).toHaveBeenCalledTimes(1);
  });
  it("rejects changed authority before reading a removal", async () => {
    const { store, owner } = fixture({ comment_thread_recipients: [member] });
    owner.assertCurrent.mockRejectedValueOnce(new Error("access changed"));
    await expect(prepareRecipientRemove(store, current, args, intent, owner)).rejects.toThrow("access changed");
    expect(store.read).not.toHaveBeenCalled();
  });
  it("splits large revocations into bounded predicates, never separate batches", async () => {
    const ids = Array.from({ length: 257 }, (_, i) => String(i));
    const { store, owner } = fixture({ comment_thread_recipients: [member],
      comment_reply_capabilities: ids.map(id => ({ state: "issued", entry_recipient_id: id, thread_id: "t", request_id: id })),
      comment_entry_recipients: ids.map(id => ({ id, thread_recipient_id: "r" })) });
    await (await prepareRecipientRemove(store, current, args, intent, owner))();
    expect(store.batch).toHaveBeenCalledTimes(1);
    expect(store.batch.mock.calls[0][0].operations).toMatchObject([{}, { expectChanges: { min: 256 } }, { expectChanges: { min: 1 } }]);
  });
  it("never rewrites an existing tombstone or removes a recipient of another discussion", async () => {
    const { store, owner } = fixture({ comment_thread_recipients: [{ ...member, removed_at: 2 },
      { ...member, id: "other", thread_id: "other" }] });
    expect(await (await prepareRecipientRemove(store, current, args, intent, owner))()).toMatchObject({ removed_at: 2000 });
    await expect(prepareRecipientRemove(store, current, { ...args, recipient_id: "other" }, intent, owner)).rejects.toThrow("not found");
    expect(store.batch).not.toHaveBeenCalled();
  });
  it("refuses stale membership and changed ownership", async () => {
    const { store, owner, snapshot } = fixture({ comment_thread_recipients: [member] });
    const commit = await prepareRecipientRemove(store, current, args, intent, owner);
    owner.assertCurrent.mockRejectedValueOnce(new Error("access changed"));
    await expect(commit()).rejects.toThrow("access changed");
    snapshot.revision++;
    await expect(recipientsList(store, current, {}, owner)).rejects.toMatchObject({ kind: "conflict" });
    await expect(prepareRecipientRemove(store, current, args, intent, owner)).rejects.toMatchObject({ kind: "conflict" });
    owner.projectId = "q";
    await expect(recipientsList(store, current, {}, owner)).rejects.toThrow("project");
    expect(store.batch).not.toHaveBeenCalled();
  });
  it.each(["direct-agent:lens.nexus", "file-owner:lens.nexus"])(
    "returns an accepted %s snapshot without requiring project membership", async kind => {
      const recipient = { project_id: "", kind, source: "https://gateway.example", target_id: "bob" };
      const { store } = fixture({
        comment_entry_receipts: [{ state: "accepted_by_bus", recorded_at: 10, entry_recipient_id: "sent" }],
        comment_entry_recipients: [{ ...recipient, id: "sent", label: "Bob" }],
      });
      expect(await lastSent(store, "file")).toEqual({ recipient, label: "Bob", sent_at: 10000 });
    },
  );
  it("uses newest bus acceptance across threads, ignoring failed and orphaned evidence", async () => {
    const accepted = { state: "accepted_by_bus", recorded_at: 10, entry_recipient_id: "sent" };
    const { store } = fixture({ comment_entry_receipts: [
      { ...accepted, state: "failed", recorded_at: 12 }, { ...accepted, entry_recipient_id: "missing", recorded_at: 11 },
      accepted, { ...accepted, entry_recipient_id: "earlier" }],
      comment_entry_recipients: [{ ...identity, id: "earlier", label: "Before" }, { ...identity, id: "sent", label: "Bob" }] });
    expect(await lastSent(store, "board-item")).toEqual({ recipient: identity, label: "Bob", sent_at: 10000 });
    expect(store.read.mock.calls[0][0].orderBy).toEqual([{ col: "recorded_at", dir: "desc" }, { col: "insertion_order", dir: "desc" }]);
    expect(await lastSent(fixture().store, "board-item")).toBeNull();
  });
});
