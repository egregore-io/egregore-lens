import { describe, expect, it, vi } from "vitest";
import { listFileChanges, prepareFileObservation } from "./observe";
import type { LensRow, LensStoreTransport } from "./transport";

const path = "/docs/plan.md";
const fileId = "file_" + "b".repeat(32);
const intent = { mutationId: "poll", nowMs: 7755 };
const scope = { subject: "file:" + fileId, kind: "file", key: fileId, path } as const;
const encode = (text: string) => new TextEncoder().encode(text);
function thread(ref: number, line: number, anchor: string, block = "paragraph", extra = {}) {
  return { id: "t" + ref, ref_number: ref, subject_kind: "file", subject_key: fileId,
    subject_json: JSON.stringify({ kind: "file", v: 1, fileId, anchor, block, startLine: line,
      endLine: line + anchor.split("\n").length - 1, ...extra }) };
}

function setup(text: string, threads: LensRow[], previous?: string) {
  const bytes = encode(text);
  const stat = { identity: "original", mtimeNs: 2_000_000_000n, size: bytes.length };
  const owner = { ...scope, physicalProjectId: "docs", assertCurrent: vi.fn(async () => {}),
    file: { page: false, stat: vi.fn(async (): Promise<typeof stat | null> => stat), read: vi.fn(async () => bytes) } };
  const tables: Record<string, LensRow[]> = {
    comment_threads: threads, file_comment_anchors: [], file_change_log: [], ref_counters: [],
    file_comment_baselines: previous === undefined ? [] :
      [{ file_id: fileId, content: previous, content_hash: "previous", size: encode(previous).length, mtime_ns: 1000 }],
  };
  const read = vi.fn<LensStoreTransport["read"]>(async ({ table }) => ({
    rows: tables[table], revision: 4, seq: 8, bootEpoch: "run", truncated: false, elapsedMs: 0,
  }));
  const batch = vi.fn();
  const store = { read, batch };
  return { owner, store, stat, tables, prepare: () => prepareFileObservation(store, owner, intent) };
}

describe("comments.file_observe", () => {
  it("never reads or remembers untracked, missing or oversized files", async () => {
    for (const mode of ["untracked", "missing", "oversized"]) {
      const { owner, store, stat, prepare } = setup("item", mode === "untracked" ? [] : [thread(1, 1, "item")]);
      if (mode === "missing") owner.file.stat.mockResolvedValue(null);
      if (mode === "oversized") stat.size = 2 ** 21 + 1;
      expect(await (await prepare())()).toEqual({ path, tracked: mode !== "untracked", exists: mode !== "missing",
        project_id: "docs", changed: false, change: null });
      expect(owner.file.read).not.toHaveBeenCalled();
      expect(store.batch).not.toHaveBeenCalled();
    }
  });

  it("seeds a missing baseline without inventing a change and skips unchanged files", async () => {
    const { owner, store, tables, prepare } = setup("Header\r\nText", [thread(1, 2, "Text")]);
    expect((await (await prepare())()).changed).toBe(false);
    const { operations } = store.batch.mock.calls[0][0];
    expect(operations).toMatchObject([{ table: "file_comment_baselines", op: "upsert",
      conflictColumns: ["file_id"], row: { file_id: fileId, size: 12, content: "Header\r\nText", content_hash: expect.stringMatching(/^sha256:[a-f0-9]{64}$/) } }]);
    tables.file_comment_baselines = [{ ...operations[0].row, mtime_ns: 2_000_000_000 }];
    expect((await (await prepare())()).changed).toBe(false);
    expect(owner.file.read).toHaveBeenCalledTimes(1);
    expect(store.batch).toHaveBeenCalledTimes(1);
  });

  it("keeps the captured subject and logs moved, rewritten and drifted anchors atomically", async () => {
    const para = "The first paragraph explains why we ship.";
    const table = "| Step | Owner |\n| ---- | ----- |\n| Build | Analyst |";
    const previous = "# Release plan\n\n" + para + "\n\n" + table + "\n";
    const edited = previous.replace(para, "A new opening line.\n\nAnother new line.\n\nCompletely different sentence about nothing.");
    const { store, tables, prepare } = setup(edited, [
      thread(1, 5, table, "table"), thread(2, 3, para, "paragraph", { quote: "why we ship" }),
    ], previous);
    const save = await prepare();
    store.batch.mockRejectedValueOnce(new Error("lost ack"));
    await expect(save()).rejects.toThrow("lost ack");
    const { changed, change } = await save();
    expect(changed).toBe(true);
    expect(change).toMatchObject({ path, ref: "FC-1", added: 5, removed: 1, changed_at: 2000, recorded_at: 7755,
      author: null, diff: expect.stringContaining("-" + para), truncated: false, moved: [
        { thread_ref: "TH-1", state: "placed", to_start: 9, to_end: 11 }, { thread_ref: "TH-2", state: "drifted" },
      ] });
    expect(store.batch.mock.calls[0]).toEqual(store.batch.mock.calls[1]);
    const [request] = store.batch.mock.calls[0];
    expect(request).toMatchObject({ subject: scope.subject, expectedRevision: 4, mutationId: "poll" });
    expect(request.operations).toEqual(expect.arrayContaining([
      expect.objectContaining({ table: "ref_counters", row: { name: "file_change", value: 1 } }),
      expect.objectContaining({ table: "file_comment_anchors", rows: [
        expect.objectContaining({ thread_id: "t1", change_id: null }), expect.objectContaining({ thread_id: "t2", change_id: change!.id }),
      ] }),
    ]));
    tables.file_change_log = [request.operations.find((op: LensRow) => op.table === "file_change_log").row];
    expect(await listFileChanges(store, scope, {})).toEqual({ path, changes: [change], before: null });
  });

  it("keeps the same baseline and history after a confirmed rename", async () => {
    const { owner, store, tables } = setup("new", [thread(1, 1, "old")], "old");
    const renamed = { ...owner, path: "C:\\docs\\renamed.md" };
    const result = await (await prepareFileObservation(store, renamed, intent))();
    expect(result).toMatchObject({ changed: true, path: renamed.path, change: { path: renamed.path } });
    const { operations } = store.batch.mock.calls[0][0];
    const row = operations.find((op: LensRow) => op.table === "file_change_log").row;
    expect(row.file_id).toBe(fileId);
    expect(row).not.toHaveProperty("path");
    tables.file_change_log = [row];
    expect(await listFileChanges(store, renamed)).toMatchObject({ path: renamed.path, changes: [result.change] });
    for (const [{ table, filter }] of store.read.mock.calls) {
      if (table === "ref_counters") continue;
      expect(filter).toContainEqual({ col: table === "comment_threads" ? "subject_key" : "file_id", op: "eq", value: fileId });
    }
  });

  it("rejects a different identity at the same location and never accepts path keys", async () => {
    const { owner, store, prepare } = setup("new", [thread(1, 1, "old", "paragraph", { fileId: "file_" + "c".repeat(32) })], "old");
    await expect(prepare()).rejects.toMatchObject({ kind: "invalid_response" });
    expect(owner.file.read).not.toHaveBeenCalled();
    expect(store.batch).not.toHaveBeenCalled();
    store.read.mockClear();
    await expect(prepareFileObservation(store, { ...owner, key: path }, intent)).rejects.toThrow();
    await expect(listFileChanges(store, { ...owner, key: path })).rejects.toThrow();
    expect(store.read).not.toHaveBeenCalled();
  });

  it("checks list items even on same-stat edits and guards the global change counter", async () => {
    const { tables, store, prepare } = setup("- Other", [thread(1, 1, "- Audit", "list_item")], "- Audit");
    tables.file_comment_baselines[0].mtime_ns = 2_000_000_000;
    tables.ref_counters = [{ name: "file_change", value: 16 }];
    expect((await (await prepare())()).change?.ref).toBe("FC-17");
    expect(store.batch.mock.calls[0][0].operations).toContainEqual({ op: "update", table: "ref_counters",
      set: { value: 17 }, expectChanges: { min: 1, max: 1 }, filter: [
        { col: "name", op: "eq", value: "file_change" }, { col: "value", op: "eq", value: 16 },
      ] });
  });

  it("heals an old drifted item on the captured revision without logging a touch", async () => {
    const text = "# Sweep\n- Sweep remaining tickets\n";
    const { tables, store, stat, prepare } = setup(text, [thread(1, 2, "- Sweep remaining tickets", "list_item")]);
    await (await prepare())();
    const first = store.batch.mock.calls[0][0].operations.find((op: LensRow) => op.table === "file_comment_baselines").row;
    tables.file_comment_baselines = [first];
    tables.comment_threads = [thread(1, 2, "- Sweep remaining tickets", "list_item", { contentHash: first.content_hash })];
    tables.file_comment_anchors = [{ file_id: fileId, thread_id: "t1", state: "drifted", start_line: 2, end_line: 2, drift_line: null, change_id: "old" }];
    stat.mtimeNs += 1n;
    expect(await (await prepare())()).toMatchObject({ changed: true, change: null });
    const ops = store.batch.mock.calls[1][0].operations;
    expect(ops).toHaveLength(2);
    expect(ops.find((op: LensRow) => op.table === "file_comment_anchors").rows[0]).toMatchObject({ state: "placed", change_id: null });
    expect(ops.find((op: LensRow) => op.table === "file_comment_baselines").set).not.toHaveProperty("content");
  });

  it("discards replaced files and refuses mixed revisions", async () => {
    const { owner, stat, store, prepare } = setup("new", [thread(1, 1, "old")], "old");
    const stale = await prepare();
    owner.file.stat.mockResolvedValue({ ...stat, identity: "replaced" });
    expect((await stale()).changed).toBe(false);
    expect(store.batch).not.toHaveBeenCalled();
    store.read.mockResolvedValueOnce({ rows: [thread(1, 1, "old")], revision: 1, seq: 3, bootEpoch: "run", truncated: false, elapsedMs: 0 });
    await expect(prepare()).rejects.toMatchObject({ kind: "conflict" });
  });
});

it("pages file changes by descending FC number without crossing file identities", async () => {
  const { store, tables } = setup("", []);
  tables.file_change_log = [3, 1].map(ref_number => ({ id: "fc" + ref_number, file_id: fileId, ref_number, changed_at: 3.4,
    recorded_at: 4, author: null, added: 2, removed: 1, diff: "+text", truncated: 1, moved_json: "[]" }));
  expect(await listFileChanges(store, scope, { limit: 1, before: 7 })).toMatchObject({ before: 3, changes: [{ ref: "FC-3", truncated: true }] });
  expect(store.read).toHaveBeenCalledWith(expect.objectContaining({ limit: 2, filter: [
    { col: "file_id", op: "eq", value: fileId }, { col: "ref_number", op: "lt", value: 7 },
  ], orderBy: [{ col: "ref_number", dir: "desc" }] }));
  tables.file_change_log[0].file_id = "file_" + "c".repeat(32);
  await expect(listFileChanges(store, scope, {})).rejects.toThrow();
  await expect(listFileChanges(store, scope, { limit: 101 })).rejects.toThrow();
  await expect(listFileChanges(store, scope, { before: 0 })).rejects.toThrow();
});

it("retains the change reference on rewritten passages", async () => {
  const anchor = "The first paragraph explains why we ship.";
  const { store, prepare } = setup(anchor.replace(".", " today."), [thread(1, 1, anchor)], anchor);
  const { change } = await (await prepare())();
  expect(change?.moved).toMatchObject([{ from_start: 1, to_start: 1, state: "edited" }]);
  expect(store.batch.mock.calls[0][0].operations.find((op: LensRow) => op.table === "file_comment_anchors").rows[0])
    .toMatchObject({ state: "edited", change_id: change!.id });
});

it("compares full nanoseconds at the store before skipping a read", async () => {
  const { store, prepare, owner, stat, tables } = setup("Text", [thread(1, 1, "Text")], "Text");
  stat.mtimeNs = 1_786_301_999_123_456_789n;
  tables.file_comment_baselines[0].mtime_ns = Number(stat.mtimeNs);
  expect((await (await prepare())()).changed).toBe(false);
  expect(owner.file.read).not.toHaveBeenCalled();
  expect(store.read).toHaveBeenCalledWith(expect.objectContaining({ filter: expect.arrayContaining([
    { col: "mtime_ns", op: "eq", value: stat.mtimeNs.toString() },
  ]) }));
  expect(store.batch).not.toHaveBeenCalled();
});
