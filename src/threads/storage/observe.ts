import type {
  CommentFileChange, CommentFileChangesListResult, CommentFileMoved, CommentFileObserveResult,
} from "../../runtime/types/comments";
import { relocate, splitLines } from "../fileAnchors";
import { shortDiff } from "../sequence";
import { absolutePath, fileId as validateFileId, validateSubject } from "../subjects";
import { prepare } from "./mutations";
import {
  LensStoreError, type LensFilter, type LensReadRequest, type LensReadResult, type LensRow,
  type LensStoreTransport, type LensWriteOp,
} from "./transport";

const MAX_BYTES = 2 * 1024 * 1024;
const one = { min: 1, max: 1 };
type FileScope = { subject: string; key: string; path?: string; kind: "file" };
type Reader = Pick<LensStoreTransport, "read">;
type FileOwner = FileScope & {
  physicalProjectId: string | null;
  assertCurrent(): Promise<void>;
  file: {
    page: boolean;
    // Bound by the owner to this path. Identity includes device, inode and change time.
    stat(): Promise<{ size: number; mtimeNs: bigint; identity: string } | null>;
    read(maxBytes: number): Promise<Uint8Array | null>;
  };
};

function check(ok: unknown): asserts ok {
  if (!ok) throw new LensStoreError("invalid_response", "Invalid file discussion snapshot");
}

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function eq(col: string, value: unknown): LensFilter {
  return { col, op: "eq", value };
}

function changeFromRow(row: LensRow, fileId: string, path: string): CommentFileChange {
  const { id, ref_number, changed_at, recorded_at, author, added, removed, diff, truncated, moved_json } = row;
  check(row.file_id === fileId && typeof id === "string" && positive(ref_number)
    && typeof changed_at === "number" && Number.isFinite(changed_at)
    && typeof recorded_at === "number" && Number.isFinite(recorded_at)
    && (author === null || typeof author === "string") && typeof diff === "string"
    && (positive(added) || added === 0) && (positive(removed) || removed === 0)
    && (truncated === 1 || truncated === 0) && typeof moved_json === "string");
  let moved: unknown;
  try { moved = JSON.parse(moved_json); } catch { moved = []; }
  check(Array.isArray(moved));
  const items: CommentFileMoved[] = [];
  for (const item of moved) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const { thread_id, thread_ref, state, from_start, from_end, to_start, to_end } = item;
    check(typeof thread_id === "string" && typeof thread_ref === "string"
      && ["placed", "edited", "drifted"].includes(state)
      && positive(from_start) && positive(from_end) && from_start <= from_end
      && positive(to_start) && positive(to_end) && to_start <= to_end);
    items.push({ thread_id, thread_ref, state, from_start, from_end, to_start, to_end });
  }
  return { path, id, ref: "FC-" + ref_number, changed_at: Math.trunc(changed_at * 1000),
    recorded_at: Math.trunc(recorded_at * 1000), author, added, removed, diff, truncated: Boolean(truncated), moved: items };
}

export async function listFileChanges(store: Reader, scope: FileScope,
  args: { before?: number | null; limit?: number } = {}): Promise<CommentFileChangesListResult> {
  const fileId = validateFileId(scope.key);
  const path = absolutePath(scope.path);
  const { before = null, limit = 20 } = args;
  if (scope.kind !== "file" || !positive(limit) || limit > 100 || (before !== null && !positive(before))
    || Object.keys(args).some(key => key !== "before" && key !== "limit")) throw new Error("Invalid file change page");
  const filter = [eq("file_id", fileId)];
  if (before !== null) filter.push({ col: "ref_number", op: "lt", value: before });
  const { rows, truncated } = await store.read({ subject: scope.subject, table: "file_change_log", filter,
    orderBy: [{ col: "ref_number", dir: "desc" }], limit: limit + 1 });
  check(rows.length <= limit + 1 && (!truncated || rows.length > limit));
  let cursor = before ?? Infinity;
  const changes = rows.slice(0, limit).map(row => {
    check(positive(row.ref_number) && row.ref_number < cursor);
    cursor = row.ref_number;
    return changeFromRow(row, fileId, path);
  });
  return { path, changes, before: rows.length > limit ? cursor : null };
}

// A file can have more threads than one read page. Keep all pages at the
// same subject revision and reject a restart before preparing any writes.
function snapshot(store: Reader, subject: string, first?: LensReadResult) {
  return async (request: Omit<LensReadRequest, "subject">) => {
    const rows: LensRow[] = [];
    const limit = request.limit ?? 500;
    for (;;) {
      const page = await store.read({ ...request, subject, limit, offset: rows.length });
      first ??= page;
      if (first.revision !== page.revision || first.bootEpoch !== page.bootEpoch) {
        throw new LensStoreError("conflict", "File discussion changed during observation");
      }
      check(page.rows.length <= limit && (!page.truncated || (limit !== 1 && page.rows.length === limit)));
      rows.push(...page.rows);
      if (!page.truncated) return { rows, revision: page.revision };
    }
  };
}

function allocate(row?: LensRow): { number: number; operation: LensWriteOp } {
  const name = "file_change";
  const last = row ? row.value : 0;
  check((!row || row.name === name) && (positive(last) || last === 0) && positive(last + 1));
  const number = last + 1;
  return { number, operation: row
    ? { table: "ref_counters", op: "update", set: { value: number }, expectChanges: one,
      filter: [eq("name", name), eq("value", last)] }
    : { table: "ref_counters", op: "insert", row: { name, value: number }, expectChanges: one } };
}

export async function prepareFileObservation(
  store: Pick<LensStoreTransport, "read" | "batch">, owner: FileOwner, intent: { mutationId: string; nowMs: number },
): Promise<() => Promise<CommentFileObserveResult>> {
  const { subject, file } = owner;
  if (owner.kind !== "file") throw new Error("File owner required");
  const fileId = validateFileId(owner.key);
  const path = absolutePath(owner.path);
  const read = snapshot(store, subject);
  const threads = await read({ table: "comment_threads", filter: [eq("subject_kind", "file"), eq("subject_key", fileId)],
    columns: ["id", "ref_number", "subject_kind", "subject_key", "subject_json"], orderBy: [{ col: "ref_number" }] });
  const tracked = threads.rows.length > 0;
  const stat = await file.stat();
  const unchanged: CommentFileObserveResult = { path, tracked, exists: !!stat, project_id: owner.physicalProjectId,
    changed: false, change: null };
  if (!tracked || !stat || stat.size > MAX_BYTES) return async () => unchanged;

  const captures = fileCaptures(threads.rows, fileId, path);
  const filter = [eq("file_id", fileId)];
  const [baseline] = (await read({ table: "file_comment_baselines", filter, limit: 1,
    columns: ["file_id", "size", "mtime_ns", "content_hash"] })).rows;
  if (baseline) check(baseline.file_id === fileId && typeof baseline.content_hash === "string");
  // A JSON number can lose nanoseconds. Never skip reading on a rounded stamp.
  const mtime = Number(stat.mtimeNs);
  let sameStat = baseline?.size === stat.size && String(baseline.mtime_ns) === String(stat.mtimeNs)
    && (typeof baseline.mtime_ns === "string" || Number.isSafeInteger(mtime));
  if (baseline?.size === stat.size && !Number.isSafeInteger(mtime) && baseline.mtime_ns === mtime) {
    const exact = await read({ table: "file_comment_baselines", columns: ["file_id"], limit: 1,
      filter: [...filter, eq("mtime_ns", String(stat.mtimeNs))] });
    sameStat = exact.rows[0]?.file_id === fileId;
  }
  const hasItems = captures.some(({ value }) => value.block === "list_item");
  if (sameStat && !hasItems) return async () => unchanged;
  const data = await file.read(MAX_BYTES + 1);
  if (!data || data.length !== stat.size || data.length > MAX_BYTES) return async () => unchanged;
  const bytes = new Uint8Array(data);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const digest = "sha256:" + Array.from(hash, b => b.toString(16).padStart(2, "0")).join("");
  const now = intent.nowMs / 1000;
  const { operations, change, moved } = await observationPlan(read, captures, {
    fileId, path, page: file.page, baseline, sameStat, bytes, digest, now,
    mtimeNs: Number.isSafeInteger(mtime) ? mtime : String(stat.mtimeNs),
  });
  if (!operations.length) return async () => unchanged;
  const result = { ...unchanged, changed: !!change || moved.length > 0, change };
  const commit = prepare(store, { subject, revision: threads.revision }, intent, "comments.file_observe", operations, result);
  return async () => {
    await owner.assertCurrent();
    const current = await file.stat();
    if (!current) return { ...unchanged, exists: false };
    if (current.identity !== stat.identity || current.size !== stat.size || current.mtimeNs !== stat.mtimeNs) return unchanged;
    return commit();
  };
}


function fileCaptures(rows: LensRow[], fileId: string, path: string) {
  return rows.map(row => {
    check(row.subject_kind === "file" && row.subject_key === fileId && typeof row.id === "string"
      && positive(row.ref_number) && typeof row.subject_json === "string");
    const { value } = validateSubject({ ...JSON.parse(row.subject_json), path });
    check(value.kind === "file" && value.fileId === fileId);
    return { id: row.id, ref: "TH-" + row.ref_number, value };
  });
}

// Opening on newer text must advance the other anchors with their baseline.
// The caller already verified the bytes and will commit under this revision.
type Observation = {
  fileId: string; path: string; page: boolean; baseline?: LensRow;
  bytes: Uint8Array; digest: string; now: number; mtimeNs?: number | string | null; sameStat?: boolean;
};

export async function changedBaseline(store: Reader, subject: string, counter: LensReadResult, input: Observation) {
  const { fileId, path } = input;
  const read = snapshot(store, subject, counter);
  const threads = await read({ table: "comment_threads", filter: [eq("subject_kind", "file"), eq("subject_key", fileId)],
    columns: ["id", "ref_number", "subject_kind", "subject_key", "subject_json"], orderBy: [{ col: "ref_number" }] });
  const captures = fileCaptures(threads.rows, fileId, path);
  return (await observationPlan(read, captures, input)).operations;
}

async function observationPlan(read: ReturnType<typeof snapshot>, captures: ReturnType<typeof fileCaptures>,
  { fileId, path, page, baseline, sameStat, bytes, digest, now, mtimeNs = null }: Observation) {
  const same = baseline?.content_hash === digest;
  const hasItems = captures.some(({ value }) => value.block === "list_item");
  const operations: LensWriteOp[] = [];
  const moved: CommentFileMoved[] = [];
  let change: CommentFileChange | null = null;
  const stamp = { size: bytes.length, mtime_ns: mtimeNs, observed_at: now };
  const filter = [eq("file_id", fileId)];

  if (!same || hasItems) {
    const anchors = new Map<string, LensRow>();
    for (const row of (await read({ table: "file_comment_anchors", filter, orderBy: [{ col: "thread_id" }] })).rows) {
      check(row.file_id === fileId && typeof row.thread_id === "string" && !anchors.has(row.thread_id));
      anchors.set(row.thread_id, row);
    }
    let old: string[] | null = null;
    if (baseline && !same) {
      const saved = typeof baseline.content === "string" ? baseline :
        (await read({ table: "file_comment_baselines", filter, limit: 1 })).rows[0];
      check(saved?.file_id === fileId && saved.content_hash === baseline.content_hash && typeof saved.content === "string");
      old = splitLines(saved.content);
    }
    const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
    const lines = splitLines(text);
    const diff = old && shortDiff(old, lines);
    const changeId = diff && (diff.added || diff.removed) ? crypto.randomUUID().replace(/-/g, "") : null;
    const updates: LensRow[] = [];
    for (const { id, ref, value } of captures) {
      if (value.revision) continue;
      const anchor = anchors.get(id);
      const start = anchor?.start_line ?? value.startLine;
      const end = anchor?.end_line ?? value.endLine;
      const state = anchor?.state ?? "placed";
      const drift = anchor?.drift_line ?? null;
      check(positive(start) && positive(end) && end >= start && (drift === null || positive(drift))
        && (state === "placed" || state === "edited" || state === "drifted"));
      if (same && !(value.block === "list_item" && state === "drifted")) continue;
      const next = relocate({ anchor: value.anchor, start_line: start, end_line: end, old_lines: old, new_lines: lines,
        quote: value.quote, block: value.block, capture_hash: value.contentHash, current_hash: digest,
        current_state: state, placed_start_line: value.startLine, drift_line: drift, page });
      const relocated = next.start_line !== start || next.end_line !== end || next.state !== state;
      const driftLine = next.state === "drifted" ? next.drift_line : null;
      if (!relocated && driftLine === drift) continue;
      updates.push({ thread_id: id, file_id: fileId, ...next, drift_line: driftLine, updated_at: now,
        change_id: next.state === "placed" ? null : changeId ?? anchor?.change_id ?? null });
      if (relocated) moved.push({ thread_id: id, thread_ref: ref, state: next.state, from_start: start,
        from_end: end, to_start: next.start_line, to_end: next.end_line });
    }
    if (updates.length) operations.push({ table: "file_comment_anchors", op: "upsert", conflictColumns: ["thread_id"],
      rows: updates, expectChanges: { min: updates.length, max: updates.length } });
    if (changeId && diff && baseline) {
      const counter = allocate((await read({ table: "ref_counters", limit: 1, filter: [eq("name", "file_change")] })).rows[0]);
      const row = { id: changeId, file_id: fileId, ref_number: counter.number, before_hash: baseline.content_hash, after_hash: digest,
        changed_at: mtimeNs === null ? now : Number(mtimeNs) / 1e9, recorded_at: now, author: null, added: diff.added, removed: diff.removed,
        diff: diff.text, truncated: Number(diff.truncated), moved_json: JSON.stringify(moved) };
      operations.push(counter.operation, { table: "file_change_log", op: "insert", row, expectChanges: one });
      change = changeFromRow(row, fileId, path);
    }
    if (!same) operations.push({ table: "file_comment_baselines", op: "upsert", conflictColumns: ["file_id"],
      row: { file_id: fileId, content: text, content_hash: digest, ...stamp }, expectChanges: one });
  }
  // A new time on the same text changes nothing by itself. It is kept with the next real change.
  if (same && !sameStat && operations.length) operations.push({ table: "file_comment_baselines", op: "update", filter, set: stamp, expectChanges: one });
  return { operations, change, moved };
}
