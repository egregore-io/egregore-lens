import type { CommentThread, CommentThreadPage } from "../../runtime/types/comments";
import { absolutePath, fileCapture, fileId, projectId as validateProjectId, validateSubject, type Subject } from "../subjects";
import { entriesSnapshot } from "./entries";
import { LensStoreError, type LensFilter, type LensReadResult, type LensRow, type LensStoreTransport } from "./transport";

// Supplied by the subject owner after authorization, never by the command body.
export type Scope = Readonly<{
  subject: string;
  kind: Subject["kind"] | "file_mark";
  key: string;
  path?: string;
  detached?: boolean;
  projectId: string | null;
  subjectRef: string | null;
}>;

function check(ok: unknown): asserts ok {
  if (!ok) throw new LensStoreError("invalid_response", "Invalid discussion snapshot");
}

function milliseconds(value: unknown) {
  check(typeof value === "number" && Number.isFinite(value));
  return Math.trunc(value * 1000);
}

function consistent(header: LensReadResult, next: Pick<LensReadResult, "revision" | "bootEpoch">) {
  if (next.revision !== header.revision || next.bootEpoch !== header.bootEpoch) {
    throw new LensStoreError("conflict", "Discussion changed during read");
  }
}

export class HiddenReviewMark extends LensStoreError {
  constructor() { super("not_found", "Review mark removed"); }
}

function pinText(value: unknown, min: number, max: number) {
  if (value === null) return true;
  if (typeof value !== "string" || /\p{Cs}/u.test(value)) return false;
  const length = Array.from(value).length;
  return length >= min && length <= max;
}

// Only Reviews can create a pin. Bind the stored place to the same file,
// visible mark and immutable version before exposing any discussion entries.
async function storedMark(store: LensStoreTransport, scope: Scope, id: string, header: LensReadResult,
  raw: Record<string, unknown>, includeRemoved: boolean) {
  const { subject, key } = scope;
  check(raw && raw.kind === "file_mark" && raw.v === 1 && fileId(raw.fileId) === key);
  const { number, version, contentHash, page, rect } = raw;
  check(typeof number === "number" && Number.isSafeInteger(number) && number > 0
    && typeof version === "number" && Number.isInteger(version) && version >= 1 && version <= 100000
    && typeof page === "number" && Number.isInteger(page) && page >= 1 && page <= 100000
    && typeof contentHash === "string" && /^[0-9a-f]{64}$/.test(contentHash)
    && pinText(raw.key, 1, 2048) && pinText(raw.quote, 0, 8000));
  check(Array.isArray(rect) && rect.length === 4 && rect.every(Number.isFinite));
  const [x, y, width, height] = rect;
  check(x >= 0 && y >= 0 && width > 0 && height > 0 && x + width <= 1.0000001 && y + height <= 1.0000001);
  const mark = await store.read({ table: "review_marks", subject, limit: 1, filter: [
    { col: "thread_id", op: "eq", value: id }, { col: "file_id", op: "eq", value: key },
  ] });
  consistent(header, mark);
  const [pin] = mark.rows;
  check(!mark.truncated && mark.rows.length === 1 && pin.thread_id === id && pin.file_id === key
    && pin.mark_number === number && pin.version_number === version);
  if (pin.hidden === 1 && !includeRemoved) throw new HiddenReviewMark();
  check(pin.hidden === 0 || pin.hidden === 1);
  const versions = await store.read({ table: "review_versions", subject, limit: 1,
    columns: ["file_id", "version_number", "fingerprint"], filter: [
      { col: "file_id", op: "eq", value: key }, { col: "version_number", op: "eq", value: version },
    ] });
  consistent(header, versions);
  const [source] = versions.rows;
  check(!versions.truncated && versions.rows.length === 1 && source.file_id === key
    && source.version_number === version && source.fingerprint === contentHash);
  return { kind: "file_mark", key, value: {
    kind: "file_mark", v: 1, fileId: key, number, version, contentHash, page, rect, key: raw.key, quote: raw.quote,
    ...(scope.detached ? {} : { path: absolutePath(scope.path) }),
  } };
}

// A Board task can move. Its discussion stays on its original project and
// only an explicit list filter narrows the task's history by that project.
export function discussionFilters(scope: Scope, projectFilter?: string): LensFilter[] {
  const { kind, key, projectId } = scope;
  const filters: LensFilter[] = [
    { col: "subject_kind", op: "eq", value: kind },
    { col: "subject_version", op: "eq", value: 1 },
    { col: "subject_key", op: "eq", value: key },
  ];
  if (projectFilter !== undefined) {
    if (validateProjectId(projectFilter) !== projectFilter || (kind !== "task" && projectFilter !== projectId)) {
      throw new LensStoreError("conflict", "Discussion project changed");
    }
    filters.push({ col: "project_id", op: "eq", value: projectFilter });
  } else if (kind !== "task") {
    filters.push(projectId === null ? { col: "project_id", op: "is_null" } : { col: "project_id", op: "eq", value: projectId });
  }
  return filters;
}

/** Decode one authorized header, including review visibility, before loading its entries. */
export async function discussionHeader(store: LensStoreTransport, scope: Scope, id: string, header: LensReadResult,
  projectFilter?: string, purpose?: "history" | "receipt", closed?: ReadonlyMap<string, LensRow>): Promise<CommentThread> {
  const { subject, kind, key, projectId, subjectRef } = scope;
  const [row] = header.rows;
  check(!header.truncated && header.rows.length === 1 && row.id === id && row.subject_kind === kind
    && row.subject_version === 1 && row.subject_key === key);
  const storedProject = row.project_id;
  check((storedProject === null || (typeof storedProject === "string" && validateProjectId(storedProject) === storedProject))
    && (kind === "task" || storedProject === projectId) && (projectFilter === undefined || storedProject === projectFilter));
  check(typeof row.subject_json === "string");
  const raw = JSON.parse(row.subject_json);
  const descriptor = kind === "file_mark" ? await storedMark(store, scope, id, header, raw, purpose !== undefined)
    : kind === "file" && scope.detached
    ? { kind, key: raw.fileId, value: fileCapture(raw) }
    : validateSubject(kind === "file" ? { ...raw, path: scope.path } : raw);
  check(descriptor.kind === kind && descriptor.key === key);
  check(typeof row.ref_number === "number" && Number.isSafeInteger(row.ref_number) && row.ref_number > 0);
  const { state, title } = row;
  check(title === null || typeof title === "string");
  check((state === "open" || state === "closed") && (state === "open") === (row.closed_at === null));
  const ref = "TH-" + row.ref_number;
  let reason: string | null = null;
  if (state === "closed") {
    let closure = closed?.get(id);
    if (!closed) {
      const closures = await store.read({ subject, table: "comment_thread_closures", limit: 1,
        filter: [{ col: "thread_id", op: "eq", value: id }] });
      consistent(header, closures);
      check(!closures.truncated && closures.rows.length <= 1);
      [closure] = closures.rows;
    }
    if (closure) {
      check(closure.thread_id === id && closure.subject_kind === kind && closure.subject_key === key
        && typeof closure.reason === "string");
      reason = closure.reason;
    }
  }
  return {
    id, ref, subject_kind: kind, subject_key: key, subject: descriptor.value, subject_ref: subjectRef,
    project_id: storedProject, title, state, created_at: milliseconds(row.created_at),
    closed_at: row.closed_at === null ? null : milliseconds(row.closed_at), closed_reason: reason, entry_count: 0,
  };
}

export async function readDiscussion(
  store: LensStoreTransport, scope: Scope, id: string, entryLimit = 50, projectFilter?: string,
  purpose?: "history" | "receipt",
): Promise<CommentThreadPage & { subject: string; revision: number }> {
  const { subject } = scope;
  const header = await store.read({ table: "comment_threads", subject, limit: 1, filter: [
    { col: "id", op: "eq", value: id }, ...discussionFilters(scope, projectFilter),
  ] });
  if (!header.rows.length) throw new LensStoreError("not_found", "Discussion not found");
  const thread = await discussionHeader(store, scope, id, header, projectFilter, purpose);
  const snapshot = await entriesSnapshot(store, subject, thread, { limit: entryLimit });
  consistent(header, snapshot);
  // Entry numbers start at one and are append-only. This is always the newest page.
  const { entries, before } = snapshot.page;
  thread.entry_count = entries.at(-1)?.number ?? 0;
  return { subject, revision: header.revision, entries, entries_before: before, thread };
}
