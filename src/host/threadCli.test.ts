import { expect, it, vi } from "vitest";
import { discussionLookup } from "../threads/lookup";
import { LensStoreError, type LensRow, type LensStoreTransport } from "../threads/storage/transport";
import { threadCli } from "./threadCli";

const ref = "T-9/TH-1:00a";
const reply = { method: "comments.agent_reply", args: { ref, body: "  Yes.\n" }, agentId: "a" };
function setup() {
  const owner = { subject: "item", kind: "task" as const, key: "k", projectId: "p", subjectRef: "T-9",
    closedReason: null as string | null, assertCurrent: vi.fn(async () => {}) };
  const link = { project_id: "p", target_id: "a", source: "gw", kind: "nexus-agent",
    id: "link", provider_id: "lens.nexus", integration_id: "nexus" };
  const data: Record<string, LensRow[]> = {
    comment_threads: [{ id: "t", ref_number: 1, subject_kind: "task", subject_key: "k", subject_version: 1,
      subject_json: JSON.stringify({ kind: "task", taskId: "k", v: 1 }), project_id: "p",
      state: "open", title: null, closed_at: null, created_at: 1 }],
    comment_entries: ["TH-1:00a", "TH-1:00b"].map((address, i) => ({
      id: "e" + i, thread_id: "t", address, number: i + 10, kind: "note", author_type: "user", author_id: "u",
      author_label: "User", source: "local_user", body: "question", created_at: 1, metadata_json: null,
      relay_message_id: null, relay_provider_id: null, reply_to_entry_id: null, reply_capability_id: null })),
    comment_entry_attachments: [],
    comment_entry_recipients: [{ ...link, id: "s", entry_id: "e0", agent_id: null, label: "Alice", admitted_at: 2,
      origin: "thread", thread_recipient_id: "", link_id: "link", mention_ordinal: null, session_id: null }],
    comment_entry_receipts: [{ id: "r", number: 1, entry_recipient_id: "s", provider_id: "lens.nexus",
      state: "accepted_by_bus", message_id: "out", detail: "", recorded_at: 2 }],
    comment_superseded_snapshots: [],
  };
  const read = vi.fn<LensStoreTransport["read"]>(async ({ table, filter, limit }) => {
    const rows = data[table].filter(row => filter?.every(f => f.op === "in" ? (f.value as string[]).includes(String(row[f.col]))
      : f.op === "like" ? String(row[f.col]).startsWith(String(f.value).slice(0,-1))
      : f.op === "lt" ? Number(row[f.col]) < Number(f.value) : row[f.col] === f.value)).reverse();
    return { revision: 3, bootEpoch: "b", seq: 1, elapsedMs: 1, truncated: rows.length > limit!, rows: rows.slice(0, limit) };
  });
  const batch = vi.fn();
  const store = { read, batch, changes: vi.fn(), receipt: vi.fn() };
  const find = discussionLookup(store, { generation: () => 1, resolve: async () => owner });
  const cli = threadCli({ source: "gw", store, links: async () => [link], name: async id => id.toUpperCase(),
    lookup: async q => ({ ...await find(q), owner }) });
  return { ...cli, batch, owner, data };
}

it("returns the exact focus and reads the selected history, without writes", async () => {
  const { answer, batch } = setup();
  await expect(answer({ method: "comments.thread_resolve", args: { ref }, agentId: null })).resolves.toMatchObject({
    ok: true, result: { thread: { id: "t" }, entry: { id: "e0", address: "TH-1:00a" } },
  });
  await expect(answer({ method: "comments.entries_list", args: { thread_id: "t", before: 11 }, agentId: null }))
    .resolves.toMatchObject({ ok: true, result: { thread_id: "t", entries: [{ address: "TH-1:00a" }] } });
  expect(batch).not.toHaveBeenCalled();
});

it.each([[ref, "TH-1:00a:001"], ["TH-1", "TH-1:00c"]])("records local provenance for %s", async (reference, address) => {
  const { answer, batch } = setup();
  const result = await answer({ ...reply, args: { ...reply.args, ref: reference } });
  expect(result).toMatchObject({ ok: true, result: { address, number: 12, source: "local_script", relay: null } });
  const request = batch.mock.calls[0][0];
  expect(request.operations).toHaveLength(1);
  const { row } = request.operations[0];
  expect(row).toMatchObject({ address, body: reply.args.body, author_id: "a", author_label: "Alice",
    relay_provider_id: "lens.thread-script", relay_message_id: row.id });
});

it("refuses unknown, wrongly attributed and closed destinations", async () => {
  const { answer, batch, owner } = setup();
  for (const bad of ["TH-1:00d", "TH-1:3", "T-3/TH-1:00a", "direct-agent:nexus", "a.md:123"]) {
    expect((await answer({ ...reply, args: { ...reply.args, ref: bad } })).ok).toBe(false);
  }
  expect((await answer({ ...reply, agentId: null })).ok).toBe(false);
  expect((await answer({ ...reply, args: { ...reply.args, who: "a" } })).ok).toBe(false);
  owner.closedReason = "ticket done";
  expect(await answer(reply)).toMatchObject({
    ok: false,
    kind: "forbidden",
    message: expect.stringContaining("This discussion is read-only"),
  });
  expect(batch).not.toHaveBeenCalled();
});

it("explains when a discussion is closed instead of reporting a missing right", async () => {
  const { answer, batch, data } = setup();
  const closedAtSec = Date.UTC(2025, 0, 15, 10, 15, 0) / 1000;
  data.comment_threads[0] = {
    ...data.comment_threads[0],
    state: "closed",
    closed_at: closedAtSec,
  };
  data.comment_thread_closures = [];
  const res = await answer(reply);
  expect(res).toEqual({
    ok: false,
    kind: "forbidden",
    message:
      "This discussion was closed by the operator at 2025-01-15T10:15:00.000Z. The reply was not sent. Ask the operator to reopen it in Lens.",
  });
  expect(batch).not.toHaveBeenCalled();
});

it.each([["TH-1:00b", "a"], [ref, "other"], ["TH-1", "other"]])("takes an answer on %s from %s, who was never sent it", async (named, agentId) => {
  const { answer, batch } = setup();
  expect(await answer({ ...reply, agentId, args: { ...reply.args, ref: named } })).toMatchObject({
    ok: true, result: { author: { type: "agent", id: agentId, label: agentId.toUpperCase() } } });
  expect(batch).toHaveBeenCalledTimes(1);
});

it("retries stale revisions only and never repeats an ambiguous write", async () => {
  const { answer, batch } = setup();
  batch.mockRejectedValueOnce(new LensStoreError("stale_revision", "changed")).mockRejectedValueOnce(Error("lost"));
  expect((await answer(reply)).ok).toBe(false);
  expect(batch).toHaveBeenCalledTimes(2);
});

it("opens with an authenticated Board comment atomically and recovers the receipt without resending", async () => {
  const { guardedStore } = await import("../stores/threads/__tests__/guardedStore");
  const db = guardedStore();
  const { owner } = setup();
  const cli = threadCli({ store: db.client("operator"), source: "gw", ticket: async () => owner, name: async id => id,
    links: async () => [], lookup: async () => { throw new Error("unexpected"); } });
  const frame = { method: "comments.ticket_comment", agentId: "a",
    args: { itemId: "k", projectId: "p", body: "First", title: "Plan", label: "Ada" } };
  for (const bad of [{ ...frame, agentId: null }, { ...frame, args: { ...frame.args, projectId: "q" } },
    { ...frame, args: { ...frame.args, agentId: "b" } }]) expect(await cli.answer(bad)).toMatchObject({ ok: false });
  owner.closedReason = "ticket done";
  expect(await cli.answer(frame)).toMatchObject({ ok: false });
  owner.closedReason = null;
  expect(db.calls).toHaveLength(0);
  db.next("batch", { after() { throw new LensStoreError("unavailable", "lost"); } });
  expect(await cli.answer(frame)).toMatchObject({ ok: true, result: { ref: "T-9/TH-1" } });
  expect(db.calls.map(c => c.method)).toEqual(["read", "batch", "receipt"]);
  expect(db.rows("comment_threads")).toMatchObject([{ title: "Plan", subject_key: "k" }]);
  expect(db.rows("comment_entries")).toMatchObject([{ address: "TH-1:001", author_id: "a",
    author_label: "Ada", body: "First", relay_provider_id: "lens.plugin-mcp" }]);
});

it("lists the discussions of a ticket with their comments, and says when they cannot be read", async () => {
  const { guardedStore } = await import("../stores/threads/__tests__/guardedStore");
  const db = guardedStore();
  const { owner } = setup();
  const ticket = vi.fn(async () => owner);
  const cli = threadCli({ store: db.client("operator"), source: "gw", ticket, name: async id => id,
    links: async () => [], lookup: async () => { throw new Error("unexpected"); } });
  const write = { method: "comments.ticket_comment", agentId: "a",
    args: { itemId: "k", projectId: "p", body: "First", title: "Plan", label: "Ada" } };
  await cli.answer(write);
  await cli.answer({ ...write, args: { ...write.args, body: "Second", title: "Next" } });
  const list = { method: "comments.threads_list", agentId: null, args: { subject: { kind: "task", v: 1, taskId: "k" }, thread_limit: 1 } };
  const first = await cli.answer(list);
  expect(first).toMatchObject({ ok: true, result: { threads_before: 2, threads: [
    { thread: { ref: "TH-2", state: "open", title: "Next" }, entries: [{ body: "Second", author: { label: "Ada" } }] }] } });
  expect(await cli.answer({ ...list, args: { ...list.args, threads_before: 2 } }))
    .toMatchObject({ ok: true, result: { threads_before: null, threads: [{ thread: { ref: "TH-1" } }] } });

  // Reading a closed ticket is reading, and a comment that arrives meanwhile is no failure.
  owner.closedReason = "ticket done";
  db.next("read", { before() { throw new LensStoreError("conflict", "changed"); } });
  expect(await cli.answer(list)).toEqual(first);
  for (const args of [{ subject: { kind: "file", fileId: "k" } }, { ...list.args, who: "a" }, { ...list.args, thread_limit: 51 }, {}]) {
    expect(await cli.answer({ ...list, args })).toMatchObject({ ok: false, message: "The comments could not be read. Try again." });
  }
});

it("lists one file thread by thread_id with its resolved path, revision, and entries", async () => {
  const fileId = "file_" + "b".repeat(32);
  const subject = {
    kind: "file", v: 1, fileId, startLine: 4, endLine: 4, block: "code", anchor: "return true;",
    revision: { commit: "abcdef123456", branch: "feat/demo" },
  };
  const data: Record<string, LensRow[]> = {
    comment_entries: [{
      id: "en-1", thread_id: "th-file-1", number: 1, address: "TH-5:001", kind: "note",
      author_type: "user", author_id: "operator", author_label: "You", source: "local_user",
      relay_provider_id: null, relay_message_id: null, body: "Check edge case.", created_at: 101,
      metadata_json: null, reply_to_entry_id: null, reply_capability_id: null,
    }],
    comment_entry_attachments: [],
    comment_entry_recipients: [],
    comment_entry_receipts: [],
    comment_superseded_snapshots: [],
  };
  const store: LensStoreTransport = {
    read: vi.fn<LensStoreTransport["read"]>(async ({ table, filter, limit }) => {
      const rows = (data[table] ?? []).filter(row => filter?.every(f => f.op === "in" ? (f.value as string[]).includes(String(row[f.col]))
        : row[f.col] === f.value) ?? true).reverse();
      return { revision: 3, bootEpoch: "b", seq: 1, elapsedMs: 1, truncated: rows.length > limit!, rows: rows.slice(0, limit) };
    }),
    batch: vi.fn(), changes: vi.fn(), receipt: vi.fn(),
  };
  const thread = {
    id: "th-file-1", ref: "TH-5", subject_kind: "file", subject_key: fileId,
    subject, subject_ref: null, project_id: "p", title: null, state: "open",
    created_at: 100_000, closed_at: null, entry_count: 1, file_anchor: null,
  } as never;
  const owner = {
    subject: "s", kind: "file" as const, key: fileId, projectId: "p", subjectRef: null,
    path: "/repo/app.ts", assertCurrent: async () => {},
  } as never;
  const cli = threadCli({
    store, source: "gw", name: async id => id, links: async () => [],
    lookup: async query => {
      if (("threadId" in query && query.threadId === "th-file-1") || ("ref" in query && query.ref === "TH-5")) {
        return { thread, owner, source: "gw" } as never;
      }
      throw new Error("not found");
    },
  });
  const res = await cli.answer({
    method: "comments.threads_list", agentId: null,
    args: { thread_id: "th-file-1", entry_limit: 20, thread_limit: 1 },
  });
  expect(res).toMatchObject({
    ok: true,
    result: {
      threads_before: null,
      threads: [{
        thread: { id: "th-file-1", subject: { path: "/repo/app.ts", revision: { commit: "abcdef123456", branch: "feat/demo" } } },
        entries: [{ id: "en-1", source: "local_user", author: { type: "user" }, body: "Check edge case." }],
      }],
    },
  });
});
