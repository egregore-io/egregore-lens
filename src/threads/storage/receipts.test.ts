import { describe, expect, it, vi } from "vitest";
import { prepareReceipt } from "./receipts";
import type { LensReadRequest, LensRow, LensStoreTransport } from "./transport";

const owner = { subject: "task:key", kind: "task", key: "key", projectId: "project", subjectRef: "T-1",
  assertCurrent: async () => {} } as const;
const current = { subject: owner.subject, revision: 8,
  thread: { id: "thread", subject_kind: owner.kind, subject_key: owner.key, project_id: owner.projectId } };
const accepted = { entry_recipient_id: "target", state: "accepted_by_bus", provider_id: "lens.nexus", message_id: "m-1" } as const;
const intent = { mutationId: "evidence", nowMs: 12345 };
const latest = { ...accepted, id: "stored", number: 4, detail: "", recorded_at: 9 };
function fixture() {
  const tables: Record<string, LensRow[]> = {
    comment_entry_recipients: [{ id: "target", entry_id: "entry", project_id: "project", kind: "agent" }],
    comment_entries: [{ id: "entry", thread_id: "thread" }],
    comment_entry_receipts: [], ref_counters: [],
    comment_dispatch_claims: [], comment_delivery_batches: [], comment_delivery_batch_members: [],
  };
  function readRows({ table, filter, limit, orderBy }: LensReadRequest) {
    const rows = tables[table].filter(row => filter?.every(({ col, op, value }) =>
      op === "eq" ? row[col] === value : op === "ne" ? row[col] !== value : op === "is_null" && row[col] === null));
    if (orderBy?.[0]?.col === "number" && orderBy[0].dir === "desc") rows.sort((a, b) => Number(b.number) - Number(a.number));
    return { rows: rows.slice(0, limit), truncated: rows.length > (limit ?? Infinity),
      seq: 7, revision: 8, bootEpoch: "boot", elapsedMs: 0 };
  }
  const read = vi.fn<LensStoreTransport["read"]>(async request => readRows(request));
  const batch = vi.fn();
  const store = { read, batch };
  const save = async (args: Parameters<typeof prepareReceipt>[2]) => (await prepareReceipt(store, current, args, intent, owner))();
  return { tables, readRows, store, save };
}

describe("comments.receipt_record", () => {
  it.each([
    { state: "not_sent", detail: "no gateway" }, { state: "not_sent" },
    { state: "failed", provider_id: "lens.nexus", message_id: "m-1", detail: "boom" },
    { state: "unknown", message_id: "m-2" }, { state: "accepted_by_bus", provider_id: "lens.nexus", message_id: "m-3" },
  ] as const)("returns the latest stored row without writing identical evidence %j", async evidence => {
    const { tables, save, store } = fixture();
    const row = { ...latest, provider_id: null, message_id: null, ...evidence };
    tables.comment_entry_receipts = [{ ...row, number: 3, detail: "earlier", recorded_at: 20 }, row];
    const result = await save({ entry_recipient_id: " target ", ...evidence });
    expect(result).toEqual({ id: "stored", entry_recipient_id: "target", state: row.state, provider_id: row.provider_id,
      message_id: row.message_id, detail: row.detail, recorded_at: 9000 });
    expect(store.batch).not.toHaveBeenCalled();
  });

  it("appends a return to older evidence by recipient number, even after a lost acknowledgement", async () => {
    const { store, tables } = fixture();
    tables.comment_entry_receipts = [{ ...latest, number: 3 }, { ...latest, detail: "different" }];
    const commit = await prepareReceipt(store, current, { ...accepted, message_id: "  m-1 " }, intent, owner);
    store.batch.mockRejectedValueOnce(new Error("lost ack"));
    await expect(commit()).rejects.toThrow("lost ack");
    const result = await commit();
    expect(store.batch.mock.calls[0]).toEqual(store.batch.mock.calls[1]);
    expect(result).toEqual({ ...accepted, id: expect.stringMatching(/^[a-f0-9]{32}$/), detail: "", recorded_at: 12345 });
    const [request] = store.batch.mock.calls[0];
    expect(request).toMatchObject({ operation: "comments.receipt_record", expectedRevision: 8, subject: owner.subject });
    expect(request.operations.at(-1)).toEqual({ op: "insert", table: "comment_entry_receipts",
      row: { ...result, number: 5, recorded_at: 12.345 }, expectChanges: { min: 1, max: 1 } });
  });

  it("guards provider message ownership across subjects and allows reuse only on the same recipient", async () => {
    const { tables, save, store } = fixture();
    tables.comment_entry_receipts = [{ ...latest, entry_recipient_id: "other" }];
    await expect(save(accepted)).rejects.toThrow("message m-1 already belongs to another comment recipient");
    expect(store.batch).not.toHaveBeenCalled();
    tables.ref_counters = [{ name: "comment_receipt", value: 22 }];
    await save({ ...accepted, provider_id: "another" });
    expect(store.batch.mock.calls[0][0].operations[0]).toMatchObject({
      op: "update", table: "ref_counters", set: { value: 23 }, expectChanges: { min: 1, max: 1 },
      filter: [{ col: "name", op: "eq", value: "comment_receipt" }, { col: "value", op: "eq", value: 22 }],
    });
    tables.comment_entry_receipts[0].provider_id = null;
    await expect(save({ entry_recipient_id: "target", state: "unknown", message_id: "m-1" })).rejects.toThrow("already belongs");
  });

  it("preserves multiline detail and distinguishes null provider from a named provider", async () => {
    const { tables, save, store } = fixture();
    const detail = " leading\n\tand trailing ";
    tables.comment_entry_receipts = [{ ...latest, state: "failed", message_id: null, detail }];
    const result = await save({ entry_recipient_id: "target", state: "failed", detail });
    expect(result).toMatchObject({ provider_id: null, message_id: null, detail });
    expect(store.batch.mock.calls[0][0].operations).toHaveLength(1);
  });

  it.each(["file-owner:", "direct-agent:"])("requires the provider named in an unscoped %s snapshot", async prefix => {
    const { tables, store, save } = fixture();
    Object.assign(tables.comment_entry_recipients[0], { project_id: "", kind: prefix + accepted.provider_id });
    await expect(save({ ...accepted, provider_id: "other" })).rejects.toThrow(/provider does not match/);
    expect(store.batch).not.toHaveBeenCalled();
    await expect(save(accepted)).resolves.toMatchObject(accepted);
  });

  it("rejects malformed evidence before reading", async () => {
    const { save, store } = fixture();
    for (const patch of [{ state: "bogus" }, { message_id: null }, { provider_id: null }, { state: "not_sent" },
      { provider_id: "Bad Provider" }, { detail: "d".repeat(1001) }, { detail: "a\rb" }, { message_id: "x".repeat(257) },
      { message_id: " \n" }, { entry_recipient_id: " " }, { number: 3 }, { detail: null }]) {
      await expect(save({ ...accepted, ...patch } as typeof accepted)).rejects.toThrow();
    }
    expect(store.read).not.toHaveBeenCalled();
    expect(store.batch).not.toHaveBeenCalled();
  });

  it("requires the owning discussion and a single consistent source at read and dispatch", async () => {
    const { store, save, tables, readRows } = fixture();
    tables.comment_entries[0].thread_id = "unrelated";
    await expect(save(accepted)).rejects.toThrow();
    tables.comment_entries[0].thread_id = "thread";
    store.read.mockImplementationOnce(async request => ({ ...readRows(request), revision: 9 }));
    await expect(save(accepted)).rejects.toMatchObject({ kind: "conflict" });
    store.read.mockImplementationOnce(async request => ({ ...readRows(request), bootEpoch: "before" }));
    await expect(save(accepted)).rejects.toMatchObject({ kind: "conflict" });
    const commit = await prepareReceipt(store, current, accepted, intent, {
      ...owner, assertCurrent: async () => { throw new Error("changed"); },
    });
    await expect(commit()).rejects.toThrow("changed");
    expect(store.batch).not.toHaveBeenCalled();
  });
});

it("serializes competing first claims on distinct subject revisions before recording evidence", async () => {
  const { tables, store } = fixture();
  tables.comment_entry_recipients.push({ id: "second", entry_id: "second-entry", project_id: "project", kind: "agent" });
  tables.comment_entries.push({ id: "second-entry", thread_id: "second-thread" });
  const other = { ...owner, subject: "task:other", key: "other" };
  const second = { ...current, subject: other.subject, thread: { ...current.thread, id: "second-thread", subject_key: "other" } };
  const commits = await Promise.all([
    prepareReceipt(store, current, accepted, intent, owner),
    prepareReceipt(store, second, { ...accepted, entry_recipient_id: "second" }, { ...intent, mutationId: "second" }, other),
  ]);
  await Promise.all(commits.map(commit => commit()));
  for (const subject of [owner.subject, other.subject]) {
    const reads = store.read.mock.calls.map(([r]) => r).filter(r => r.subject === subject);
    expect(reads.map(r => r.table)).toEqual(["comment_entry_recipients", "comment_entries", "comment_dispatch_claims", "ref_counters",
      "comment_entry_receipts", "comment_entry_receipts"]);
    expect(reads[4].filter).toContainEqual({ col: "message_id", op: "eq", value: "m-1" });
  }
  // Only one transaction can insert the shared primary key. Neither can
  // append evidence independently of that insert.
  expect(store.batch.mock.calls).toHaveLength(2);
  for (const [request] of store.batch.mock.calls) {
    expect(request.operations).toMatchObject([
      { op: "insert", table: "ref_counters", row: { name: "comment_receipt", value: 1 } },
      { op: "insert", table: "comment_entry_receipts", row: { message_id: "m-1", number: 1 } },
    ]);
  }
});

describe("standalone dispatch claims", () => {
  const dispatch_key = "lens-comment:56cf4a1b-f14f-4fd8-b197-dea388fa3a69";
  const claim = { entry_recipient_id: "target", batch_id: "batch", dispatch_key };
  const batch = { id: claim.batch_id, idempotency_key: dispatch_key, path: "", state: "pending",
    project_id: "project", recipient_kind: "agent", recipient_source: "local", recipient_target_id: "agent" };
  const member = { batch_id: claim.batch_id, ordinal: 0, entry_recipient_id: "target", thread_id: "thread", entry_id: "entry" };
  const keyed = { ...accepted, dispatch_key };
  function claimed() {
    const f = fixture();
    const { tables } = f;
    Object.assign(tables.comment_entry_recipients[0], { source: "local", target_id: "agent" });
    tables.comment_dispatch_claims.push({ ...claim });
    tables.comment_delivery_batches.push({ ...batch });
    tables.comment_delivery_batch_members.push({ ...member });
    return f;
  }

  it("records acceptance, completes the batch and releases just this claim in a single guarded write", async () => {
    const { save, store } = claimed();
    const result = await save(keyed);
    expect(result).not.toHaveProperty("dispatch_key");
    expect(store.batch).toHaveBeenCalledTimes(1);
    const { operations, expectedRevision } = store.batch.mock.calls[0][0];
    expect(expectedRevision).toBe(8);
    expect(operations).toContainEqual({ table: "comment_delivery_batches", op: "update", expectChanges: { min: 1, max: 1 },
      filter: expect.arrayContaining([
        { col: "id", op: "eq", value: "batch" }, { col: "idempotency_key", op: "eq", value: dispatch_key },
        { col: "state", op: "eq", value: "pending" }, { col: "path", op: "eq", value: "" },
      ]),
      set: { state: "accepted_by_bus", provider_id: "lens.nexus", message_id: "m-1", detail: "", updated_at: 12.345 },
    });
    expect(operations).toContainEqual({ table: "comment_dispatch_claims", op: "delete", expectChanges: { min: 1, max: 1 },
      filter: expect.arrayContaining(Object.entries(claim).map(([col, value]) => ({ col, op: "eq", value }))) });
    expect(operations.find((op: LensRow) => op.table === "comment_entry_receipts").row)
      .toEqual({ ...result, recorded_at: 12.345, number: 1 });
  });

  it("retains the claim on unknown and allows recovery with the same key", async () => {
    const { save, tables, store } = claimed();
    const unknown = await save({ entry_recipient_id: "target", dispatch_key, state: "unknown", detail: "timeout" });
    const ops = store.batch.mock.calls[0][0].operations;
    expect(ops.find((op: LensRow) => op.table === "comment_delivery_batches").set).toMatchObject({ state: "unknown", detail: "timeout" });
    expect(ops.some((op: LensRow) => op.op === "delete")).toBe(false);
    tables.comment_entry_receipts.push({ ...unknown, number: 1, recorded_at: 12.345 });
    Object.assign(tables.comment_delivery_batches[0], { state: "unknown", detail: "timeout", provider_id: null, message_id: null });
    await save({ entry_recipient_id: "target", dispatch_key, state: "unknown", detail: "timeout" });
    expect(store.batch).toHaveBeenCalledTimes(1);
    await save(keyed);
    const recovered = store.batch.mock.calls[1][0].operations;
    expect(recovered.find((op: LensRow) => op.table === "comment_entry_receipts").row.number).toBe(2);
    expect(recovered.find((op: LensRow) => op.table === "comment_dispatch_claims").op).toBe("delete");
  });

  it.each(["failed", "not_sent"] as const)("completes a new claim even for identical %s evidence", async state => {
    const { save, store, tables } = claimed();
    tables.comment_entry_receipts.push({ ...latest, state, provider_id: null, message_id: null });
    expect((await save({ dispatch_key, entry_recipient_id: "target", state })).id).toBe("stored");
    const ops = store.batch.mock.calls[0][0].operations;
    expect(ops).toHaveLength(2);
    expect(ops.find((op: LensRow) => op.table === "comment_delivery_batches").set.state).toBe("failed");
    expect(ops.find((op: LensRow) => op.table === "comment_dispatch_claims").op).toBe("delete");
  });

  function settled(state: "accepted_by_bus" | "failed" | "unknown", newer = false) {
    const f = claimed();
    const previous = state === "accepted_by_bus"
      ? { ...latest }
      : { ...latest, state, provider_id: null, message_id: null, detail: "timeout" };
    const { provider_id, message_id, detail } = previous;
    Object.assign(f.tables.comment_delivery_batches[0], { state, provider_id, message_id, detail });
    f.tables.comment_entry_receipts.push(previous);
    f.tables.comment_dispatch_claims = newer ? [{ ...claim, batch_id: "new", dispatch_key: "new-key" }] : [];
    return f;
  }

  it.each(["failed", "unknown"] as const)("upgrades %s to a late acceptance with no live claim", async state => {
    const { save, store } = settled(state);
    const result = await save(keyed);
    expect(result).toMatchObject(accepted);
    expect(store.batch).toHaveBeenCalledTimes(1);
    const { operations } = store.batch.mock.calls[0][0];
    expect(operations).toMatchObject([
      { table: "comment_delivery_batches", op: "update", filter: expect.arrayContaining([
        { col: "state", op: "eq", value: state }, { col: "idempotency_key", op: "eq", value: dispatch_key },
      ]), set: { state: "accepted_by_bus", message_id: "m-1" } },
      { table: "ref_counters" },
      { table: "comment_entry_receipts", op: "insert", row: { number: 5, ...accepted } },
    ]);
  });

  it("returns identical latest evidence even after a definitive result released its claim", async () => {
    const { save, store } = settled("failed");
    const result = await save({ entry_recipient_id: "target", dispatch_key, state: "failed", detail: "timeout" });
    expect(result).toMatchObject({ id: "stored", state: "failed", detail: "timeout" });
    expect(store.batch).not.toHaveBeenCalled();
  });

  it("validates delivered receipts with provider_id and message_id", async () => {
    const { save, store } = fixture();
    await expect(save({ entry_recipient_id: "target", state: "delivered", provider_id: "lens.nexus" })).rejects.toThrow("delivered needs provider_id and message_id");
    await expect(save({ entry_recipient_id: "target", state: "delivered", message_id: "m-1" })).rejects.toThrow("delivered needs provider_id and message_id");
    const saved = await save({ entry_recipient_id: "target", state: "delivered", provider_id: "lens.nexus", message_id: "m-1" });
    expect(saved).toMatchObject({ entry_recipient_id: "target", state: "delivered", provider_id: "lens.nexus", message_id: "m-1", detail: "" });
    expect(store.batch).toHaveBeenCalledTimes(1);
  });

  it("keeps an accepted result after duplicate, failed and unknown answers for that send", async () => {
    const { save, store } = settled("accepted_by_bus");
    const expected = { id: "stored", ...accepted, detail: "", recorded_at: 9000 };
    expect(await save(keyed)).toEqual(expected);
    for (const state of ["failed", "unknown", "not_sent"] as const) {
      expect(await save({ entry_recipient_id: "target", dispatch_key, state, detail: "late" })).toEqual(expected);
    }
    await expect(save({ ...keyed, message_id: "wrong" })).rejects.toThrow();
    expect(store.batch).not.toHaveBeenCalled();
  });

  it("updates only the previous batch and keeps the newer dispatch claim intact", async () => {
    const { tables, save, store } = settled("failed", true);
    tables.comment_delivery_batches.push({ ...batch, id: "new", idempotency_key: "new-key" });
    tables.comment_delivery_batch_members.push({ ...member, batch_id: "new" });
    await save(keyed);
    const { operations } = store.batch.mock.calls[0][0];
    expect(operations.some((op: LensRow) => op.table === "comment_dispatch_claims")).toBe(false);
    expect(operations[0].filter).toContainEqual({ col: "id", op: "eq", value: "batch" });
    expect(operations.at(-1).row).toMatchObject({ number: 5, state: "accepted_by_bus" });
  });

  it("finds the accepted send by its key even after a newer attempt recorded different evidence", async () => {
    const { tables, save, store } = settled("accepted_by_bus", true);
    tables.comment_entry_receipts.push({ ...latest, id: "newer", number: 5, state: "unknown",
      provider_id: null, message_id: null, detail: "timeout" });
    const result = await save({ entry_recipient_id: "target", dispatch_key, state: "failed", detail: "late" });
    expect(result).toEqual({ ...accepted, id: "stored", detail: "", recorded_at: 9000 });
    expect(store.batch).not.toHaveBeenCalled();
  });

  it("still enforces global message ownership for a late acceptance", async () => {
    const { tables, save, store } = settled("failed");
    tables.comment_entry_receipts.push({ ...latest, entry_recipient_id: "foreign" });
    await expect(save(keyed)).rejects.toThrow("already belongs");
    expect(store.batch).not.toHaveBeenCalled();
  });

  it("revalidates old destinations and members before admitting any late result", async () => {
    const { tables, save, store } = settled("failed", true);
    tables.comment_delivery_batches[0].recipient_target_id = "wrong";
    await expect(save(keyed)).rejects.toThrow();
    tables.comment_delivery_batches[0].recipient_target_id = "agent";
    for (const patch of [{ entry_id: "other" }, { entry_recipient_id: "other" }, { thread_id: "other" }]) {
      tables.comment_delivery_batch_members = [{ ...member, ...patch }];
      await expect(save(keyed)).rejects.toThrow();
    }
    expect(store.batch).not.toHaveBeenCalled();
  });

  it("rejects stale keys, missing keys on claimed sends and mismatched batches or members", async () => {
    const { save, store, tables } = claimed();
    await expect(save(accepted)).rejects.toMatchObject({ kind: "conflict" });
    await expect(save({ ...keyed, dispatch_key: "old" })).rejects.toThrow();
    for (const patch of [{ state: "failed" }, { path: "/review" }, { idempotency_key: "other" }, { recipient_target_id: "other" }]) {
      tables.comment_delivery_batches = [{ ...batch, ...patch }];
      await expect(save(keyed)).rejects.toThrow();
    }
    tables.comment_delivery_batches = [{ ...batch }];
    delete tables.comment_entry_recipients[0].target_id;
    delete tables.comment_delivery_batches[0].recipient_target_id;
    await expect(save(keyed)).rejects.toThrow();
    tables.comment_entry_recipients[0].target_id = "agent";
    tables.comment_delivery_batches[0].recipient_target_id = "agent";
    for (const patch of [{ entry_id: "other" }, { entry_recipient_id: "other" }, { thread_id: "other" }, { ordinal: 1 }]) {
      tables.comment_delivery_batch_members = [{ ...member, ...patch }];
      await expect(save(keyed)).rejects.toThrow();
    }
    tables.comment_delivery_batch_members = [member, { ...member, ordinal: 1, entry_recipient_id: "other" }];
    await expect(save(keyed)).rejects.toThrow();
    tables.comment_dispatch_claims = [];
    await expect(save(keyed)).rejects.toMatchObject({ kind: "conflict" });
    expect(store.batch).not.toHaveBeenCalled();
  });
});
