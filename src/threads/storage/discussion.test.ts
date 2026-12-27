import { describe, expect, it, vi } from "vitest";
import { childAddress } from "../entryAddress";
import { readDiscussion } from "./discussion";
import { prepareAppend } from "./mutations";
import type { LensRow, LensStoreTransport } from "./transport";

const task = { kind: "task", v: 1, taskId: "a" };
const scope = { subject: "ticket-a", kind: "task", key: "a", projectId: "p", subjectRef: "T-9" } as const;
const row = { id: "t", subject_kind: "task", subject_version: 1, subject_key: "a", subject_json: JSON.stringify(task),
  ref_number: 7, project_id: "p", title: null, state: "open", closed_at: null, created_at: 10.25 };
function fixture(header: LensRow = row) {
  const read = vi.fn<LensStoreTransport["read"]>(async ({ table }) => ({
    revision: 8, seq: 12, elapsedMs: 0, bootEpoch: "boot", truncated: false,
    rows: table === "comment_threads" ? [header] : [],
  }));
  return { read, batch: vi.fn(), changes: vi.fn(), receipt: vi.fn() };
}
describe("reading an authorized discussion", () => {
  it("binds a ticket page and the subsequent note to the same revision", async () => {
    const store = fixture();
    const current = await readDiscussion(store, scope, "t");
    expect(current).toMatchObject({ subject: "ticket-a", revision: 8, entries: [], entries_before: null,
      thread: { ref: "TH-7", subject: task, subject_ref: "T-9", created_at: 10250, entry_count: 0 } });
    await prepareAppend(store, current, { thread_id: "t", kind: "note", body: "Hello" }, { mutationId: "m", nowMs: 50000, address: "TH-7:001" })();
    expect(store.batch.mock.calls[0][0]).toMatchObject({ subject: scope.subject, expectedRevision: 8,
      operations: [{ row: { number: 1, thread_id: "t" } }] });
  });
  it("preserves the project captured before a task move unless explicitly filtered out", async () => {
    const moved = { ...scope, projectId: "q" };
    const store = fixture();
    const current = await readDiscussion(store, moved, "t");
    expect(current.thread.project_id).toBe("p");
    expect(store.read.mock.calls[0][0].filter?.some(field => field.col === "project_id")).toBe(false);
    await expect(readDiscussion(store, moved, "t", 1, "q")).rejects.toThrow();
    expect((await readDiscussion(store, moved, "t", 1, "p")).thread.project_id).toBe("p");
  });
  it.each([{ project_id: 3 }, { project_id: "" }, { subject_key: "b" }, { subject_version: 2 },
    { subject_json: JSON.stringify({ ...task, taskId: "b" }) }, { id: "other" }])("stops before reading entries for %j", async patch => {
    const store = fixture({ ...row, ...patch });
    await expect(readDiscussion(store, scope, "t")).rejects.toThrow();
    expect(store.read).toHaveBeenCalledTimes(1);
  });
  it("preserves the owner closure for a closed discussion", async () => {
    const store = fixture({ ...row, state: "closed", closed_at: 30 });
    const read = store.read.getMockImplementation()!;
    store.read.mockImplementation(async request => request.table === "comment_thread_closures" ?
      { ...await read(request), rows: [{ thread_id: "t", subject_kind: "task", subject_key: "a", reason: "ticket done" }] }
      : read(request));
    expect((await readDiscussion(store, scope, "t")).thread).toMatchObject({ closed_at: 30000, closed_reason: "ticket done" });
  });
  it("refuses a new epoch between header and entries", async () => {
    const store = fixture();
    const read = store.read.getMockImplementation()!;
    store.read.mockImplementationOnce(async request => ({ ...await read(request), bootEpoch: "old" }));
    await expect(readDiscussion(store, scope, "t")).rejects.toMatchObject({ kind: "conflict" });
  });
});

it("uses the newest file entry number even when earlier pages are omitted", async () => {
  const file = { kind: "file", fileId: "file_" + "a".repeat(32), v: 1, path: "/docs/plan.md", block: "paragraph", startLine: 2, endLine: 2, anchor: "Plan" };
  const store = fixture({ ...row, subject_kind: "file", subject_key: file.fileId, subject_json: JSON.stringify(file) });
  const read = store.read.getMockImplementation()!;
  store.read.mockImplementation(async request => request.table === "comment_entries" ?
    { ...await read(request), truncated: true, rows: Array.from({ length: 50 }, (_, index) => ({
      id: "e" + index, thread_id: "t", address: childAddress("TH-7", 63 - index), number: 63 - index, kind: "note", author_type: "user", author_id: "u",
      author_label: "User", source: "local_user", relay_provider_id: null, relay_message_id: null, body: "Text",
      created_at: 11, metadata_json: null, reply_to_entry_id: null, reply_capability_id: null,
    })) } : read(request));
  const current = await readDiscussion(store, { ...scope, subject: "file-plan", kind: "file",
    key: file.fileId, path: file.path, subjectRef: null }, "t");
  expect(current.thread).toMatchObject({ entry_count: 63, subject: file, subject_ref: null });
  expect(current.entries_before).toBe(14);
  expect(current.entries[0].ref).toBe("TH-7#14");
  expect(current.entries[0].address).toBe("TH-7:00e");
});

it("projects an authorized detached capture without a live path", async () => {
  const fileId = "file_" + "b".repeat(32);
  const file = { kind: "file", v: 1, fileId, block: "paragraph", startLine: 1, endLine: 1, anchor: "Earlier" };
  const store = fixture({ ...row, subject_kind: "file", subject_key: fileId, subject_json: JSON.stringify(file) });
  const owner = { ...scope, kind: "file" as const, key: fileId, subjectRef: null, detached: true };
  expect((await readDiscussion(store, owner, "t")).thread.subject).toEqual(file);
  await expect(readDiscussion(store, owner, "t", 1, "q")).rejects.toThrow(/project/);
});

describe("stored review discussions", () => {
  const fileId = "file_" + "f".repeat(32);
  const owner = { ...scope, kind: "file_mark", subject: "file:" + fileId, key: fileId,
    path: "C:\\Docs\\moved.pdf", subjectRef: null } as const;
  const mark = { kind: "file_mark", v: 1, fileId, number: 3, version: 2, contentHash: "a".repeat(64),
    page: 1, rect: [0, 0.2, 0.4, 0.8], key: null, quote: "A sentence" };
  function stored(patch: LensRow = {}, pin: LensRow = {}, version: LensRow = {}) {
    const store = fixture({ ...row, subject_kind: owner.kind, subject_key: fileId, subject_json: JSON.stringify({ ...mark, ...patch }) });
    const read = store.read.getMockImplementation()!;
    store.read.mockImplementation(async request => {
      const page = await read(request);
      if (request.table === "review_marks") page.rows = [{ thread_id: "t", file_id: fileId, mark_number: 3,
        version_number: 2, hidden: 0, ...pin }];
      if (request.table === "review_versions") page.rows = [{ file_id: fileId, version_number: 2, fingerprint: mark.contentHash, ...version }];
      return page;
    });
    return store;
  }
  it("takes the current path only from Files and omits it for detached history", async () => {
    const store = stored({ path: "/stale" });
    expect((await readDiscussion(store, owner, "t")).thread.subject).toEqual({ ...mark, path: owner.path });
    expect((await readDiscussion(store, { ...owner, detached: true }, "t")).thread.subject).toEqual(mark);
  });
  it.each(["history", "receipt"] as const)("keeps a removed note available for %s", async purpose => {
    const store = stored({}, { hidden: 1 });
    expect((await readDiscussion(store, owner, "t", 1, undefined, purpose)).thread.id).toBe("t");
  });
  it("hides removed marks before reading their discussion", async () => {
    const store = stored({}, { hidden: 1 });
    await expect(readDiscussion(store, owner, "t")).rejects.toMatchObject({ kind: "not_found" });
    expect(store.read.mock.calls.map(([request]) => request.table)).toEqual(["comment_threads", "review_marks"]);
  });
  it.each([
    [{ fileId: "file_" + "0".repeat(32) }, {}, {}], [{ page: 0 }, {}, {}], [{ rect: [0.5, 0, 1, 1] }, {}, {}],
    [{ key: "" }, {}, {}], [{ quote: 2 }, {}, {}], [{}, { thread_id: "foreign" }, {}], [{}, { mark_number: 4 }, {}],
    [{}, { version_number: 3 }, {}], [{}, {}, { fingerprint: "b".repeat(64) }],
  ])("rejects mismatched review data %j %j %j", async (patch, pin, version) => {
    const store = stored(patch, pin, version);
    await expect(readDiscussion(store, owner, "t")).rejects.toMatchObject({ kind: "invalid_response" });
    expect(store.read.mock.calls.some(([request]) => request.table === "comment_entries")).toBe(false);
  });
});
