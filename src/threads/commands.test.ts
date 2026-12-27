import { describe, expect, it, vi } from "vitest";
import { LensStoreError, type LensStoreTransport } from "./storage/transport";
import { threadCommands, type ThreadRequest } from "./commands";

const task = { kind: "task", taskId: "a", v: 1 } as const;
const recipient = { project_id: "p", source: "local", kind: "agent", target_id: "alice" };
function fixture(closed = false) {
  const row = { id: "t", subject_kind: "task", subject_version: 1, subject_key: "a", subject_json: JSON.stringify(task),
    ref_number: 7, project_id: "p", title: null, state: closed ? "closed" : "open", closed_at: closed ? 10 : null, created_at: 1 };
  const read = vi.fn<LensStoreTransport["read"]>(async ({ table }) => ({
    revision: 8, seq: 12, elapsedMs: 0, bootEpoch: "boot", truncated: false,
    rows: table === "comment_threads" ? [row] : [],
  }));
  const store = { read, batch: vi.fn(), changes: vi.fn(), receipt: vi.fn() };
  const owner = { subject: "board-task-a", kind: "task" as const, key: "a", projectId: "p", subjectRef: "T-7",
    closedReason: null as string | null, assertCurrent: vi.fn(async () => {}) };
  const resolve = vi.fn(async (_request: ThreadRequest) => owner);
  const source = { generation: vi.fn(() => 1), dataHome: "/lens", realpath: async (path: string) => path,
    projects: { list: async () => ({ projects: [{ id: "p" }] }),
      get: async (id: string) => ({ project: { id }, resources: [], runtime_links: [{ ...recipient, id: "link" }] }) } };
  return { comments: threadCommands(store, { resolve, source }), source, owner, resolve, store, row };
}
describe("named comments runtime", () => {
  it("exposes the supported runtime methods only and routes each write through the resolved subject", async () => {
    const { comments, store, resolve } = fixture();
    expect(Object.keys(comments).sort()).toEqual([
      "addRecipient", "address", "addressTogether", "append", "closeThread", "listEntries", "listFileChanges", "listFileUnsent", "listRecipients", "listThreads", "observeFile", "openThread", "recordReceipt", "removeRecipient", "reopenThread", "subscribeSubject",
    ]);
    const opened = await comments.openThread(task, { expect_project_id: "p", title: "Discuss", recipients: [recipient] });
    expect(opened).toMatchObject({ subject: task, subject_ref: "T-7", title: "Discuss", ref: "TH-1" });
    expect(await comments.append("t", { kind: "note", body: "Hello" })).toMatchObject({ ref: "TH-7#1", body: "Hello" });
    expect(await comments.addRecipient("t", recipient, { active: [], removed: [] }, [{ recipient, link_id: "link" }]))
      .toMatchObject({ thread_id: "t", recipient });
    expect(await comments.closeThread("t")).toMatchObject({ id: "t", state: "closed" });
    const operations = ["comments.thread_open", "comments.entry_append", "comments.recipient_add", "comments.thread_close"];
    expect(resolve.mock.calls.map(([request]) => request.operation)).toEqual(operations);
    expect(store.batch.mock.calls.map(([request]) => request)).toMatchObject(
      operations.map(operation => ({ subject: "board-task-a", expectedRevision: 8, operation })));
    expect(new Set(store.batch.mock.calls.map(([request]) => request.mutationId)).size).toBe(4);
  });
  it("opens a file with the baseline supplied by the file owner", async () => {
    const { store, owner, source } = fixture();
    const subject = { kind: "file", projectId: "p", v: 1, path: "/docs/note", startLine: 1, endLine: 1,
      block: "paragraph", anchor: "Intro" } as const;
    const comments = threadCommands(store, { source, resolve: async request => ({
      ...owner, kind: "file", key: request.operation === "comments.thread_open" ? request.subject.key : "", subject: "docs", subjectRef: null,
      file: { page: false, bytes: new TextEncoder().encode("Intro") },
    }) });
    const result = await comments.openThread(subject);
    expect(store.batch.mock.calls[0][0].operations.slice(3)).toMatchObject([
      { table: "file_comment_baselines", row: { content: "Intro" } },
      { table: "file_comment_anchors", row: { thread_id: result.id, file_id: result.subject_key } },
    ]);
  });
  it("freezes the input before async authorization and never replays a lost write", async () => {
    const { comments, store } = fixture();
    store.batch.mockRejectedValueOnce(new Error("answer missing"));
    const body = { body: "original", kind: "note" as const };
    const result = comments.append("t", body);
    body.body = "changed";
    await expect(result).rejects.toThrow("answer missing");
    expect(store.batch).toHaveBeenCalledTimes(1);
    expect(store.batch.mock.calls[0][0].operations[0].row.body).toBe("original");
  });
  it("binds reopen to the requested thread and rejects a foreign snapshot before mutation", async () => {
    const { comments, resolve, store } = fixture(true);
    expect(await comments.reopenThread("t")).toMatchObject({ id: "t", state: "open", closed_at: null });
    expect(resolve).toHaveBeenCalledWith({ operation: "comments.thread_reopen", threadId: "t" });
    await expect(comments.reopenThread("other")).rejects.toThrow();
    expect(store.batch).toHaveBeenCalledTimes(1);
  });
  it("preserves cursors and strips internal revision and scope fields", async () => {
    const { comments, store, owner } = fixture();
    owner.closedReason = "ticket done";
    const list = await comments.listThreads({ subject: task, project_id: "p" },
      { thread_limit: 2, entry_limit: 1, threads_before: 9 });
    expect(list).toEqual({ threads: [expect.objectContaining({ thread: expect.objectContaining({ id: "t" }) })],
      last_sent: null, subject_closed: "T-7 is done: reopen it to start a discussion", threads_before: null });
    expect(store.read.mock.calls[0][0]).toMatchObject({ limit: 2, filter: expect.arrayContaining([
      { col: "ref_number", op: "lt", value: 9 },
    ]) });
    expect(await comments.listEntries("t", { before: 5, limit: 3 })).toEqual({ thread_id: "t", entries: [], before: null });
    expect(store.read.mock.calls[store.read.mock.calls.length - 1][0]).toMatchObject({ limit: 3, filter: expect.arrayContaining([
      { col: "number", op: "lt", value: 5 },
    ]) });
  });
  it("refuses unsupported collections, mismatched filters and wrong open scope before storage", async () => {
    const { comments, store } = fixture();
    await expect(comments.listThreads({ project_id: "p" })).rejects.toThrow();
    await expect(comments.listThreads({ subject: task }, { surface_previews: true })).rejects.toThrow();

    await expect(comments.listThreads({ subject: { ...task, taskId: "b" } })).rejects.toThrow();
    await expect(comments.openThread({ ...task, taskId: "b" })).rejects.toThrow();
    expect(store.read).not.toHaveBeenCalled();
  });
  it("refuses a stale owner before reading and after a successful read", async () => {
    const { comments, owner, store } = fixture();
    owner.assertCurrent.mockRejectedValueOnce(new Error("lost"));
    await expect(comments.listEntries("t")).rejects.toThrow("lost");
    expect(store.read).not.toHaveBeenCalled();
    owner.assertCurrent.mockResolvedValueOnce().mockRejectedValueOnce(new Error("changed"));
    await expect(comments.listThreads({ subject: task })).rejects.toThrow("changed");
  });
  it("checks before closing but keeps a committed append when its ticket then changes", async () => {
    const { comments, owner, store } = fixture();
    owner.assertCurrent.mockResolvedValueOnce().mockRejectedValueOnce(new Error("changed"));
    await expect(comments.closeThread("t")).rejects.toThrow("changed");
    expect(store.batch).not.toHaveBeenCalled();
    store.batch.mockImplementationOnce(async () => owner.assertCurrent.mockRejectedValueOnce(new Error("stale")));
    await expect(comments.append("t", { kind: "note", body: "sent" })).resolves.toMatchObject({ body: "sent" });
    await expect(comments.listEntries("t")).rejects.toThrow("stale");
    expect(store.batch).toHaveBeenCalledTimes(1);
  });
  it("refuses an obsolete source and drops a visit change during owner lookup", async () => {
    const { comments, source, resolve, owner, store } = fixture();
    resolve.mockImplementationOnce(async () => { source.generation.mockReturnValue(2); return owner; });
    await expect(comments.listEntries("t")).rejects.toThrow("changed");
    await expect(comments.closeThread("t")).rejects.toThrow("changed");
    expect(store.read).not.toHaveBeenCalled();
    expect(resolve).toHaveBeenCalledTimes(1);
  });
});

it("binds the named operations to the captured host and the paired browser", async () => {
  const { localThreadCommands, phoneThreadCommands } = await import("./commands");
  const { owner } = fixture();
  const authority = { resolve: async () => owner, source: { generation: () => 1, dataHome: "/lens",
    realpath: async (p: string) => p, projects: { list: vi.fn(), get: vi.fn() } } };
  const answer = { revision: 0, seq: 0, bootEpoch: "boot", truncated: false, elapsedMs: 0, rows: [] };
  const query = vi.fn(async () => answer);
  const local = await localThreadCommands(async () => ({
    name: "lens", kind: "system", tier: "system", contentChanged: false, agentId: "a", sessionId: "s",
    mintId: "m", daemonBootId: "boot", operatorSessionUnlocked: true, delegationScope: "full_operator",
    operatorLoginEpoch: "epoch", lensStoreQuery: query,
  }), "/home", authority);
  const fetch = vi.fn(async () => new Response(JSON.stringify(answer)));
  const phone = phoneThreadCommands(authority, { location: { origin: "https://phone.example" },
    document: { cookie: "" }, fetch });
  for (const runtime of [local, phone]) {
    expect(runtime).not.toHaveProperty("batch");
    await expect(runtime.listEntries("missing")).rejects.toThrow(/not found/);
  }
  expect(query).toHaveBeenCalledWith("lens.store.read", expect.objectContaining({ subject: owner.subject }));
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("resolves both file operations against the host path and never reads an untracked file", async () => {
  const { store, source, owner } = fixture();
  const file = { page: false, stat: async () => ({ size: 8, mtimeNs: 22n, identity: "current" }), read: vi.fn() };
  const resolve = vi.fn(async () => ({ ...owner, kind: "file" as const, key: "file_" + "a".repeat(32), path: "/note", physicalProjectId: "p",
    observation: file }));
  store.read.mockResolvedValue({ revision: 0, seq: 0, bootEpoch: "boot", truncated: false, elapsedMs: 0, rows: [] });
  const api = threadCommands(store, { source, resolve });
  await expect(api.observeFile("file_" + "a".repeat(32))).resolves.toMatchObject({ path: "/note", exists: true, tracked: false });
  await expect(api.listFileChanges("file_" + "a".repeat(32))).resolves.toEqual({ path: "/note", changes: [], before: null });
  await expect(api.observeFile("file_" + "b".repeat(32))).rejects.toThrow(/changed/);
  expect(file.read).not.toHaveBeenCalled();
  expect(store.batch).not.toHaveBeenCalled();
});

it("requires a verified owning thread for receipt and address and lists current membership", async () => {
  const { comments, store, resolve } = fixture();
  expect(await comments.listRecipients("t")).toEqual({ thread_id: "t", recipients: [], repliers: [] });
  await expect(comments.address("entry", [{ recipient, label: "A" }])).rejects.toThrow(/owning thread/);
  await expect(comments.recordReceipt("snapshot", { state: "unknown" })).rejects.toThrow(/owning thread/);
  expect(resolve.mock.calls.slice(-2).map(([request]) => request)).toEqual([
    { operation: "comments.entry_address", entryId: "entry" },
    { operation: "comments.receipt_record", snapshotId: "snapshot" },
  ]);
  expect(store.batch).not.toHaveBeenCalled();
});

it("keeps task history on the original project after a move and honors explicit filters", async () => {
  const { comments, owner, store } = fixture();
  owner.projectId = "q";
  expect((await comments.listThreads({ subject: task })).threads[0].thread.project_id).toBe("p");
  await comments.listThreads({ subject: task, project_id: "p" });
  await comments.append("t", { kind: "note", body: "After move" });
  expect(store.batch).toHaveBeenCalledOnce();
});

it("explains a terminal refusal and preserves the thread closure reason after reopening the ticket", async () => {
  const { comments, owner, store } = fixture(true);
  owner.closedReason = "ticket done";
  const read = store.read.getMockImplementation()!;
  store.read.mockImplementation(async request => request.table === "comment_thread_closures"
    ? { ...await read(request), rows: [{ thread_id: "t", subject_kind: "task", subject_key: "a", reason: "ticket done" }] } : read(request));
  const message = "T-7 is done: reopen it to start a discussion";
  await expect(comments.openThread(task)).rejects.toThrow(message);
  await expect(comments.reopenThread("t")).rejects.toThrow(message);
  for (const reason of ["ticket done", null]) {
    owner.closedReason = reason;
    await expect(comments.append("t", { kind: "note", body: "Text" }))
      .rejects.toThrow("T-7/TH-7 is closed (ticket done): start a new discussion once it is reopened");
  }
  await expect(comments.reopenThread("t")).rejects.toThrow("T-7/TH-7 was closed (ticket done); start a new discussion");
  expect(store.batch).not.toHaveBeenCalled();
});

function evidenceFixture() {
  const fixtureData = fixture();
  const { owner, store } = fixtureData;
  Object.assign(owner, { threadId: "t" });
  const read = store.read.getMockImplementation()!;
  const state = { revision: 8, epoch: "boot", changeDuringLookup: false };
  store.read.mockImplementation(async request => {
    const base = await read(request);
    if (request.table === "comment_entry_recipients" && state.changeDuringLookup) {
      state.changeDuringLookup = false;
      state.revision++;
    }
    const rows = request.table === "comment_entry_recipients"
      ? [{ id: "target", entry_id: "entry", project_id: "p", kind: "agent" }]
      : request.table === "comment_entries" && request.filter?.some(f => f.col === "id")
        ? [{ id: "entry", thread_id: "t" }] : base.rows;
    return { ...base, rows, revision: state.revision, bootEpoch: state.epoch };
  });
  const evidence = { state: "accepted_by_bus" as const, provider_id: "lens.nexus", message_id: "m" };
  return { ...fixtureData, state, evidence };
}

it.each(["read", "commit"])("keeps original delivery evidence across an intervening write during %s", async phase => {
  const { state, store, comments, evidence } = evidenceFixture();
  if (phase === "read") state.changeDuringLookup = true;
  else store.batch.mockImplementationOnce(async () => {
    state.revision++;
    throw new LensStoreError("stale_revision", "stale");
  });
  const result = comments.recordReceipt("target", evidence);
  evidence.message_id = "other";
  await expect(result).resolves.toMatchObject({ message_id: "m", state: "accepted_by_bus" });
  expect(store.batch).toHaveBeenCalledTimes(phase === "read" ? 1 : 2);
  expect(store.batch.mock.calls.at(-1)![0]).toMatchObject({ expectedRevision: 9,
    operations: expect.arrayContaining([expect.objectContaining({ row: expect.objectContaining({ message_id: "m" }) })]) });
});

it.each(["stale_revision", "conflict", "unknown", "restart"])("bounds receipt recovery on %s", async kind => {
  const { state, store, comments, evidence } = evidenceFixture();
  store.batch.mockImplementation(async () => {
    if (kind === "restart") state.epoch = "new";
    throw new LensStoreError(kind === "restart" ? "stale_revision" : kind, "failed");
  });
  await expect(comments.recordReceipt("target", evidence)).rejects.toThrow();
  expect(store.batch).toHaveBeenCalledTimes(kind === "stale_revision" ? 25 : 1);
});

describe("discussion subscriptions", () => {
  const page = { gap: false, bootEpoch: "boot", currentRevision: 8, nextSeq: 14, events: [] };
  const waiting = () => new Promise(() => {});
  it("refreshes only the matching mounted subject after a local commit while changes hang", async () => {
    const { comments, store, owner, resolve } = fixture();
    resolve.mockImplementation(async request => request.operation === "comments.threads_list" && request.key === "b"
      ? { ...owner, key: "b", subject: "board-task-b" } : owner);
    store.changes.mockImplementation(waiting);
    const here = vi.fn(), elsewhere = vi.fn();
    const stop = comments.subscribeSubject(task, here);
    const leave = comments.subscribeSubject({ ...task, taskId: "b" }, elsewhere);
    await vi.waitFor(() => expect(store.changes).toHaveBeenCalledTimes(2));
    here.mockClear();
    elsewhere.mockClear();
    store.batch.mockRejectedValueOnce(new Error("offline"));
    await expect(comments.append("t", { kind: "note", body: "Note" })).rejects.toThrow("offline");
    expect(here).not.toHaveBeenCalled();
    await comments.append("t", { kind: "note", body: "Note" });
    expect(here.mock.calls).toEqual([[]]);
    stop();
    await comments.closeThread("t");
    expect(here).toHaveBeenCalledOnce();
    expect(elsewhere).not.toHaveBeenCalled();
    expect(store.changes).toHaveBeenCalledTimes(2);
    leave();
  });
  it("refreshes during change feed backoff and keeps the remote retry alive", async () => {
    vi.useFakeTimers();
    try {
      const { comments, store } = fixture();
      store.changes.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(page).mockImplementation(waiting);
      const invalidate = vi.fn();
      const stop = comments.subscribeSubject(task, invalidate);
      await vi.advanceTimersByTimeAsync(0);
      invalidate.mockClear();
      await comments.append("t", { kind: "note", body: "Working locally" });
      expect(invalidate).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(2000);
      expect(store.changes.mock.calls.map(([request]) => request.waitMs)).toEqual([5000, 0, 5000]);
      expect(invalidate).toHaveBeenCalledTimes(2);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });
  it("isolates a broken listener from the committed write and its other subscribers", async () => {
    const { comments, store } = fixture();
    store.changes.mockImplementation(waiting);
    const broken = vi.fn(() => { throw new Error("listener failed"); });
    const invalidate = vi.fn();
    const stop = comments.subscribeSubject(task, broken);
    const leave = comments.subscribeSubject(task, invalidate);
    await vi.waitFor(() => expect(store.changes).toHaveBeenCalledTimes(2));
    await expect(comments.append("t", { kind: "note", body: "Saved" })).resolves.toMatchObject({ body: "Saved" });
    expect(store.batch).toHaveBeenCalledOnce();
    expect(broken).toHaveBeenCalledTimes(2);
    expect(invalidate).toHaveBeenCalledTimes(2);
    stop();
    leave();
  });
  it("rechecks the reader's own authorization on local writes without failing the writer", async () => {
    const { comments, store, owner, resolve } = fixture();
    const reader = { ...owner, assertCurrent: vi.fn(async () => {}) };
    resolve.mockImplementation(async request => request.operation === "comments.threads_list" ? reader : owner);
    store.changes.mockImplementation(waiting);
    const invalidate = vi.fn();
    const stop = comments.subscribeSubject(task, invalidate);
    await vi.waitFor(() => expect(store.changes).toHaveBeenCalledOnce());
    reader.assertCurrent.mockRejectedValue(new LensStoreError("forbidden", "revoked"));
    reader.assertCurrent.mockClear();
    await expect(comments.append("t", { kind: "note", body: "Saved" })).resolves.toMatchObject({ body: "Saved" });
    expect(reader.assertCurrent).toHaveBeenCalledOnce();
    expect(invalidate).toHaveBeenCalledOnce();
    stop();
  });
  it.each(["unmount", "replacement"])("drops a local notification still awaiting authority after %s", async reason => {
    const { comments, store, owner, resolve, source } = fixture();
    const reader = { ...owner, assertCurrent: vi.fn(async () => {}) };
    resolve.mockImplementation(async request => request.operation === "comments.threads_list" ? reader : owner);
    store.changes.mockImplementation(waiting);
    const invalidate = vi.fn();
    const stop = comments.subscribeSubject(task, invalidate);
    await vi.waitFor(() => expect(store.changes).toHaveBeenCalledOnce());
    let done!: () => void;
    reader.assertCurrent.mockImplementationOnce(() => new Promise<void>(resolve => { done = resolve; }));
    await comments.append("t", { kind: "note", body: "Saved" });
    if (reason === "unmount") stop();
    else source.generation.mockReturnValue(2);
    done();
    await Promise.resolve();
    expect(invalidate).toHaveBeenCalledOnce();
    stop();
  });
  it.each([{ gap: true }, { bootEpoch: "replacement" }, { currentRevision: 9 }])(
    "advances through unrelated writes and refreshes the authorized head after %o", async change => {
      const { comments, store, resolve } = fixture();
      store.changes.mockResolvedValueOnce(page).mockResolvedValueOnce({ ...page, ...change }).mockImplementation(waiting);
      const invalidate = vi.fn();
      const stop = comments.subscribeSubject(task, invalidate);
      await vi.waitFor(() => expect(store.changes).toHaveBeenCalledTimes(3));
      stop();
      expect(store.read.mock.calls[0][0]).toMatchObject({ subject: "board-task-a", limit: 1,
        filter: expect.arrayContaining([{ col: "subject_key", op: "eq", value: "a" }]) });
      expect(store.changes.mock.calls[1][0]).toEqual({ subject: "board-task-a", afterSeq: 14,
        expectedBootEpoch: "boot", waitMs: 5000 });
      expect(resolve).toHaveBeenCalledTimes(2);
      expect(invalidate.mock.calls).toEqual([[], []]);
    });
  it.each(["unmount", "replacement"])("ignores a late answer after %s", async reason => {
    const { comments, store, source } = fixture();
    let finish!: () => void;
    store.changes.mockImplementation(() => new Promise(resolve => {
      finish = () => resolve({ ...page, gap: true });
    }));
    const invalidate = vi.fn();
    const stop = comments.subscribeSubject(task, invalidate);
    await vi.waitFor(() => expect(store.changes).toHaveBeenCalledOnce());
    if (reason === "unmount") stop();
    else source.generation.mockReturnValue(2);
    finish();
    await new Promise(resolve => setTimeout(resolve, 0));
    stop();
    expect(invalidate).toHaveBeenCalledOnce();
    expect(store.read).toHaveBeenCalledOnce();
  });
  it("confirms recovery without waiting another poll and resumes from a fresh head", async () => {
    vi.useFakeTimers();
    try {
      const { comments, store } = fixture();
      store.changes.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(page).mockImplementation(waiting);
      const invalidate = vi.fn();
      const stop = comments.subscribeSubject(task, invalidate);
      await vi.advanceTimersByTimeAsync(2000);
      expect(store.changes.mock.calls.map(([request]) => request.waitMs)).toEqual([5000, 0, 5000]);
      expect(store.read).toHaveBeenCalledTimes(3);
      expect(invalidate).toHaveBeenCalledTimes(3);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });
  it("backs off during disconnection and refuses a revoked owner on retry", async () => {
    vi.useFakeTimers();
    try {
      const { comments, store, resolve } = fixture();
      store.changes.mockRejectedValue(new Error("offline"));
      const invalidate = vi.fn();
      const stop = comments.subscribeSubject(task, invalidate);
      await vi.advanceTimersByTimeAsync(2000);
      expect(store.changes).toHaveBeenCalledTimes(2);
      expect(invalidate).toHaveBeenCalledTimes(2);
      resolve.mockRejectedValueOnce(new LensStoreError("forbidden", "revoked"));
      await vi.advanceTimersByTimeAsync(60000);
      expect(resolve).toHaveBeenCalledTimes(3);
      expect(store.read).toHaveBeenCalledTimes(2);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

it("refuses writes on detached file history before reading the discussion", async () => {
  const { source, owner, store } = fixture();
  const commands = threadCommands(store, { source, resolve: async () => ({
    ...owner, kind: "file", key: "file_" + "c".repeat(32), detached: true,
  }) });
  await expect(commands.append("t", { kind: "note", body: "Later" })).rejects.toMatchObject({ kind: "forbidden" });
  expect(store.read).not.toHaveBeenCalled();
  expect(store.batch).not.toHaveBeenCalled();
});

it("binds the unsent list to a current Files identity before reading", async () => {
  const { store, owner, source } = fixture();
  const key = "file_" + "a".repeat(32);
  const resolve = vi.fn(async (_request: ThreadRequest) => ({
    ...owner, kind: "file" as const, key, path: "/page.md", subject: "file:" + key,
  }));
  const commands = threadCommands(store, { source, resolve });
  await expect(commands.listFileUnsent("/page.md")).rejects.toThrow();
  expect(resolve).not.toHaveBeenCalled();
  await expect(commands.listFileUnsent("file_" + "b".repeat(32))).rejects.toMatchObject({ kind: "conflict" });
  expect(store.read).not.toHaveBeenCalled();
  store.read.mockResolvedValueOnce({ revision: 8, bootEpoch: "boot", seq: 12, elapsedMs: 0, truncated: false, rows: [] });
  await expect(commands.listFileUnsent(key)).resolves.toEqual({ path: "/page.md", items: [] });
  expect(resolve).toHaveBeenLastCalledWith({ operation: "comments.file_unsent_list", fileId: key });
});

it.each(["committed", "wrong subject", "wrong revision", "wrong rows", "missing", "refused"])(
  "recovers only the exact append receipt without sending twice (%s)", async state => {
    const { comments, store, owner } = fixture();
    const error = new LensStoreError(state === "refused" ? "forbidden" : "internal_error", "no reply");
    store.batch.mockRejectedValueOnce(error);
    store.receipt.mockImplementation(async mutationId => ({
      found: state !== "missing", bootEpoch: "boot",
      receipt: { subject: state === "wrong subject" ? "other" : owner.subject, mutationId,
        seq: 13, committedAtMs: 1000, revision: state === "wrong revision" ? 8 : 9,
        intentDigest: "digest", result: { operationChanges: [state === "wrong rows" ? 0 : 1] } },
    }));
    const answer = comments.append("t", { kind: "note", body: "once" });
    if (state === "committed") await expect(answer).resolves.toMatchObject({ body: "once", ref: "TH-7#1" });
    else await expect(answer).rejects.toBe(error);
    expect(store.batch).toHaveBeenCalledOnce();
    if (state === "refused") expect(store.receipt).not.toHaveBeenCalled();
    else expect(store.receipt).toHaveBeenCalledWith(store.batch.mock.calls[0][0].mutationId);
  });

it("reallocates a sibling only after the competing append has committed", async () => {
  const { comments, store } = fixture();
  const initial = store.read.getMockImplementation()!;
  let revision = 8;
  const entries = [{ id: "root", thread_id: "t", number: 1, address: "TH-7:001",
    kind: "note", author_type: "user", author_id: "user", author_label: "User", source: "local_user",
    relay_provider_id: null, relay_message_id: null, body: "Root", created_at: 1, metadata_json: null,
    reply_to_entry_id: null, reply_capability_id: null }];
  store.read.mockImplementation(async request => {
    const page = await initial(request);
    const address = request.filter?.find(f => f.col === "address");
    const matches = entries.filter(row => !address || (address.op === "eq" ? row.address === address.value
      : row.address.startsWith(String(address.value).slice(0, -1))));
    return { ...page, revision, rows: request.table === "comment_entries" ? matches.slice(-1) : page.rows };
  });
  store.batch.mockImplementation(async request => {
    if (request.expectedRevision !== revision) throw new LensStoreError("stale_revision", "changed");
    entries.push({ ...entries[0], ...request.operations[0].row });
    revision++;
  });
  const append = (body: string) => comments.append("t", { kind: "note", body, parent_address: "TH-7:001" });
  await Promise.all([append("first"), append("second")]);
  expect(entries.map(e => e.address)).toEqual(["TH-7:001", "TH-7:001:001", "TH-7:001:002"]);
  expect(entries.map(e => e.number)).toEqual([1, 2, 3]);
  expect(store.batch).toHaveBeenCalledTimes(3);
  await expect(comments.append("t", { kind: "note", body: "next", parent_address: "TH-7:001:002" }))
    .resolves.toMatchObject({ address: "TH-7:001:002:001", number: 4 });
});
