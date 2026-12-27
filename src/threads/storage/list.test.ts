import { describe, expect, it, vi } from "vitest";
import { childAddress } from "../entryAddress";
import { fileUnsent, threadsList } from "./list";
import type { LensReadRequest, LensRow, LensStoreTransport } from "./transport";

const owner = { subject: "board:task:a", kind: "task", key: "a", projectId: "p", subjectRef: "T-2" } as const;
const task = { kind: "task", taskId: "a", v: 1 };
const identity = { project_id: "p", kind: "agent", source: "local", target_id: "writer" };
const lastSent = { recipient: identity, label: "Writer", sent_at: 3000 };
function header(ref: number, descriptor: unknown = task, key = "a", project: string | null = "p") {
  return {
    id: "thread" + ref, ref_number: ref, subject_kind: (descriptor as { kind: string }).kind,
    subject_version: 1, subject_key: key, subject_json: JSON.stringify(descriptor), project_id: project,
    title: null, state: "open", created_at: 10.25, closed_at: null,
  };
}
function entry(number: number): LensRow {
  return {
    thread_id: "thread8", address: childAddress("TH-8", number), number, id: "e" + number, kind: "reply", source: "relay", relay_provider_id: "lens.thread-script",
    relay_message_id: "e" + number, author_type: "agent", author_id: "writer", author_label: "Writer " + number,
    body: "reply", created_at: number, metadata_json: null, reply_to_entry_id: null, reply_capability_id: null,
  };
}

// Fixtures are stored in the requested order. Match the actual predicates.
function fixture(tables: Record<string, LensRow[]>, change?: (request: LensReadRequest) => object) {
  const read = vi.fn<LensStoreTransport["read"]>(async request => {
    const { table, filter, limit = 2000, offset = 0 } = request;
    const rows = (tables[table] ?? []).filter(row => filter?.every(({ col, op, value }) => {
      switch (op) {
        case "eq": return row[col] === value;
        case "ne": return row[col] !== value;
        case "lt": return Number(row[col]) < Number(value);
        case "is_null": return row[col] === null;
        case "is_not_null": return row[col] !== null;
        case "in": return Array.isArray(value) && value.includes(row[col]);
        default: throw new Error("Unexpected predicate");
      }
    }));
    return { rows: rows.slice(offset, offset + limit), truncated: rows.length > offset + limit,
      revision: 4, seq: 9, bootEpoch: "b", elapsedMs: 0, ...change?.(request) };
  });
  return { read, batch: vi.fn(), receipt: vi.fn(), changes: vi.fn() };
}

describe("comments.threads_list for an authorized subject", () => {
  it("skips removed pins and continues paging by thread reference", async () => {
    const fileId = "file_" + "a".repeat(32);
    const pin = { kind: "file_mark", fileId, v: 1, version: 2, contentHash: "a".repeat(64),
      page: 1, rect: [0, 0, 1, 1], key: null, quote: null } as const;
    const scope = { kind: pin.kind, subject: "file:" + fileId, key: fileId, path: "/page.pdf", projectId: "p", subjectRef: null };
    const store = fixture({
      comment_threads: [3, 2, 1].map(number => header(number, { ...pin, number }, fileId)),
      review_marks: [3, 2, 1].map(mark_number => ({ thread_id: "thread" + mark_number, file_id: fileId,
        version_number: 2, mark_number, hidden: mark_number === 3 ? 1 : 0 })),
      review_versions: [{ file_id: fileId, version_number: 2, fingerprint: pin.contentHash }],
    });
    const first = await threadsList(store, scope, { thread_limit: 2, entry_limit: 1 });
    expect(first).toMatchObject({ threads_before: 2, threads: [{ thread: { ref: "TH-2", subject: { path: scope.path } } }] });
    const next = await threadsList(store, scope, { threads_before: first.threads_before });
    expect(next.threads.map(page => page.thread.ref)).toEqual(["TH-1"]);
  });
  it("tracks the task across projects but filters by the immutable stored project on request", async () => {
    const store = fixture({ comment_threads: [
      header(9, task, "a", "q"), header(8), header(7, task, "a", null), header(6, { ...task, taskId: "b" }, "b"),
    ] });
    const moved = { ...owner, projectId: "q" };
    const projects = async (project_id?: string) =>
      (await threadsList(store, moved, { project_id })).threads.map(page => page.thread.project_id);
    expect(await projects()).toEqual(["q", "p", null]);
    expect(await projects("p")).toEqual(["p"]);
    expect(await projects("q")).toEqual(["q"]);
  });
  it("pages by descending reference and honors an explicit project filter on every page", async () => {
    const store = fixture({ comment_threads: [header(10, task, "a", "other"), header(8), header(6), header(3)],
      comment_entries: [entry(3), entry(2), entry(1)] });
    const scope = { ...owner, subjectClosed: "T-2 is done", lastSent };
    const result = await threadsList(store, scope, { project_id: "p", thread_limit: 2, entry_limit: 1 });
    expect(store.read.mock.calls[0][0]).toMatchObject({ limit: 2, orderBy: [{ col: "ref_number", dir: "desc" }] });
    expect(result).toMatchObject({ revision: 4, threads_before: 6, last_sent: lastSent, subject_closed: "T-2 is done",
      threads: [{ thread: { ref: "TH-8", entry_count: 3 }, entries: [{ ref: "TH-8#3", address: "TH-8:003" }], entries_before: 3,
        recipients: null, repliers: null }, { thread: { ref: "TH-6" }, entries: [], entries_before: null }] });
    expect(result.threads[0]).not.toHaveProperty("subject");
    const older = await threadsList(store, scope, { project_id: "p", threads_before: result.threads_before });
    expect(older).toMatchObject({ threads_before: null, last_sent: null, threads: [{ thread: { ref: "TH-3" } }] });
    expect(store.read.mock.calls.every(([r]) => r.subject === scope.subject)).toBe(true);
  });
  it("retains removed recipients and the newest replier per source even outside the visible page", async () => {
    const store = fixture({ comment_threads: [header(8)], comment_entries: [entry(3), entry(2), { ...entry(1), relay_provider_id: "bus" }],
      comment_thread_recipients: [{ id: "r", thread_id: "thread8", ...identity, added_at: 1, removed_at: 2 }] });
    const { threads: [page] } = await threadsList(store, owner, { entry_limit: 2 });
    expect(page.entries.map(e => e.number)).toEqual([2, 3]);
    expect(page.entries_before).toBe(2);
    expect(page.recipients).toEqual([{ id: "r", thread_id: "thread8", recipient: identity, added_at: 1000, removed_at: 2000 }]);
    expect(page.repliers).toMatchObject([{ source: "local_script", author_label: "Writer 3", last_reply_at: 3000 },
      { source: "relay", author_label: "Writer 1" }]);
  });
  it("reads a decision without widening the filter to tasks with the same key", async () => {
    const store = fixture({ comment_threads: [header(8), header(7, { kind: "decision", decisionId: "a", v: 1 })] });
    const { threads } = await threadsList(store, { ...owner, kind: "decision", subjectRef: "D-4" });
    expect(threads).toMatchObject([{ thread: { ref: "TH-7", subject_ref: "D-4" } }]);
  });
  it("projects a moved file anchor and its change reference for an unscoped file", async () => {
    const fileId = "file_" + "a".repeat(32);
    const file = { kind: "file", fileId, v: 1, startLine: 2, endLine: 3, block: "paragraph", anchor: "Text" };
    const store = fixture({ comment_threads: [header(8, file, fileId), header(6, file, fileId, null)],
      file_comment_anchors: [{ thread_id: "thread6", file_id: fileId, start_line: 4, end_line: 5, state: "edited", change_id: "c", updated_at: 2 }],
      file_change_log: [{ id: "c", file_id: fileId, ref_number: 3 }] });
    const result = await threadsList(store, {
      subject: "file:" + fileId, kind: "file", key: fileId, path: "/renamed.md", projectId: null, subjectRef: null,
    });
    expect(result.threads).toMatchObject([{ thread: { ref: "TH-6", subject: { fileId, path: "/renamed.md" }, file_anchor: {
      start_line: 4, end_line: 5, change_id: "c", change_ref: "FC-3", state: "edited", updated_at: 2000,
    } } }]);
  });
  it("keeps the prior discussion off a replacement file at the old location", async () => {
    const oldId = "file_" + "a".repeat(32);
    const fileId = "file_" + "b".repeat(32);
    const file = { kind: "file", fileId: oldId, v: 1, startLine: 1, endLine: 1, block: "paragraph", anchor: "Text" };
    const store = fixture({ comment_threads: [header(1, file, oldId, null)] });
    const result = await threadsList(store, {
      subject: "file:" + fileId, kind: "file", key: fileId, path: "/d.md", projectId: null, subjectRef: null, lastSent: null,
    });
    expect(result.threads).toEqual([]);
    expect(store.read).toHaveBeenCalledTimes(1);
  });
  it("keeps the subject page when other discussions advance the global cursor", async () => {
    let seq = 9;
    const store = fixture({ comment_threads: [header(8)], comment_entries: [entry(1)] }, () => ({ seq: seq++ }));
    const page = await threadsList(store, owner);
    expect(page.threads[0].entries[0].body).toBe("reply");
    expect(page.revision).toBe(4);
  });
  it.each([{ revision: 5 }, { bootEpoch: "new" }])("fails on mixed snapshots %j", async patch => {
    const store = fixture({ comment_threads: [header(8)] }, r => r.table === "comment_thread_recipients" ? patch : {});
    await expect(threadsList(store, owner)).rejects.toMatchObject({ kind: "conflict" });
  });
  it.each([{ entry_limit: 101 }, { thread_limit: 51 }, { thread_limit: 0 }, { threads_before: 1.5 }, { threads_before: -1 }])(
    "refuses invalid pagination %j before any request", async options => {
      const store = fixture({});
      await expect(threadsList(store, owner, options)).rejects.toThrow();
      expect(store.read).not.toHaveBeenCalled();
    });
  it("refuses a truncated short index", async () => {
    const store = fixture({ comment_threads: [header(8)] }, () => ({ truncated: true }));
    await expect(threadsList(store, owner)).rejects.toMatchObject({ kind: "invalid_response" });
    expect(store.read).toHaveBeenCalledTimes(1);
  });
});

it("returns the newest accepted snapshot as a suggestion on the first page only", async () => {
  const store = fixture({
    comment_entry_receipts: [{ state: "accepted_by_bus", entry_recipient_id: "s", recorded_at: 3 }],
    comment_entry_recipients: [{ id: "s", ...identity, label: "Writer" }],
  });
  expect((await threadsList(store, owner)).last_sent).toEqual(lastSent);
  expect((await threadsList(store, owner, {threads_before: 4})).last_sent).toBeNull();
});

describe("comments.file_unsent_list", () => {
  const fileId = "file_" + "a".repeat(32);
  const file = { kind: "file", fileId, v: 1, startLine: 2, endLine: 3, block: "paragraph", anchor: "Text" };
  const scope = { kind: "file", subject: "file:" + fileId, key: fileId, path: "/page.md", projectId: "p", subjectRef: null } as const;
  const note = (thread: number, n = 1) => ({ ...entry(n), source: "local_user", kind: "note", author_type: "user",
    thread_id: "thread" + thread, address: childAddress("TH-" + thread, n), id: thread + "-" + n, relay_provider_id: null, relay_message_id: null });
  const threads = (n: number) => Array.from({ length: n }, (_, i) => header(i + 1, file, fileId));

  it("loads ten discussions together, omitting closed and other-project threads and relay bodies", async () => {
    const store = fixture({
      comment_threads: [...threads(10), { ...header(11, file, fileId), state: "closed", closed_at: 1 }, header(12, file, fileId, "q")],
      comment_entries: [...Array.from({ length: 12 }, (_, i) => note(i + 1)), entry(2)],
    });
    const { items } = await fileUnsent(store, scope);
    expect(items).toHaveLength(10);
    expect(items.find(item => item.thread.id === "thread8")?.thread.entry_count).toBe(2);
    expect(store.read.mock.calls.map(([r]) => r.table)).toEqual([
      "comment_threads", "comment_entries", "comment_entries", "comment_entry_recipients", "comment_entry_attachments", "file_comment_anchors",
    ]);
    expect(store.read.mock.calls[1][0].columns).not.toContain("body");
    expect(store.read.mock.calls[2][0].filter![0].value).not.toContain("e2");
  });

  it("never offers a previously accepted note after a later failure, even when superseded", async () => {
    const store = fixture({
      comment_threads: threads(1), comment_entries: [note(1), note(1, 2)],
      comment_entry_recipients: [{ id: "r", entry_id: "1-1", ...identity, origin: "thread", admitted_at: 1, label: null,
        thread_recipient_id: "recipient", mention_ordinal: null, link_id: null, agent_id: null, session_id: null }],
      comment_superseded_snapshots: [{ entry_recipient_id: "r" }],
      comment_entry_receipts: ["accepted_by_bus", "failed"].map((state, i) => ({ entry_recipient_id: "r", number: i + 1,
        id: "receipt" + i, provider_id: "bus", message_id: "msg", detail: "", recorded_at: 2, state })),
    });
    expect((await fileUnsent(store, scope, 1)).items.map(item => item.entry.id)).toEqual(["1-2"]);
  });

  it("merges the oldest notes across thread pages and loads earlier entries on long discussions", async () => {
    const store = fixture({ comment_threads: threads(51),
      comment_entries: [{ ...note(51), created_at: 0 }, ...Array.from({ length: 101 }, (_, i) => note(1, i + 1))] });
    const { items } = await fileUnsent(store, scope, 101);
    expect(items).toHaveLength(101);
    expect(items[0].entry.id).toBe("51-1");
    expect(items[100].entry.id).toBe("1-100");
    expect(items[100].thread.entry_count).toBe(101);
  });

  it("rejects a changed snapshot or invalid bound", async () => {
    const store = fixture({ comment_threads: threads(1) }, r => r.table === "comment_entries" ? { revision: 7 } : {});
    await expect(fileUnsent(store, scope, 201)).rejects.toMatchObject({ kind: "invalid_params" });
    expect(store.read).not.toHaveBeenCalled();
    await expect(fileUnsent(store, scope)).rejects.toMatchObject({ kind: "conflict" });
  });
});
