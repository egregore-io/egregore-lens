import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { expect, it, onTestFinished, vi } from "vitest";
import { threadCommands } from "../threads/commands";
import { ipcLensStore, pairedLensStore, type LensBatchRequest, type LensFilter, type LensReadRequest, type LensChangesPage, type LensStoreTransport } from "../threads/storage/transport";
import { discussionFile, fileIdentities, watchFirst } from "./identity";

// Exercise the two wire adapters over one reopenable test store. The integration
// run supplies the exact Nexus DDL, so column and constraint drift fail here.
const schema = process.env.LENS_TEST_THREADS_SCHEMA ? readFileSync(process.env.LENS_TEST_THREADS_SCHEMA, "utf8") : `
CREATE TABLE file_identities(file_id TEXT PRIMARY KEY, project_id, path, location, revision);
CREATE UNIQUE INDEX locations ON file_identities(coalesce(project_id,''),location);
CREATE TABLE ref_counters(name TEXT PRIMARY KEY, value);
CREATE TABLE comment_threads(id TEXT PRIMARY KEY, ref_number UNIQUE, subject_kind, subject_version,
 subject_key, subject_json, project_id, title, state, created_at, closed_at);
CREATE TABLE file_comment_anchors(thread_id, file_id, start_line, end_line, state, drift_line, updated_at, change_id);
CREATE TABLE file_comment_baselines(file_id TEXT PRIMARY KEY, content, content_hash, size, mtime_ns, observed_at);
`;
function where(filters: readonly LensFilter[]) {
  return filters.map(f => {
    if (f.op === "is_null") return f.col + " IS NULL";
    if (f.op === "in") return f.col + " IN (" + (f.value as string[]).map(() => "?").join() + ")";
    if (f.op !== "eq") throw new Error("Unexpected filter");
    return f.col + " = ?";
  }).join(" AND ");
}
const values = (filters: readonly LensFilter[]) => filters.flatMap(f => f.op === "eq" ? [f.value as SQLInputValue] : f.op === "in" ? f.value as string[] : []);
function fixture(realpath = async (path: string) => path) {
  const dir = mkdtempSync(join(tmpdir(), "lens-ids-"));
  const open = () => new DatabaseSync(join(dir, "store.db"));
  let db = open();
  onTestFinished(() => { db.close(); rmSync(dir, { recursive: true }); });
  db.exec(schema);
  let seq = 0;
  const revisions = new Map<string, number>();
  function query(method: string, input: unknown) {
    const { subject } = input as LensReadRequest;
    const revision = revisions.get(subject) ?? 0;
    const result = { revision, seq, elapsedMs: 1, bootEpoch: "boot" };
    if (method === "read") {
      const { table, filter = [] } = input as LensReadRequest;
      const rows = db.prepare("SELECT * FROM " + table + " WHERE " + where(filter)).all(...values(filter));
      return { ...result, rows, truncated: false };
    }
    const { operations, mutationId, expectedRevision } = input as LensBatchRequest;
    if (method !== "batch" || expectedRevision !== revision) throw new Error("stale");
    db.exec("BEGIN");
    try {
      const operationChanges = operations.map(op => {
        if (op.op === "insert" && op.row) {
          const columns = Object.keys(op.row);
          const sql = "INSERT INTO " + op.table + "(" + columns.join() + ") VALUES(" + columns.map(() => "?").join() + ")";
          return db.prepare(sql).run(...Object.values(op.row) as SQLInputValue[]).changes;
        }
        if (op.op !== "update") throw new Error("Unexpected operation");
        const set = Object.keys(op.set).map(k => k + " = ?").join();
        const sql = "UPDATE " + op.table + " SET " + set + " WHERE " + where(op.filter);
        const { changes } = db.prepare(sql).run(...Object.values(op.set) as SQLInputValue[], ...values(op.filter));
        if (changes < (op.expectChanges?.min ?? 0) || changes > (op.expectChanges?.max ?? Infinity)) throw new Error("stale");
        return changes;
      });
      db.exec("COMMIT");
      revisions.set(subject, revision + 1);
      return { ...result, mutationId, subject, revision: revision + 1, seq: ++seq, operationChanges, queueWaitMs: 0, committedAtMs: 1 };
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }
  function clients() {
    const desktop = ipcLensStore(async (name, params) => query(name.split(".")[2], params));
    const phone = pairedLensStore(async request => {
      if (request.method !== "POST") throw new Error("Unexpected method");
      return { status: 200, body: query(request.path.split("/").pop()!, request.body) };
    });
    function commands(store: typeof desktop) {
      return threadCommands(store, {
        source: { generation: () => 1, dataHome: "/lens", realpath, projects: {
          list: async () => ({ projects: [{ id: "p" }, { id: "q" }] }),
          get: async id => ({ project: { id }, resources: [], runtime_links: [] }),
        } },
        async resolve(request) {
          if (request.operation !== "comments.thread_open") throw new Error("Unexpected request");
          const { key, projectId } = request.subject;
          const kind = request.subject.kind;
          if (kind !== "file" && kind !== "file_range") throw new Error("Unexpected kind");
          return { key, kind, path: request.rangePath, subject: "file:" + key, projectId, closedReason: null, subjectRef: null,
            assertCurrent: async () => {}, file: { page: false, bytes: new TextEncoder().encode("hello") } };
        },
      });
    }
    return { desktop, phone, local: commands(desktop), remote: commands(phone) };
  }
  return { ...clients(),
    refuseInsert: () => db.exec("CREATE TRIGGER refuse BEFORE INSERT ON comment_threads BEGIN SELECT RAISE(ABORT, 'refused'); END"),
    restart() { db.close(); db = open(); return clients(); }, rows: () => db.prepare("SELECT * FROM comment_threads").all() };
}
const from = { projectId: "p", path: "C:\\Repo\\Doc.md" };
const to = { projectId: "p", path: "C:\\Repo\\Moved.md" };
const capture = { ...from, kind: "file", v: 1, startLine: 1, endLine: 1, block: "paragraph", anchor: "hello" } as const;

const range = { kind: "file_range", v: 1, projectId: "p", path: "Doc.md",
  range: { startLine: 1, endLine: 1 }, quote: "hello" } as const;
const found = { target: from.path, project_id: "p", file_id: null };

it("creates a file ID with the first range and reuses it after restarting on the phone", async () => {
  const f = fixture();
  const first = await f.local.openThread(range, {}, found);
  const fileId = first.subject_key;
  expect(JSON.parse(String(f.rows()[0].subject_json))).toEqual({ ...range, fileId });
  const { phone, remote } = f.restart();
  expect(await fileIdentities(phone).lookup(from)).toEqual({ ...from, fileId });
  await expect(remote.openThread(range, {}, found)).rejects.toMatchObject({ kind: "conflict" });
  expect((await remote.openThread(capture)).subject_key).toBe(fileId);
  expect((await remote.openThread({ ...range, fileId })).subject_key).toBe(fileId);
  expect(f.rows()).toHaveLength(3);
});

it("refuses mismatched range captures and never reserves an ID on a failed open", async () => {
  const f = fixture();
  await expect(f.local.openThread(range)).rejects.toThrow(/file ID/);
  await expect(f.local.openThread(range, {}, { ...found, project_id: "q" })).rejects.toMatchObject({ kind: "conflict" });
  await expect(f.local.openThread(range, {}, { ...found, file_id: "file_" + "a".repeat(32) })).rejects.toMatchObject({ kind: "conflict" });
  await expect(f.local.openThread(range, { expect_project_id: "q" }, found)).rejects.toThrow(/project changed/);
  await expect(f.local.openThread({ ...range, path: "../Doc.md" }, {}, found)).rejects.toThrow(/traverse/);
  f.refuseInsert();
  await expect(f.local.openThread(range, {}, found)).rejects.toThrow();
  expect(await fileIdentities(f.desktop).lookup(from)).toBeNull();
  expect(f.rows()).toHaveLength(0);
});

it("uses the physical project across windows and treats the expected project as an assertion", async () => {
  const f = fixture();
  const path = "/lens/projects/p/note.md";
  const { projectId, ...loose } = capture;
  const first = await f.local.openThread({ ...capture, path, projectId: "q" });
  const second = await f.remote.openThread({ ...loose, path });
  expect(first).toMatchObject({ project_id: projectId, subject: { projectId } });
  expect(second.subject_key).toBe(first.subject_key);
  await expect(f.remote.openThread({ ...capture, path }, { expect_project_id: "q" })).rejects.toThrow(/project changed/);
  await expect(f.local.openThread(loose, { expect_project_id: "p" })).rejects.toThrow(/project changed/);
  expect(await fileIdentities(f.desktop).lookup(from)).toBeNull();
  expect(f.rows()).toHaveLength(2);
});

it("shares the resolved file across a link and its target", async () => {
  const path = "/workspace/note.md";
  const f = fixture(async input => input === "/alias" ? path : input);
  const first = await f.local.openThread({ ...capture, path: "/alias" });
  const second = await f.remote.openThread({ ...capture, path });
  expect(first.subject).toMatchObject({ path });
  expect(second.subject_key).toBe(first.subject_key);
});

it("adopts a review before its first pin without requiring an existing thread", async () => {
  const f = fixture();
  const binding = await discussionFile(f.desktop, { ...from, projectId: null });
  const { fileId } = binding.ref;
  await f.desktop.batch({ subject: "file:" + fileId, mutationId: crypto.randomUUID(), expectedRevision: 0,
    visibility: "shared", operations: binding.operations });
  expect(f.rows()).toEqual([]);
  expect((await f.remote.openThread(capture)).subject_key).toBe(fileId);
  expect(await fileIdentities(f.desktop).lookup(from)).toEqual({ ...from, fileId });
});

it("allocates only with a discussion and survives a paired read, restart, rename and reuse", async () => {
  const f = fixture();
  const files = fileIdentities(f.desktop);
  expect(await files.lookup(from)).toBeNull();
  await expect(f.local.openThread({ ...capture, anchor: "" })).rejects.toThrow();
  expect(await files.lookup(from)).toBeNull();
  const first = await f.local.openThread(capture);
  const fileId = first.subject_key;
  expect(fileId).toMatch(/^file_[a-f0-9]{32}$/);
  expect(JSON.parse(String(f.rows()[0].subject_json))).not.toHaveProperty("path");
  const alias = { projectId: "p", path: "c:/repo/DOC.md" };
  expect(await fileIdentities(f.phone).lookup(alias)).toEqual({ ...from, fileId });
  expect((await f.remote.openThread({ ...capture, ...alias })).subject_key).toBe(fileId);
  const { desktop, phone, remote } = f.restart();
  const paired = fileIdentities(phone);
  expect(await paired.locate({ projectId: "p", fileId })).toEqual({ ...from, fileId });
  expect(await fileIdentities(desktop).confirmMove({ fileId, from, to })).toEqual({ ...to, fileId });
  expect(await paired.lookup(from)).toBeNull();
  expect(await paired.lookup(to)).toEqual({ ...to, fileId });
  await expect(remote.openThread({ ...capture, fileId })).rejects.toThrow(/changed/);
  const replacement = await remote.openThread(capture);
  expect(replacement.subject_key).not.toBe(fileId);
  expect(f.rows().map(r => r.subject_key)).toEqual([fileId, fileId, replacement.subject_key]);
  await expect(paired.confirmMove({ fileId, from, to })).rejects.toThrow(/changed/);
  await paired.confirmMove({ fileId, from: to, to: from });
  expect(await paired.lookup(to)).toBeNull();
  expect(await paired.lookup(from)).toEqual({ ...from, fileId });
  expect(await paired.locate({ fileId: replacement.subject_key, projectId: "p" })).toBeNull();
  expect(f.rows()[2].subject_key).toBe(replacement.subject_key);
});

it("detaches across projects and rejects a stale prepared binding", async () => {
  const f = fixture();
  const files = fileIdentities(f.desktop);
  const fileId = (await f.local.openThread(capture)).subject_key;
  const stale = await discussionFile(f.phone, from, fileId);
  const destination = { ...to, projectId: "q" };
  expect(await files.confirmMove({ fileId, from, to: destination })).toBeNull();
  expect(await files.lookup(from)).toBeNull();
  expect(await files.lookup(destination)).toBeNull();
  expect(await files.locate({ fileId, projectId: "p" })).toBeNull();
  await expect(f.phone.batch({ subject: "other", expectedRevision: 0, mutationId: "stale", operations: stale.operations })).rejects.toThrow();
  expect((await f.remote.openThread({ ...capture, ...destination })).subject_key).not.toBe(fileId);
});

it("never splits identity on competing first opens", async () => {
  const f = fixture();
  await Promise.allSettled([f.local.openThread(capture), f.remote.openThread(capture)]);
  const ref = await fileIdentities(f.phone).lookup(from);
  expect(ref).toBeTruthy();
  expect(new Set(f.rows().map(row => row.subject_key))).toEqual(new Set([ref!.fileId]));
});

it("discovers the first desktop discussion once on a mounted phone and stops on unmount", async () => {
  vi.useFakeTimers();
  try {
    const f = fixture();
    // Nexus answers when something happened, or after a while.
    let tell = () => {};
    const page = (subjects: string[], seq: number) => ({ gap: false, reason: null, events: subjects.map(subject => ({ subject })), nextSeq: seq, latestSeq: seq,
      currentRevision: 0, bootEpoch: "boot" }) as unknown as LensChangesPage;
    const changes: LensStoreTransport["changes"] = async ({ waitMs, afterSeq }) => {
      if (!waitMs) return page([], 0);
      return new Promise(resolve => { const own = tell; tell = () => { own(); resolve(page(["file:new"], afterSeq + 1)); }; });
    };
    const phone = { ...f.phone, changes };
    const notify = vi.fn();
    const unmounted = vi.fn();
    watchFirst(phone, from, notify);
    watchFirst(phone, from, unmounted)();
    await vi.advanceTimersByTimeAsync(0);
    expect(notify).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(notify).not.toHaveBeenCalled();
    await f.local.openThread(capture);
    tell();
    await vi.advanceTimersByTimeAsync(0);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(unmounted).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});

it("offers the unscoped identity on linking and adopts all earlier discussions on open", async () => {
  const f = fixture();
  const { projectId, ...unscoped } = capture;
  const first = await f.remote.openThread(unscoped);
  await f.local.openThread(unscoped);
  const files = fileIdentities(f.phone);
  expect(await files.lookup(from)).toEqual({ ...from, projectId: null, fileId: first.subject_key });
  expect(f.rows().map(row => row.project_id)).toEqual([null, null]);
  const adopted = await f.local.openThread({ ...capture, fileId: first.subject_key });
  expect(adopted.subject_key).toBe(first.subject_key);
  expect(f.rows().map(row => row.project_id)).toEqual([projectId, projectId, projectId]);
  expect(await files.lookup({ ...from, projectId: null })).toBeNull();
  expect(await files.lookup(from)).toEqual({ ...from, fileId: first.subject_key });
  expect(await files.lookup({ ...from, projectId: "q" })).toBeNull();
});

it("adopts in place before a confirmed move from a loose file into its first project", async () => {
  const f = fixture();
  const { projectId, ...loose } = capture;
  const fileId = (await f.local.openThread(loose)).subject_key;
  await f.remote.openThread(loose);
  const files = fileIdentities(f.desktop);
  expect(await files.lookup(from)).toEqual({ ...from, projectId: null, fileId });
  const moved = await files.confirmMove({ fileId, from: { ...from, projectId: null }, to });
  expect(moved).toEqual({ ...to, fileId });
  expect(f.rows().map(row => row.project_id)).toEqual([projectId, projectId]);
  const after = fileIdentities(f.restart().phone);
  expect(await after.lookup(from)).toBeNull();
  expect(await after.lookup(to)).toEqual(moved);
});
