import { describe, expect, it, vi } from "vitest";
import { prepareOpen } from "./open";
import type { LensStoreTransport } from "./transport";

const owner = { subject: "tickets:a", kind: "task", key: "a", projectId: "p", subjectRef: "T-2", closedReason: null, assertCurrent: async () => {} } as const;
const recipient = { project_id: "p", kind: "agent", source: "local", target_id: "reader" };
const args = { subject: { kind: "task", v: 1, taskId: "a" }, title: "Discuss", recipients: [recipient, recipient] };
const intent = { mutationId: "open-1", nowMs: 12345 };
function store(value?: number) {
  return {
    read: vi.fn<LensStoreTransport["read"]>().mockResolvedValue({ revision: 4, seq: 9, bootEpoch: "b", elapsedMs: 0,
      truncated: false, rows: value === undefined ? [] : [{ name: "thread", value }] }),
    batch: vi.fn(),
  };
}

describe("comments.thread_open", () => {
  it("creates the first reference, ticket discussion and unique addressees together", async () => {
    const db = store();
    const open = await prepareOpen(db, owner, args, intent);
    db.batch.mockRejectedValueOnce(new Error("lost ack")).mockResolvedValueOnce({});
    await expect(open()).rejects.toThrow("lost ack");
    const thread = await open();
    expect(thread).toMatchObject({ ref: "TH-1", subject_ref: "T-2", subject: args.subject, entry_count: 0, state: "open" });
    expect(db.batch.mock.calls[0]).toEqual(db.batch.mock.calls[1]);
    expect(db.batch.mock.calls[1][0]).toMatchObject({ subject: owner.subject, expectedRevision: 4, mutationId: "open-1",
      operation: "comments.thread_open", operations: [
        { table: "ref_counters", op: "insert", row: { name: "thread", value: 1 } },
        { table: "comment_threads", row: { id: thread.id, ref_number: 1, project_id: "p", created_at: 12.345 } },
        { table: "comment_thread_recipients", row: { thread_id: thread.id, ...recipient, removed_at: null } },
      ] });
  });
  it("guards the shared counter even when competing subjects have independent revisions", async () => {
    const db = store(15);
    const open = await prepareOpen(db, owner, args, intent);
    db.batch.mockRejectedValueOnce(new Error("counter moved"));
    await expect(open()).rejects.toThrow("counter moved");
    expect(db.batch).toHaveBeenCalledTimes(1);
    expect(db.batch.mock.calls[0][0].operations[0]).toEqual({ table: "ref_counters", op: "update", set: { value: 16 },
      filter: [{ col: "name", op: "eq", value: "thread" }, { col: "value", op: "eq", value: 15 }],
      expectChanges: { min: 1, max: 1 } });
  });
  it("rejects mismatched scope, terminal subjects and invalid inputs before reading", async () => {
    const db = store();
    for (const patch of [{ key: "b" }, { kind: "decision" as const }, { closedReason: "ticket done" }]) {
      await expect(prepareOpen(db, { ...owner, ...patch }, args, intent)).rejects.toThrow();
    }
    for (const patch of [{ title: "bad\ntitle" }, { expect_project_id: "other" }, { project_id: "fake" },
      { recipients: Array.from({ length: 33 }, (_, i) => ({ ...recipient, target_id: String(i) })) }]) {
      await expect(prepareOpen(db, owner, { ...args, ...patch }, intent)).rejects.toThrow();
    }
    expect(db.read).not.toHaveBeenCalled();
  });
});

describe("file discussions", () => {
  const subject = { kind: "file", fileId: "file_" + "a".repeat(32), v: 1, path: "/docs/a.md", startLine: 2, endLine: 2, block: "paragraph", anchor: "Intro\n" };
  const binding = { ref: { fileId: subject.fileId, projectId: "p", path: subject.path },
    operations: [{ table: "file_identities", op: "insert" as const, row: { file_id: subject.fileId } }] };
  const file = { ...owner, subject: "docs:a", key: subject.fileId, kind: "file", subjectRef: null,
    file: { page: false, bytes: new TextEncoder().encode("Header\r\nIntro") } } as const;
  it("seeds the verified file and places the anchor in the same transaction", async () => {
    const db = store();
    const open = await prepareOpen(db, file, { subject, title: "  Note  " }, intent, binding);
    const thread = await open();
    expect(thread.title).toBe("Note");
    expect(thread.file_anchor).toEqual({ start_line: 2, end_line: 2, state: "placed", change_id: null,
      change_ref: null, updated_at: intent.nowMs });
    expect(db.batch.mock.calls[0][0].operations.slice(3)).toMatchObject([
      { table: "file_comment_baselines", row: { file_id: subject.fileId, content: "Header\r\nIntro", size: 13,
        content_hash: expect.stringMatching(/^sha256:[0-9a-f]{64}$/) } },
      { table: "file_comment_anchors", row: { thread_id: thread.id, state: "placed", start_line: 2, end_line: 2 } },
    ]);
  });
  it("places the new selection against current bytes and moves prior anchors in the same write", async () => {
    const db = store();
    const page = { revision: 4, seq: 9, bootEpoch: "b", elapsedMs: 0, truncated: false };
    const prior = { ...subject, anchor: "Old", startLine: 1, endLine: 1 };
    db.read.mockResolvedValueOnce({ ...page, rows: [] })
      .mockResolvedValueOnce({ ...page, rows: [{ file_id: subject.fileId, content: "Old", content_hash: "previous" }] })
      .mockResolvedValueOnce({ ...page, rows: [{ id: "prior", ref_number: 5, subject_kind: "file",
        subject_key: subject.fileId, subject_json: JSON.stringify(prior) }] });
    const text = "Header\nIntro\nOld";
    const open = await prepareOpen(db, capture(text, false), { subject }, intent, binding);
    expect((await open()).file_anchor).toMatchObject({ state: "placed", start_line: 2 });
    expect(db.batch).toHaveBeenCalledTimes(1);
    expect(db.batch.mock.calls[0][0].operations).toEqual(expect.arrayContaining([
      expect.objectContaining({ table: "file_comment_baselines", op: "upsert", row: expect.objectContaining({ content: text }) }),
      expect.objectContaining({ table: "file_comment_anchors", rows: [expect.objectContaining({ thread_id: "prior", start_line: 3 })] }),
      expect.objectContaining({ table: "file_change_log" }),
    ]));
  });
  it("does not seed a changed file as the original capture", async () => {
    const db = store();
    const open = await prepareOpen(db, file, { subject: { ...subject, anchor: "Previous" } }, intent, binding);
    await open();
    expect(db.batch.mock.calls[0][0].operations.map((op: { table: string }) => op.table))
      .toEqual(["file_identities", "ref_counters", "comment_threads", "file_comment_anchors"]);
  });
  const capture = (text: string, page = true) => ({ ...file, file: { page, bytes: new TextEncoder().encode(text) } });
  it.each([false, true])("does not place a stale paragraph on unrelated text (saved baseline %s)", async saved => {
    const db = store();
    const text = "Header\nunrelated";
    if (saved) {
      const read = { revision: 4, seq: 9, bootEpoch: "b", elapsedMs: 0, truncated: false };
      db.read.mockResolvedValueOnce({ ...read, rows: [] }).mockResolvedValueOnce({ ...read,
        rows: [{ file_id: subject.fileId, content: text, content_hash: "sha256:" + "2".repeat(64) }] });
    }
    const open = await prepareOpen(db, capture(text, false), { subject }, intent, binding);
    const thread = await open();
    expect(thread.file_anchor).toMatchObject({ state: "drifted" });
    expect(db.batch.mock.calls[0][0].operations.at(-1)).toMatchObject({
      table: "file_comment_anchors", row: { thread_id: thread.id, state: "drifted" },
    });
  });
  it("relocates a delayed page highlight by its quote without changing the captured subject", async () => {
    const db = store();
    const original = { ...subject, anchor: "We **ship today**.", quote: "ship today" };
    const open = await prepareOpen(db, capture("# Release\n\n## Scope\n\nPlease ship today."), { subject: original }, intent, binding);
    const thread = await open();
    expect(thread.subject).toEqual(original);
    expect(thread.file_anchor).toMatchObject({ state: "placed", start_line: 5, end_line: 5 });
    expect(db.batch.mock.calls[0][0].operations.slice(3)).toMatchObject([
      { table: "file_comment_anchors", row: { thread_id: thread.id, start_line: 5, end_line: 5, state: "placed" } },
    ]);
  });
  it("keeps an ambiguous page selection drifted without seeding the changed file", async () => {
    const db = store();
    const original = { ...subject, startLine: 7, endLine: 7, anchor: "Move me" };
    const open = await prepareOpen(db, capture("# Release\n\nMove me\n\nMove me"), { subject: original }, intent, binding);
    const thread = await open();
    expect(thread.file_anchor).toMatchObject({ state: "drifted", start_line: 5, end_line: 5 });
    expect(db.batch.mock.calls[0][0].operations.slice(3)).toMatchObject([
      { table: "file_comment_anchors", row: { thread_id: thread.id, start_line: 5, end_line: 5, state: "drifted", drift_line: null } },
    ]);
  });
  const twins = "# First\n\n- Follow up\n\n# Second\n\n- Follow up\n";
  const digest = "sha256:6e63128dec765c32dca4d7d8420e3b9c339d191010d5f60703053370a1ba6bb9";
  const item = { ...subject, startLine: 3, endLine: 3, anchor: "- Follow up", block: "list_item" };
  it.each(["placed", "drifted"])("uses capture evidence for repeated list items (%s)", async state => {
    const db = store();
    const original = state === "placed" ? { ...item, contentHash: digest } : item;
    const open = await prepareOpen(db, capture(twins, false), { subject: original }, intent, binding);
    const thread = await open();
    expect(thread.file_anchor).toMatchObject({ state, start_line: 3, end_line: 3 });
    expect(db.batch.mock.calls[0][0].operations.slice(3)).toMatchObject([
      { table: "file_comment_baselines", row: { content_hash: digest, content: twins } },
      { table: "file_comment_anchors", row: { thread_id: thread.id, state } },
    ]);
  });
  it.each([false, true])("does not adopt the remaining list item after a delayed pick (baseline %s)", async saved => {
    const db = store();
    const original = { ...item, contentHash: digest };
    const current = "# First\n\n\n# Second\n\n- Follow up\n";
    if (saved) {
      const read = { revision: 4, seq: 9, bootEpoch: "b", elapsedMs: 0, truncated: false };
      db.read.mockResolvedValueOnce({ ...read, rows: [] }).mockResolvedValueOnce({ ...read,
        rows: [{ file_id: subject.fileId, content: current, content_hash: "sha256:" + "2".repeat(64) }] });
    }
    const open = await prepareOpen(db, capture(current, false), { subject: original }, intent, binding);
    const thread = await open();
    expect(thread.file_anchor).toMatchObject({ state: "drifted", start_line: 3, end_line: 3 });
    expect(db.batch.mock.calls[0][0].operations.slice(3)).toMatchObject([
      { table: "file_comment_anchors", row: { thread_id: thread.id, state: "drifted", change_id: null } },
    ]);
  });
});

it("permits decided follow-ups, trims expected projects and refuses withdrawn decisions", async () => {
  const db = store();
  const decision = { ...owner, kind: "decision", subjectRef: "D-7", closedReason: "decision decided" } as const;
  const input = { subject: { kind: "decision", v: 1, decisionId: "a" }, expect_project_id: " p " };
  const open = await prepareOpen(db, decision, input, intent);
  expect((await open()).subject_ref).toBe("D-7");
  await expect(prepareOpen(db, { ...decision, closedReason: "decision withdrawn" }, input, intent)).rejects.toThrow("withdrawn");
});

it("revalidates the owner snapshot after preparing the counter and before dispatch", async () => {
  const db = store();
  const assertCurrent = vi.fn().mockRejectedValue(new Error("ticket moved"));
  const open = await prepareOpen(db, { ...owner, assertCurrent }, args, intent);
  await expect(open()).rejects.toThrow("ticket moved");
  expect(db.batch).not.toHaveBeenCalled();
});
