import { describe, expect, it, vi } from "vitest";
import type { CommentThread } from "../../runtime/types/comments";
import { describeMark, howToAnswer } from "../commentMessage";
import { prepareAddress } from "./address";
import type { LensRow, LensStoreTransport } from "./transport";

const identity = { project_id: "p", kind: "agent", source: "gateway", target_id: "a" };
const project = { recipient: identity, label: " Alice ", agent_id: "agent-1" };
const direct = { recipient: { ...identity, project_id: "", kind: "direct-agent:nexus", target_id: "b" },
  label: "Bob", agent_id: "agent-2" };
const intent = { mutationId: "send-1", nowMs: 12345 };
const entry = { id: "e3", address: "TH-1:001:002", thread_id: "t", number: 3, kind: "ask", source: "local_user", body: "Question?", author_id: "h_1" };
const snapshot = { id: "snap", entry_id: "e3", ...identity, label: "Original", agent_id: "old" };
const accepted = { entry_recipient_id: "snap", number: 1, state: "accepted_by_bus", provider_id: "bus", message_id: "m" };

function fixture(kind: "task" | "file" | "file_mark" = "task") {
  const owner = { ...(kind === "task" ? { describe: async () => ({ on: 'T-1 "Ship", To do', more: "lens projects ticket show T-1" }) } : kind === "file_mark" ? { describe: describeMark } : {}), subject: kind + ":a", key: kind !== "task" ? "file_" + "a".repeat(32) : "a", kind,
    projectId: "p", subjectRef: kind !== "task" ? null : "T-1",
    assertCurrent: vi.fn(async () => {}) };
  const thread: CommentThread = { id: "t", ref: "TH-1", subject_kind: kind, subject_key: owner.key, subject: {},
    project_id: "p", subject_ref: owner.subjectRef, state: "open", closed_at: null, created_at: 0, title: null, entry_count: 5 };
  const current = { subject: owner.subject, revision: 3, thread };
  const rows: Record<string, LensRow[]> = {
    comment_entries: [entry], comment_entry_attachments: [], comment_entry_recipients: [], comment_entry_receipts: [],
    comment_superseded_snapshots: [], comment_dispatch_claims: [], comment_delivery_batches: [], comment_delivery_batch_members: [],
  };
  const page = { truncated: false, revision: 3, seq: 8, elapsedMs: 0, bootEpoch: "b" };
  const read = vi.fn<LensStoreTransport["read"]>(async ({ table, subject, filter, limit, offset = 0 }) => {
    expect(subject).toBe(owner.subject);
    const values = rows[table].filter(row => filter?.every(({ col, op, value }) => {
      if (op === "eq") return row[col] === value;
      if (op === "lt") return Number(row[col]) < Number(value);
      if (op === "in" && Array.isArray(value)) return value.includes(row[col]);
      throw Error("Unexpected filter " + op);
    }));
    return { ...page, truncated: limit !== undefined && offset + limit < values.length, rows: values.slice(offset, offset + (limit ?? values.length)) };
  });
  const store = { read, batch: vi.fn() };
  const links = [{ id: "link", ...identity }];
  const source = { author: async () => ({ id: "h_1", name: "Ada" as string | null }), generation: vi.fn(() => 1), projects: {
    list: async () => ({ projects: [{ id: "p" }] }),
    get: vi.fn(async (id: string) => ({ project: { id }, resources: [], runtime_links: links })),
  } };
  const request = { ...intent };
  const prepare = (recipients: Parameters<typeof prepareAddress>[2]["recipients"] = [project]) =>
    prepareAddress(store, current, { entry_id: "e3", recipients }, request, owner, source);
  return { store, prepare, owner, source, thread, rows, page, links, current, request };
}

describe("comments.entry_address", () => {
  it("records distinct identities in send order and reuses the exact guarded batch after a lost ack", async () => {
    const { store, prepare } = fixture();
    const commit = await prepare([direct, project, { ...project, label: "Later" }]);
    expect(store.batch).not.toHaveBeenCalled();
    store.batch.mockRejectedValueOnce(Error("lost"));
    await expect(commit()).rejects.toThrow("lost");
    const result = await commit();
    expect(store.batch.mock.calls[0]).toEqual(store.batch.mock.calls[1]);
    expect(result.recipients[0].message).toBe('Ada, on T-1 "Ship", To do (TH-1):\n"Question?"\n' + howToAnswer("TH-1:001:002") + '. More: lens projects ticket show T-1, lens thread history TH-1');
    expect(result).toMatchObject({ entry_id: "e3", entry_ref: "TH-1#3", recipients: [
      { recipient: direct.recipient, label: "Bob", delivery_state: null },
      { recipient: identity, label: "Alice", delivery_state: null },
    ] });
    const common = { entry_id: "e3", thread_recipient_id: "", origin: "thread", mention_ordinal: null,
      admission_version: 2, admitted_at: 12.345, session_id: null };
    expect(store.batch.mock.calls[0][0]).toMatchObject({ expectedRevision: 3, subject: "task:a", operation: "comments.entry_address",
      mutationId: intent.mutationId, operations: [
        { op: "insert", table: "comment_entry_recipients", row: { ...common, ...direct.recipient,
          id: result.recipients[0].snapshot_id, label: "Bob", link_id: null, agent_id: "agent-2" } },
        { op: "insert", table: "comment_entry_recipients", row: { ...common, ...identity,
          id: result.recipients[1].snapshot_id, label: "Alice", link_id: "link", agent_id: "agent-1" } },
        { table: "comment_delivery_batches", op: "insert" },
        { table: "comment_delivery_batch_members", op: "insert" },
        { table: "comment_dispatch_claims", op: "insert" },
      ] });
  });

  it("shows a snapshot that was hidden again, and writes nothing when there is nothing to write", async () => {
    const { rows, prepare, store, current } = fixture();
    rows.comment_entry_recipients.push({ ...snapshot, agent_id: "agent-1" });
    rows.comment_superseded_snapshots.push({ entry_recipient_id: "snap", entry_id: "e3" });
    rows.comment_entry_receipts.push(accepted);
    rows.comment_delivery_batches.push({ id: "b", idempotency_key: "lens-comment:" + crypto.randomUUID(), path: "", project_id: "p", recipient_kind: "agent",
      recipient_source: "gateway", recipient_target_id: "a", message_body: "x", state: "accepted_by_bus", created_at: 1, updated_at: 1 });
    rows.comment_delivery_batch_members.push({ batch_id: "b", ordinal: 0, entry_recipient_id: "snap", thread_id: "t", entry_id: "e3" });
    await (await prepare())();
    expect(store.batch.mock.calls[0][0].operations).toEqual([expect.objectContaining({ op: "delete", table: "comment_superseded_snapshots" })]);
    rows.comment_superseded_snapshots.length = 0;
    store.batch.mockClear();
    expect((await (await prepare())()).recipients).toMatchObject([{ snapshot_id: "snap", delivery_state: "accepted_by_bus" }]);
    expect(store.batch).not.toHaveBeenCalled();
    expect(current.revision).toBe(3);
  });

  it("keeps the snapshot of a recipient with its label and latest receipt", async () => {
    const { rows, prepare, source } = fixture();
    rows.comment_entry_recipients.push(snapshot);
    rows.comment_entry_receipts.push({ ...accepted, state: "failed", number: 2 }, accepted);
    const result = await (await prepare())();
    expect(result.recipients).toMatchObject([{ snapshot_id: "snap", label: "Original", delivery_state: "failed" }]);
    expect(source.projects.get).not.toHaveBeenCalled();
  });

  it("fails closed when a snapshot page was cut short or comes from another boot", async () => {
    for (const patch of [{ truncated: true }, { bootEpoch: "other" }, { revision: 4 }]) {
      const { store, prepare, page } = fixture();
      store.read.mockResolvedValueOnce({ ...page, rows: [entry] }).mockResolvedValueOnce({ ...page, ...patch, rows: [] });
      await expect(prepare()).rejects.toThrow();
      expect(store.batch).not.toHaveBeenCalled();
    }
  });

  it("keeps legacy labels and ambiguous runtime links optional", async () => {
    const { rows, links, prepare, store } = fixture();
    rows.comment_entry_recipients.push({ ...snapshot, ...direct.recipient, label: null, agent_id: null });
    links.push({ ...identity, id: "duplicate" });
    const result = await (await prepare([direct, project]))();
    expect(result.recipients[0].label).toBe("Bob");
    expect(store.batch.mock.calls[0][0].operations).toContainEqual(expect.objectContaining({ row: expect.objectContaining({ link_id: null }) }));
  });

  it("refuses closed threads, missing or nonlocal entries and mismatched owners", async () => {
    for (const patch of [{ address: undefined }, { address: "TH-2:001" }, { kind: "system" }, { kind: "reply" }, { source: "relay" }, { thread_id: "other" }]) {
      const { rows, prepare } = fixture();
      rows.comment_entries = [{ ...entry, ...patch }];
      await expect(prepare()).rejects.toThrow();
    }
    const { prepare, thread, owner } = fixture();
    thread.state = "closed";
    await expect(prepare()).rejects.toThrow(/closed/);
    thread.state = "open";
    owner.key = "changed";
    await expect(prepare()).rejects.toThrow(/changed/);
  });

  it("rejects invalid and oversized requests before reading", async () => {
    const { store, prepare } = fixture();
    for (const input of [[], Array(33).fill(project), [{ ...project, label: "a\nb" }], [{ ...direct, agent_id: "" }],
      [{ ...project, recipient: { ...identity, extra: 1 } }]]) await expect(prepare(input)).rejects.toThrow();
    expect(store.read).not.toHaveBeenCalled();
  });

  it("refuses stale reads and rechecks ownership and generation before dispatch", async () => {
    const { store, prepare, source, page, owner } = fixture();
    page.revision++;
    await expect(prepare()).rejects.toThrow(/changed/);
    page.revision--;
    const commit = await prepare();
    owner.assertCurrent.mockRejectedValueOnce(Error("moved"));
    await expect(commit()).rejects.toThrow("moved");
    source.generation.mockReturnValueOnce(2);
    await expect(commit()).rejects.toThrow(/changed/);
    expect(store.batch).not.toHaveBeenCalled();
  });
});

describe("durable comment dispatch", () => {
  async function pending() {
    const f = fixture();
    const addressed = await (await f.prepare())();
    for (const operation of f.store.batch.mock.calls[0][0].operations) {
      if (operation.op === "insert") f.rows[operation.table].push(...(operation.rows ?? [operation.row]));
    }
    f.current.revision = ++f.page.revision;
    f.request.mutationId = "send-2";
    f.store.batch.mockClear();
    return { ...f, original: addressed.recipients[0] };
  }

  it("commits every message, membership and unique key in one bounded transaction for 32 recipients", async () => {
    const { prepare, store } = fixture();
    const audience = Array.from({ length: 32 }, (_, i) =>
      ({ ...project, recipient: { ...identity, target_id: "agent-" + i }, agent_id: "agent-" + i }));
    const commit = await prepare(audience);
    let acknowledge!: () => void;
    store.batch.mockReturnValueOnce(new Promise<void>(resolve => { acknowledge = resolve; }));
    let sent = false;
    const result = commit().then(value => { sent = true; return value; });
    await Promise.resolve();
    expect(sent).toBe(false);
    expect(store.batch).toHaveBeenCalledTimes(1);
    acknowledge();
    const { recipients } = await result;
    const { operations } = store.batch.mock.calls[0][0];
    expect(operations.length).toBeLessThanOrEqual(64);
    const [batches, members, claims] = operations.slice(-3);
    expect(new Set(recipients.map(r => r.dispatch_key)).size).toBe(32);
    for (const op of [batches, members, claims]) {
      expect(op.rows).toHaveLength(32);
      expect(op.expectChanges).toEqual({ min: 32, max: 32 });
    }
    recipients.forEach((r, i) => {
      expect(r.dispatch_key).toMatch(/^lens-comment:[0-9a-f-]{36}$/);
      const batch_id = batches.rows[i].id;
      expect(batches.rows[i]).toMatchObject({ state: "pending", path: "", idempotency_key: r.dispatch_key,
        message_body: r.message, project_id: "p", recipient_source: "gateway", recipient_kind: "agent",
        recipient_target_id: "agent-" + i, recipient_label: "Alice", created_at: 12.345, updated_at: 12.345 });
      expect(members.rows[i]).toEqual({ batch_id, ordinal: 0, entry_recipient_id: r.snapshot_id, thread_id: "t", entry_id: "e3" });
      expect(claims.rows[i]).toMatchObject({ batch_id, entry_recipient_id: r.snapshot_id, dispatch_key: r.dispatch_key });
    });
  });

  it.each(["pending", "unknown"])("recovers the exact stored message when delivery is %s", async state => {
    const { rows, source, original, store, prepare } = await pending();
    rows.comment_delivery_batches[0].state = state;
    source.author = async () => ({ id: "h_1", name: "Renamed" });
    const again = await (await prepare([{ ...project, label: "New name" }]))();
    expect(again.recipients[0]).toEqual(original);
    expect(store.batch).not.toHaveBeenCalled();
  });

  it("keeps pending claims while adding another recipient with a fresh message", async () => {
    const { prepare, source, original, store } = await pending();
    source.author = async () => ({ id: "h_1", name: "Renamed" });
    const { recipients } = await (await prepare([direct, project]))();
    expect(recipients[1]).toEqual(original);
    expect(recipients[0].message).toMatch(/^Renamed, on /);
    expect(recipients[0].dispatch_key).not.toBe(original.dispatch_key);
    expect(store.batch.mock.calls[0][0].operations.slice(-3)).toMatchObject([
      { table: "comment_delivery_batches", rows: [{ idempotency_key: recipients[0].dispatch_key }] },
      { table: "comment_delivery_batch_members", rows: [{ entry_recipient_id: recipients[0].snapshot_id }] },
      { table: "comment_dispatch_claims", rows: [{ dispatch_key: recipients[0].dispatch_key }] },
    ]);
  });

  it("keeps the number for good: a refused send goes out again under it, and one that was taken not at all", async () => {
    const { rows, original, prepare, store, request } = await pending();
    rows.comment_delivery_batches[0].state = "failed";
    rows.comment_dispatch_claims = [];
    rows.comment_entry_receipts.push({ ...accepted, entry_recipient_id: original.snapshot_id, state: "failed" });
    request.nowMs = 99_000;
    const next = (await (await prepare())()).recipients[0];
    expect(next).toMatchObject({ snapshot_id: original.snapshot_id, dispatch_key: original.dispatch_key, message: original.message,
      delivery_state: "failed", tried: 99_000, first_tried: 12_345 });
    expect(store.batch.mock.calls[0][0].operations).toMatchObject([
      { op: "update", table: "comment_delivery_batches", set: { state: "pending" } }, { op: "insert", table: "comment_dispatch_claims" }]);
    store.batch.mockClear();
    rows.comment_delivery_batches[0].state = "accepted_by_bus";
    expect((await (await prepare())()).recipients[0]).toMatchObject({ dispatch_key: original.dispatch_key, delivery_state: "accepted_by_bus" });
    expect(store.batch).not.toHaveBeenCalled();
  });

  it("allows retrying under the same key after a post-acceptance failure receipt", async () => {
    const { rows, original, prepare, store, request } = await pending();
    rows.comment_delivery_batches[0].state = "accepted_by_bus";
    rows.comment_dispatch_claims = [];
    rows.comment_entry_receipts.push(
      { ...accepted, id: "r1", entry_recipient_id: original.snapshot_id, number: 1, state: "accepted_by_bus" },
      { ...accepted, id: "r2", entry_recipient_id: original.snapshot_id, number: 2, state: "unknown" },
    );
    request.nowMs = 123_000;
    const next = (await (await prepare())()).recipients[0];
    expect(next).toMatchObject({
      snapshot_id: original.snapshot_id,
      dispatch_key: original.dispatch_key,
      delivery_state: "unknown",
      tried: 123_000,
    });
    expect(store.batch.mock.calls[0][0].operations).toMatchObject([
      { op: "update", table: "comment_delivery_batches", set: { state: "pending" } },
      { op: "insert", table: "comment_dispatch_claims" },
    ]);
  });

  it("treats delivered as already sent and never retries", async () => {
    const { rows, original, prepare, store } = await pending();
    rows.comment_delivery_batches[0].state = "accepted_by_bus";
    rows.comment_dispatch_claims = [];
    rows.comment_entry_receipts.push(
      { ...accepted, id: "r1", entry_recipient_id: original.snapshot_id, number: 1, state: "accepted_by_bus" },
      { ...accepted, id: "r2", entry_recipient_id: original.snapshot_id, number: 2, state: "delivered" },
    );
    const next = (await (await prepare())()).recipients[0];
    expect(next).toMatchObject({
      snapshot_id: original.snapshot_id,
      dispatch_key: original.dispatch_key,
      delivery_state: "delivered",
    });
    expect(store.batch).not.toHaveBeenCalled();
  });

  it("refuses ambiguous agents, changed destinations, unrelated batches and incomplete claims", async () => {
    for (const [table, change] of [
      ["comment_entry_recipients", { agent_id: null }],
      ["comment_entry_recipients", { agent_id: "someone-else" }],
      ["comment_dispatch_claims", { dispatch_key: "other" }],
      ["comment_delivery_batches", { recipient_target_id: "elsewhere" }],
      ["comment_delivery_batches", { recipient_source: "elsewhere" }],
      ["comment_delivery_batches", { message_body: "" }],
      ["comment_delivery_batch_members", { entry_id: "other" }],
      ["comment_delivery_batch_members", { thread_id: "other" }],
    ] as const) {
      const { rows, prepare, store } = await pending();
      Object.assign(rows[table][0], change);
      await expect(prepare()).rejects.toThrow();
      expect(store.batch).not.toHaveBeenCalled();
    }
    const { prepare, rows } = await pending();
    await expect(prepare([{ ...project, agent_id: "agent-2" }])).rejects.toThrow();
    rows.comment_delivery_batch_members.length = 0;
    await expect(prepare()).rejects.toThrow();
  });
});

it("binds the ordinary file version before recipients at the same dispatch revision", async () => {
  const { owner, source, current, store, thread, rows, page } = fixture("file");
  thread.subject = { kind: "file", fileId: owner.key, path: "/old.pdf", startLine: 1, endLine: 1 };
  rows.file_comment_anchors = [];
  const insert = { table: "review_sends", op: "insert" as const, row: {
    thread_id: thread.id, entry_number: entry.number, file_id: owner.key, version_number: 2, content_sha256: "a".repeat(64),
  } };
  const prepare = (sentVersion: NonNullable<Parameters<typeof prepareAddress>[5]["sentVersion"]>) =>
    prepareAddress(store, current, { entry_id: entry.id, recipients: [direct] }, intent,
      { ...owner, path: "/current.pdf" }, { ...source, sentVersion });
  await expect(prepare(async () => { throw new Error("read failed"); })).rejects.toThrow("read failed");
  await expect(prepare(async () => [{ ...insert, row: { ...insert.row, entry_number: 1 } }])).rejects.toThrow();
  await expect(prepare(async ({ store, subject }) => {
    page.revision++;
    await store.read({ subject, table: "comment_entries", limit: 1 });
    return [];
  })).rejects.toMatchObject({ kind: "conflict" });
  page.revision--;
  expect(store.batch).not.toHaveBeenCalled();
  const commit = await prepare(async input => {
    expect(input).toMatchObject({ subject: owner.subject, path: "/current.pdf",
      thread: { id: thread.id, subject_key: owner.key, subject_kind: "file" },
      entry: { id: entry.id, number: entry.number } });
    return [insert];
  });
  await commit();
  const batch = store.batch.mock.calls[0][0];
  expect(batch.expectedRevision).toBe(current.revision);
  expect(batch.operations[0]).toEqual(insert);
  expect(batch.operations[1].table).toBe("comment_entry_recipients");
});

it("freezes attachments for every recipient and refuses a missing attachment ID", async () => {
  const { rows, prepare } = fixture();
  const file = { attachment_id: "a1", name: "source.txt", type: "text/plain", size: 8 };
  rows.comment_entry_attachments = [{ entry_id: entry.id, number: 1, ...file }];
  const commit = await prepare([direct, project]);
  rows.comment_entry_attachments[0].attachment_id = "";
  const saved = await commit();
  for (const target of saved.recipients) expect(target.message).toContain("\nAttached: source.txt\n");
  await expect(prepare()).rejects.toMatchObject({ kind: "invalid_response" });
});
