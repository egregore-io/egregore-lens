import type { ReviewSuggestion, ReviewTextEdit, ReviewVersion, ReviewVersionKind } from "../runtime/types/reviews";
import { LensStoreError, type LensFilter, type LensReadRequest, type LensReadResult, type LensRow,
  type LensStoreTransport, type LensWriteOp } from "../threads/storage/transport";

export const eq = (col: string, value: unknown): LensFilter => ({ col, op: "eq", value });
export const one = { min: 1, max: 1 };
export const insert = (table: string, row: LensRow): LensWriteOp => ({ table, op: "insert", row, expectChanges: one });
export const newId = () => crypto.randomUUID().replace(/-/g, "");

export function check(ok: unknown): asserts ok {
  if (!ok) throw new LensStoreError("invalid_response", "Invalid review rows");
}
const number = (value: unknown, least = 1): number => {
  check(typeof value === "number" && Number.isSafeInteger(value) && value >= least);
  return value;
};
const text = (value: unknown): string => {
  check(typeof value === "string");
  return value;
};
export const milliseconds = (value: unknown) => {
  check(typeof value === "number" && Number.isFinite(value));
  return Math.trunc(value * 1000);
};

/** Reads that must all see one state of the review. Rows come in pages that fit a frame. */
export function reader(store: Pick<LensStoreTransport, "read">, subject: string) {
  let first: LensReadResult | undefined;
  async function read(request: Omit<LensReadRequest, "subject">) {
    const page = await store.read({ subject, ...request });
    first ??= page;
    if (page.revision !== first.revision || page.bootEpoch !== first.bootEpoch) {
      throw new LensStoreError("conflict", "The review changed while it was read");
    }
    return page;
  }
  return {
    /** A store for the parts of Threads that read for themselves, held to the same state. */
    store: { read: (request: LensReadRequest) => { check(request.subject === subject); return read(request); } },
    revision: () => { check(first); return first.revision; },
    async all(table: string, filter: LensFilter[], orderBy: LensReadRequest["orderBy"], limit = 500, columns?: readonly string[]) {
      const rows: LensRow[] = [];
      for (;;) {
        const page = await read({ table, filter, orderBy, limit, offset: rows.length, ...(columns && { columns }) });
        check(!page.truncated || page.rows.length > 0);
        rows.push(...page.rows);
        if (!page.truncated) return rows;
      }
    },
    async first(table: string, filter: LensFilter[], orderBy?: LensReadRequest["orderBy"], columns?: readonly string[]): Promise<LensRow | undefined> {
      return (await read({ table, filter, orderBy, limit: 1, ...(columns && { columns }) })).rows[0];
    },
  };
}
export type Reader = ReturnType<typeof reader>;

export type StoredVersion = ReviewVersion & Readonly<{ byteSize: number; mimeType: string; editsFrom: number }>;

function edit(row: LensRow): ReviewTextEdit {
  const anchor = JSON.parse(text(row.anchor_json)) as ReviewTextEdit["anchor"];
  return { key: text(row.text_key), page: number(row.page), before: text(row.before_text), after: text(row.after_text), anchor };
}

/** An edit that puts the first text back is none. A text edited again keeps its place in the list. */
export function applyEdits(edits: readonly ReviewTextEdit[], changes: readonly ReviewTextEdit[]): ReviewTextEdit[] {
  const byKey = new Map(edits.map((item) => [item.key, item]));
  for (const change of changes) {
    if (change.before === change.after) byKey.delete(change.key);
    else byKey.set(change.key, change);
  }
  return [...byKey.values()];
}

export async function readVersions(db: Reader, fileId: string): Promise<StoredVersion[]> {
  const rows = await db.all("review_versions", [eq("file_id", fileId)], [{ col: "version_number" }]);
  // A page of these is small enough for one frame even when every text is as long as it may be.
  const changed = new Map<number, ReviewTextEdit[]>();
  for (const row of await db.all("review_text_edits", [eq("file_id", fileId)], [{ col: "version_number" }, { col: "ordinal" }], 40)) {
    const version = number(row.version_number);
    changed.set(version, [...changed.get(version) ?? [], edit(row)]);
  }
  const versions: StoredVersion[] = [];
  for (const [index, row] of rows.entries()) {
    const at = number(row.version_number);
    const editsFrom = number(row.edits_from);
    check(row.file_id === fileId && at === index + 1 && editsFrom <= at && row.storage_kind === "local_cas");
    const edits = applyEdits(editsFrom < at ? versions[index - 1].edits : [], changed.get(at) ?? []);
    versions.push({
      number: at, hash: text(row.fingerprint), source_hash: text(row.content_sha256), author: text(row.author_label),
      created_at: milliseconds(row.created_at), updated_at: milliseconds(row.updated_at), edits,
      texts: Object.fromEntries(edits.map((item) => [item.key, item.after])), kind: text(row.kind) as ReviewVersionKind,
      summary: text(row.summary), merged_count: number(row.merged_count),
      byteSize: number(row.byte_size, 0), mimeType: text(row.mime_type), editsFrom,
    });
  }
  return versions;
}

export type StoredMark = Readonly<{
  threadId: string; number: number; version: number; kept: number | null;
  addressed: number | null; addressedEntry: number | null; repeatThrough: number; resendEntry: number | null;
}>;

export async function readMarks(db: Reader, fileId: string): Promise<StoredMark[]> {
  const maybe = (value: unknown) => (value === null ? null : number(value));
  const rows = await db.all("review_marks", [eq("file_id", fileId), eq("hidden", 0)], [{ col: "mark_number" }]);
  return rows.map((row) => {
    check(row.file_id === fileId);
    return {
      threadId: text(row.thread_id), number: number(row.mark_number), version: number(row.version_number),
      kept: maybe(row.kept_version), addressed: maybe(row.addressed_version), addressedEntry: maybe(row.addressed_entry),
      repeatThrough: number(row.repeat_through_entry, 0), resendEntry: maybe(row.resend_entry),
    };
  });
}

const LISTED = ["id", "file_id", "thread_id", "author_label", "summary", "base_sha256", "kind", "page", "rect_json",
  "before_text", "after_text", "anchor_key", "status", "created_at", "updated_at"];
/** By suggestion. What a suggestion says never changes, so it is read once. */
export type SuggestionDetails = Map<string, Record<string, unknown>>;

/**
 * The list comes without the details, which can be half a megabyte each. Those not known yet
 * follow a few at a time. Every page fits one frame, also when all of it has to be escaped twice.
 */
export async function readSuggestions(db: Reader, { fileId, path }: { fileId: string; path: string },
  details: SuggestionDetails): Promise<ReviewSuggestion[]> {
  const rows = await db.all("review_suggestions", [eq("file_id", fileId)], [{ col: "created_at" }, { col: "id" }], 40, LISTED);
  const missing = rows.map((row) => text(row.id)).filter((id) => !details.has(id));
  for (let from = 0; from < missing.length; from += 8) {
    const ids = missing.slice(from, from + 8);
    for (const row of await db.all("review_suggestions", [eq("file_id", fileId), { col: "id", op: "in", value: ids }], [{ col: "id" }], 8,
      ["id", "payload_json"])) details.set(text(row.id), JSON.parse(text(row.payload_json)) as Record<string, unknown>);
  }
  return rows.map((row) => {
    check(row.file_id === fileId && (row.thread_id === null || typeof row.thread_id === "string"));
    const payload = details.get(text(row.id));
    check(payload);
    return {
      id: text(row.id), path, thread_id: row.thread_id, author: text(row.author_label), summary: text(row.summary),
      base_hash: text(row.base_sha256), kind: text(row.kind) as ReviewSuggestion["kind"], page: number(row.page),
      rect: row.rect_json === null ? null : JSON.parse(text(row.rect_json)) as ReviewSuggestion["rect"],
      before_text: text(row.before_text), after_text: text(row.after_text), anchor_key: text(row.anchor_key),
      payload, status: text(row.status) as ReviewSuggestion["status"],
      created_at: milliseconds(row.created_at), updated_at: milliseconds(row.updated_at),
    };
  });
}
