import { describe, it, expect, vi } from "vitest";
import { prepareAppend, prepareClose, prepareReopen } from "./mutations";
import { LensStoreError } from "./transport";

const current = {
  subject: "thread:opaque", revision: 8, thread: {
    id: "opaque", ref: "TH-2", state: "open" as const, entry_count: 3, closed_at: null,
    subject_kind: "task", subject_key: "task-id", project_id: "p",
  },
};
const intent = { mutationId: "m1", nowMs: 1200, address: "TH-2:004" };
const args = { thread_id: "opaque", body: "Text", kind: "note" as const };

describe("comment writes", () => {
  it("submits one immutable append with no delivery even after a lost acknowledgement", async () => {
    const batch = vi.fn().mockRejectedValueOnce(new Error("connection lost")).mockResolvedValueOnce({});
    const draft = { ...args };
    const append = prepareAppend({ batch }, current, draft, intent);
    await expect(append()).rejects.toThrow(/connection lost/);
    draft.body = "edited";
    const entry = await append();
    expect(entry).toMatchObject({ ref: "TH-2#4", body: "Text", author: { type: "user" }, recipients: [] });
    expect(batch.mock.calls[0]).toEqual(batch.mock.calls[1]);
    expect(batch.mock.calls[1][0]).toMatchObject({
      expectedRevision: 8, mutationId: "m1", subject: current.subject,
      operations: [{ op: "insert", table: "comment_entries", row: { thread_id: "opaque", source: "local_user", number: 4 } }],
    });
  });
  it("requires a complete receipt for the same guarded append on replay", async () => {
    const receipt = { subject: current.subject, mutationId: intent.mutationId, revision: 9,
      seq: 21, committedAtMs: 1300, intentDigest: "digest", result: { operationChanges: [1] } };
    const duplicate = (value: unknown) => new LensStoreError("duplicate_mutation_id", "duplicate", { receipt: value });
    const batch = vi.fn();
    const append = prepareAppend({ batch }, current, args, intent);
    for (const change of [{ subject: "other" }, { mutationId: "other" }, { revision: 8 },
      { seq: undefined }, { result: { operationChanges: [0] } }, { result: { operationChanges: [1, 1] } }]) {
      batch.mockRejectedValueOnce(duplicate({ ...receipt, ...change }));
      await expect(append()).rejects.toThrow("duplicate");
    }
    batch.mockRejectedValueOnce(new LensStoreError("mutation_id_conflict", "conflict", { receipt }));
    await expect(append()).rejects.toThrow("conflict");
    batch.mockRejectedValueOnce(duplicate(receipt));
    await expect(append()).resolves.toMatchObject({ id: batch.mock.calls[0][0].operations[0].row.id });
  });
  it("rejects spoofing, stale routing and ordinary writes after close", () => {
    const batch = vi.fn();
    for (const extra of [{source:"relay"}, {thread_id:"other"}, {author:{type:"agent"}}, {kind:"reply"}, {body:" "}]) {
      expect(() => prepareAppend({batch}, current, {...args,...extra} as typeof args, intent)).toThrow();
    }
    expect(() => prepareAppend({batch}, {...current, thread:{...current.thread,state:"closed"}},args,intent)).toThrow();
    expect(batch).not.toHaveBeenCalled();
  });
  it("closes and revokes outstanding addresses together and propagates a stale write", async () => {
    const batch = vi.fn().mockRejectedValue(new LensStoreError("stale_revision","stale"));
    const close = prepareClose({batch}, current, intent);
    await expect(close()).rejects.toThrow("stale");
    expect(batch).toHaveBeenCalledTimes(1);
    expect(batch.mock.calls[0][0].operations).toMatchObject([
      {table:"comment_threads",set:{state:"closed", closed_at:1.2},expectChanges:{min:1,max:1}},
      {table:"comment_reply_capabilities",set:{state:"revoked", revoked_reason:"thread_closed"}},
    ]);
  });
});

describe("decided discussion follow-ups", () => {
  const decision = {
    ...current, thread: { ...current.thread, subject_kind: "decision", subject_key: "d",
      state: "closed" as const, closed_at: 1000, closed_reason: "decision decided" },
  };
  const owner = {
    subject: decision.subject, kind: "decision" as const, key: "d", projectId: "p", subjectRef: "D-7",
    closedReason: "decision decided", assertCurrent: async () => {},
  };

  it.each(["note", "ask"] as const)("reopens the matching decision and appends a %s in one guarded batch", async kind => {
    const batch = vi.fn();
    const assertCurrent = vi.fn().mockResolvedValue(undefined);
    const append = prepareAppend({ batch }, decision, { ...args, kind }, intent, { ...owner, assertCurrent });
    expect(assertCurrent).not.toHaveBeenCalled();
    await expect(append()).resolves.toMatchObject({ kind, ref: "TH-2#4" });
    expect(assertCurrent).toHaveBeenCalledTimes(1);
    expect(batch).toHaveBeenCalledTimes(1);
    expect(batch.mock.calls[0][0]).toMatchObject({
      expectedRevision: 8, mutationId: "m1", subject: current.subject, operation: "comments.entry_append",
      operations: [
        { op: "update", table: "comment_threads", set: { state: "open", closed_at: null },
          filter: expect.arrayContaining([{ col: "id", op: "eq", value: "opaque" }, { col: "state", op: "eq", value: "closed" },
            { col: "subject_kind", op: "eq", value: "decision" }, { col: "subject_key", op: "eq", value: "d" }]),
          expectChanges: { min: 1, max: 1 } },
        { op: "delete", table: "comment_thread_closures",
          filter: expect.arrayContaining([{ col: "thread_id", op: "eq", value: "opaque" },
            { col: "subject_kind", op: "eq", value: "decision" }, { col: "subject_key", op: "eq", value: "d" },
            { col: "reason", op: "eq", value: "decision decided" }]), expectChanges: { min: 1, max: 1 } },
        { op: "insert", table: "comment_entries", row: { kind, thread_id: "opaque", number: 4 } },
      ],
    });
  });

  it("requires the same, still-decided owner and the original automatic closure", () => {
    const batch = vi.fn();
    for (const patch of [{ closedReason: "decision withdrawn" }, { closedReason: null }, { subject: "other" },
      { key: "another" }, { kind: "task" as const }, { projectId: "another" }]) {
      expect(() => prepareAppend({ batch }, decision, args, intent, { ...owner, ...patch })).toThrow();
    }
    for (const closed_reason of [null, "decision withdrawn", "ticket done"]) {
      const thread = { ...decision.thread, closed_reason };
      expect(() => prepareAppend({ batch }, { ...decision, thread }, args, intent, owner)).toThrow();
    }
    expect(() => prepareAppend({ batch }, decision, args, intent)).toThrow();
    expect(() => prepareAppend({ batch }, { ...decision, thread: { ...decision.thread, state: "open" } }, args, intent)).toThrow();
    expect(batch).not.toHaveBeenCalled();
  });

  it("refuses a decision withdrawn after preparation, before any writes", async () => {
    const batch = vi.fn();
    const assertCurrent = vi.fn().mockRejectedValue(new Error("withdrawn"));
    const append = prepareAppend({ batch }, decision, args, intent, { ...owner, assertCurrent });
    await expect(append()).rejects.toThrow("withdrawn");
    expect(batch).not.toHaveBeenCalled();
  });

  it("appends a system outcome without reopening the discussion", async () => {
    const batch = vi.fn();
    await prepareAppend({ batch }, decision, { ...args, kind: "system" }, intent, owner)();
    expect(batch.mock.calls[0][0].operations).toMatchObject([{ op: "insert", table: "comment_entries", row: { kind: "system" } }]);
  });

  it("rejects mentions from another project before a follow-up can reopen", () => {
    const batch = vi.fn();
    const recipient = { project_id: "other", kind: "agent", source: "local", target_id: "writer" };
    const metadata = { v: 1 as const, mentions: [{ label: "Writer", recipient }] };
    expect(() => prepareAppend({ batch }, decision, { ...args, metadata }, intent, owner)).toThrow(/project/);
    expect(batch).not.toHaveBeenCalled();
  });
});

describe("manual reopening", () => {
  const owner = { subject: current.subject, kind: "task", key: current.thread.subject_key,
    projectId: "p", subjectRef: "T-1", closedReason: null, assertCurrent: async () => {} } as const;
  const closed = { ...current, thread: { ...current.thread, state: "closed" as const, closed_at: 950, closed_reason: null } };

  it("reopens only hand-closed threads and never reissues a revoked address", async () => {
    const batch = vi.fn();
    const reopen = prepareReopen({ batch }, closed, intent, owner);
    expect(await reopen()).toMatchObject({ state: "open", closed_at: null, closed_reason: null });
    expect(batch.mock.calls[0][0]).toMatchObject({ operation: "comments.thread_reopen", expectedRevision: 8,
      operations: [{ table: "comment_threads", op: "update", set: { state: "open", closed_at: null } }] });
    expect(await prepareReopen({ batch }, current, intent, owner)()).toEqual(current.thread);
    expect(batch).toHaveBeenCalledTimes(1);
  });

  const pin = { ...closed, thread: { ...closed.thread, subject_kind: "file_mark", subject_key: "file-id" } };
  const file = { ...owner, kind: "file_mark" as const, key: "file-id", subjectRef: null };
  function reviewStore() {
    const page = { bootEpoch: "boot", revision: 8, seq: 10, elapsedMs: 0, truncated: false };
    const read = vi.fn().mockResolvedValueOnce({ ...page, rows: [{ version_number: 6 }] })
      .mockResolvedValueOnce({ ...page, rows: [{ id: "unsent", number: 3 }, { id: "sent", number: 2 }] })
      .mockResolvedValueOnce({ ...page, rows: [{ entry_id: "sent" }] });
    return { read, batch: vi.fn() };
  }

  it("retries the pin read on the same prepared reopen after a transient failure", async () => {
    const store = reviewStore();
    const read = vi.fn(() => store.read()).mockRejectedValueOnce(new Error("offline"));
    const reopen = prepareReopen({ ...store, read }, pin, intent, file);
    await expect(reopen()).rejects.toThrow("offline");
    expect(store.batch).not.toHaveBeenCalled();
    await expect(reopen()).resolves.toMatchObject({ state: "open" });
    expect(read).toHaveBeenCalledTimes(4);
    expect(store.batch).toHaveBeenCalledTimes(1);
  });

  it("reopens a visible pin on the latest version and resets only earlier sends in one batch", async () => {
    const store = reviewStore();
    const reopen = prepareReopen(store, pin, intent, file);
    store.batch.mockRejectedValueOnce(new Error("lost"));
    await expect(reopen()).rejects.toThrow("lost");
    await expect(reopen()).resolves.toMatchObject({ state: "open" });
    expect(store.read).toHaveBeenCalledTimes(3);
    expect(store.batch.mock.calls[0]).toEqual(store.batch.mock.calls[1]);
    expect(store.batch.mock.calls[0][0]).toMatchObject({
      operation: "comments.thread_reopen", expectedRevision: 8, operations: [
        { table: "comment_threads", op: "update", set: { state: "open" } },
        { table: "review_marks", op: "update", expectChanges: { min: 1, max: 1 },
          filter: [{ col: "thread_id", op: "eq", value: "opaque" }, { col: "file_id", op: "eq", value: "file-id" },
            { col: "hidden", op: "eq", value: 0 }],
          set: { kept_version: 6, addressed_version: null, addressed_entry: null, repeat_through_entry: 2 } },
      ],
    });
  });

  it("refuses changed review history and never accepts a reopen receipt missing the visible pin", async () => {
    const stale = reviewStore();
    await expect(prepareReopen(stale, { ...pin, revision: 7 }, intent, file)()).rejects.toThrow("Review changed");
    expect(stale.batch).not.toHaveBeenCalled();
    const store = reviewStore();
    const receipt = { subject: current.subject, mutationId: intent.mutationId, revision: 9, seq: 21,
      committedAtMs: 1300, intentDigest: "digest", result: { operationChanges: [1, 0] } };
    store.batch.mockRejectedValue(new LensStoreError("duplicate_mutation_id", "duplicate", { receipt }));
    await expect(prepareReopen(store, pin, intent, file)()).rejects.toThrow("duplicate");
  });

  it("rejects a subject closure even after a ticket returns to active", () => {
    expect(() => prepareReopen({ batch: vi.fn() }, {
      ...closed, thread: { ...closed.thread, closed_reason: "ticket done" },
    }, intent, owner)).toThrow(/start a new discussion/);
    expect(() => prepareReopen({ batch: vi.fn() }, closed, intent, { ...owner, closedReason: "ticket done" })).toThrow();
  });

  it("never sends after owner replacement or while the ticket has just closed", async () => {
    const batch = vi.fn();
    const stale = { ...owner, assertCurrent: async () => { throw new Error("changed"); } };
    await expect(prepareReopen({ batch }, closed, intent, stale)()).rejects.toThrow("changed");
    expect(() => prepareAppend({ batch }, current, args, intent, { ...owner, closedReason: "ticket cancelled" })).toThrow();
    expect(batch).not.toHaveBeenCalled();
  });
});

describe("comment attachments", () => {
  const image = { attachment_id: "opaque", name: "snap.png", type: "image/png", size: 123 };
  it("freezes ordered attachment IDs in the same guarded append, even without text", async () => {
    const batch = vi.fn();
    const draft = [{ ...image }, { attachment_id: "second", name: "notes", type: "", size: 0 }];
    const append = prepareAppend({ batch }, current, { ...args, body: "", attachments: draft }, intent);
    draft[0].name = "edited";
    const saved = await append();
    expect(saved.attachments).toEqual([image, draft[1]]);
    expect(batch.mock.calls[0][0]).toMatchObject({ expectedRevision: 8, operations: [
      { table: "comment_entries", row: { id: saved.id, body: "" } },
      { table: "comment_entry_attachments", op: "insert", expectChanges: { min: 2, max: 2 }, rows: [
        { entry_id: saved.id, number: 1, ...image },
        { entry_id: saved.id, number: 2, ...draft[1] },
      ] },
    ] });
  });

  it("leaves count, upload status and file limits to the attachment service", async () => {
    const batch = vi.fn().mockRejectedValueOnce(new Error("lost")).mockResolvedValueOnce({});
    const attachments = Array.from({ length: 11 }, (_, i) => ({ ...image, attachment_id: String(i), size: 60000000 }));
    const append = prepareAppend({ batch }, current, { ...args, attachments }, intent);
    await expect(append()).rejects.toThrow("lost");
    expect((await append()).attachments).toEqual(attachments);
    expect(batch.mock.calls[0]).toEqual(batch.mock.calls[1]);
  });

  it("rejects paths, state and invalid snapshots before writing", () => {
    const batch = vi.fn();
    for (const patch of [{ path: "local" }, { name: "folder/image" }, { attachment_id: "" },
      { state: "pending" }, { size: -1 }, { size: 1.5 }, { type: "bad\nvalue" }]) {
      expect(() => prepareAppend({ batch }, current, { ...args, attachments: [{ ...image, ...patch }] }, intent)).toThrow();
    }
    expect(batch).not.toHaveBeenCalled();
  });
});
