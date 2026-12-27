// One-time host operation. The caller holds the old writer transaction, keeps
// the destination private and sets the switch only after a verified return.
import { createHash } from "node:crypto";
import { locationKey } from "../files/location";
import { childAddress } from "../threads/entryAddress";
import { fileCapture } from "../threads/subjects";
import type { LensRow as Row, LensStoreTransport } from "../threads/storage/transport";

type Tables = Record<string, Row[]>;
type Snapshot = { version: number; highWater: number; tables: Tables };
type Reviews = {
  rows: Tables;
  places: ReadonlyMap<string, { kind: "pin"; subject: unknown } | { kind: "whole_file"; quote: string; reason: string }>;
};
type Input = {
  store: Pick<LensStoreTransport, "read" | "batch">;
  targetId: string;
  snapshot: Snapshot;
  reviews?: Reviews;
  signal: AbortSignal;
  progress?: (written: number, total: number) => void;
};

function check(value: unknown, message = "Discussion copy does not match the original"): asserts value {
  if (!value) throw new Error(message);
}
function text(value: unknown): string {
  check(typeof value === "string" && value.length > 0);
  return value;
}

export function prepareDiscussionFiles(snapshot: Snapshot, targetId: string) {
  const { tables } = snapshot;
  check(snapshot.version === 1 && text(targetId) && Number.isSafeInteger(snapshot.highWater) && snapshot.highWater >= 0);
  const fileIds = new Map<string, string>();
  const files = new Map<string, Row>();
  function add(path: string, project: unknown = null) {
    const location = locationKey(path);
    const id = "file_" + createHash("sha256").update(JSON.stringify([targetId, location])).digest("hex").slice(0, 32);
    const old = files.get(id);
    check(!old?.project_id || !project || old.project_id === project, "File belongs to multiple projects");
    fileIds.set(path, id);
    files.set(id, { file_id: id, path: old?.path ?? path, location, revision: 1, project_id: project ?? old?.project_id ?? null });
  }
  for (const row of tables.comment_threads) {
    if (row.subject_kind === "file" || row.subject_kind === "file_mark") add(text(row.subject_key), row.project_id);
  }
  for (const name of ["file_owners", "review_documents", "review_versions", "review_suggestions"]) {
    for (const row of tables[name] ?? []) add(text(row.path));
  }
  return { fileIds, files };
}

function prepare({ snapshot, targetId, reviews }: Input) {
  const { tables, highWater } = snapshot;
  const { files, fileIds } = prepareDiscussionFiles(snapshot, targetId);
  const refs = new Map<unknown, string>();
  const anchors = new Map(tables.file_comment_anchors.map(a => [a.thread_id, a]));
  const unplaced: { ref: string; reason: string }[] = [];
  const placed: Row[] = [];
  const threads = tables.comment_threads.map(row => {
    const n = Number(row.ref_number);
    check(Number.isSafeInteger(n) && n > 0 && n <= highWater && row.state === "open" && !refs.has(row.id));
    const ref = "TH-" + n;
    refs.set(row.id, ref);
    if (row.subject_kind !== "file" && row.subject_kind !== "file_mark") {
      check(row.subject_kind === "task" || row.subject_kind === "decision", ref + " needs its owner");
      return row;
    }
    const fileId = text(fileIds.get(text(row.subject_key)));
    const header = { ...row, subject_key: fileId, project_id: files.get(fileId)!.project_id };
    const { path: _path, ...old } = JSON.parse(text(row.subject_json));
    const pin = row.subject_kind === "file_mark" ? reviews?.places.get(text(row.id)) : undefined;
    if (pin?.kind === "pin") return { ...header, subject_json: JSON.stringify(pin.subject) };
    const anchor = anchors.get(row.id);
    const missing = !anchor || anchor.state === "drifted" || row.subject_kind === "file_mark";
    const quote = pin?.quote || old.quote || old.anchor || "Place not found";
    const capture = row.subject_kind === "file" ? fileCapture({ ...old, fileId }) : fileCapture({
      kind: "file", v: 1, fileId, startLine: 1, endLine: 1, block: "block",
      anchor: Array.from(String(quote)).slice(0, 6000).join(""),
    });
    if (missing) unplaced.push({ ref, reason: pin?.reason ?? "Place not found" });
    placed.push({ thread_id: row.id, file_id: fileId, start_line: anchor?.start_line ?? 1,
      end_line: anchor?.end_line ?? 1, state: missing ? "drifted" : anchor.state,
      change_id: null, updated_at: anchor?.updated_at ?? row.created_at, drift_line: anchor?.drift_line ?? null });
    return { ...header, subject_kind: "file", subject_json: JSON.stringify(capture) };
  });
  const numbers = new Map<unknown, number>();
  const entries = tables.comment_entries.map(row => {
    const number = (numbers.get(row.thread_id) ?? 0) + 1;
    check(row.number === number, "Missing or unordered discussion entry");
    numbers.set(row.thread_id, number);
    return { ...row, address: childAddress(text(refs.get(row.thread_id)), number),
      ...(row.source === "local_script" ? { source: "relay", relay_provider_id: "lens.thread-script", relay_message_id: row.id } : {}) };
  });
  function byFile({ path, ...row }: Row) {
    return { ...row, file_id: text(fileIds.get(text(path))) };
  }
  const review = reviews?.rows ?? {};
  const rows: Tables = {
    ref_counters: [{ name: "thread", value: highWater }],
    file_identities: [...files.values()], file_owners: (tables.file_owners ?? []).map(byFile),
    file_comment_baselines: tables.file_comment_baselines.map(byFile),
    review_files: review.review_files ?? [], review_versions: review.review_versions ?? [],
    review_text_edits: review.review_text_edits ?? [], comment_threads: threads,
    file_comment_anchors: placed, review_marks: review.review_marks ?? [],
    comment_thread_recipients: tables.comment_thread_recipients, comment_entries: entries,
    review_sends: review.review_sends ?? [], review_suggestions: review.review_suggestions ?? [],
    comment_entry_recipients: tables.comment_entry_recipients, comment_entry_receipts: tables.comment_entry_receipts,
    comment_superseded_snapshots: tables.comment_superseded_snapshots,
  };
  return { rows, unplaced };
}

const keys: Record<string, string[]> = {
  lens_store_identity: ["singleton"], ref_counters: ["name"], file_identities: ["file_id"],
  file_owners: ["file_id"], file_comment_baselines: ["file_id"], file_comment_anchors: ["thread_id"],
  review_files: ["file_id"], review_versions: ["file_id", "version_number"],
  review_text_edits: ["file_id", "version_number", "ordinal"], review_marks: ["thread_id"],
  review_sends: ["thread_id", "entry_number"], comment_superseded_snapshots: ["entry_recipient_id"],
};

// Compare by durable key, never by read order. Only the exported columns are
// asserted so new columns with database defaults do not change the comparison.
function remaining(table: string, expected: Row[], stored: Row[]) {
  const key = (row: Row) => JSON.stringify((keys[table] ?? ["id"]).map(k => row[k]));
  const missing = new Map(expected.map(row => [key(row), row]));
  check(missing.size === expected.length, "Duplicate rows in " + table);
  for (const row of stored) {
    const wanted = missing.get(key(row));
    check(wanted && Object.keys(wanted).every(k => {
      if (k === "mtime_ns" && typeof wanted[k] === "string") return Number(wanted[k]) === row[k];
      return row[k] === wanted[k];
    }), "Different row in " + table);
    missing.delete(key(row));
  }
  return [...missing.values()];
}

export async function copyOpenDiscussions(input: Input) {
  const { store, targetId, signal, progress, snapshot } = input;
  signal.throwIfAborted();
  check(input.reviews || !snapshot.tables.review_versions?.length, "Review mapping is required");
  const { rows, unplaced } = prepare(input);
  const subject = "lens";
  let boot: string | undefined;
  let revision: number | undefined;
  async function read(table: string) {
    const result: Row[] = [];
    for (;;) {
      signal.throwIfAborted();
      const page = await store.read({ table, subject, orderBy: [{ col: "insertion_order", dir: "asc" }],
        // The details of one suggestion can be half a megabyte.
        limit: table === "review_suggestions" ? 8 : 100, offset: result.length });
      signal.throwIfAborted();
      boot ??= page.bootEpoch;
      revision ??= page.revision;
      check(boot === page.bootEpoch && revision === page.revision, "Discussion destination changed");
      result.push(...page.rows);
      if (!page.truncated) return result;
      check(page.rows.length);
    }
  }
  const identity = await read("lens_store_identity");
  check(!identity.length || (identity.length === 1 && identity[0].id === targetId), "Wrong discussion destination");
  const expected = { lens_store_identity: [{ singleton: 1, id: targetId,
    created_at_ms: identity[0]?.created_at_ms ?? Date.now() }], ...rows };
  // Validate the entire prior attempt before resuming, including empty tables.
  const missing: Tables = {};
  for (const [table, values] of Object.entries(expected)) {
    const existing = await read(table);
    check(identity.length || !existing.length, "Discussion destination is already in use");
    missing[table] = remaining(table, values, existing);
  }
  const total = Object.values(missing).reduce((n, list) => n + list.length, 0);
  let written = 0;
  for (const [table, values] of Object.entries(missing)) {
    for (let at = 0; at < values.length;) {
      let size = 0;
      const batch = [];
      while (at < values.length && batch.length < 500) {
        const bytes = Buffer.byteLength(JSON.stringify(values[at]));
        if (batch.length && size + bytes > 512 * 1024) break;
        size += bytes;
        batch.push(values[at++]);
      }
      signal.throwIfAborted();
      const result = await store.batch({ subject, expectedRevision: revision!, mutationId: crypto.randomUUID(),
        operation: "comments.copy", visibility: "caller", operations: [{ op: "insert", table, rows: batch }] });
      signal.throwIfAborted();
      check(result.bootEpoch === boot && result.revision === revision! + 1, "Discussion destination changed");
      revision = result.revision;
      written += batch.length;
      progress?.(written, total);
    }
  }
  for (const [table, values] of Object.entries(expected)) {
    check(!remaining(table, values, await read(table)).length, "Missing rows in " + table);
  }
  signal.throwIfAborted();
  return { targetId, discussions: rows.comment_threads.length, entries: rows.comment_entries.length, unplaced };
}
