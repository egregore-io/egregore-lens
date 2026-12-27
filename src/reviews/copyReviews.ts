/**
 * The reviews of the former store as rows of the shared one. Reads no clock, makes no ID and writes
 * nothing: the same snapshot with the same contents gives the same rows, so an interrupted copy can go on.
 *
 * What cannot come along is listed in `leftBehind`, without a word of its text. A comment is never dropped
 * here. The rows go in after the file identities, in the order of `reviews.sql`: marks after their
 * discussions, and sends before the recipients of the comments.
 */
import type { LensRow } from "../threads/storage/transport";
import type { ReviewTextEdit } from "../runtime/types/reviews";
import { StoredVersionError } from "./host";
import { hashOf, mediaOf, MOST_DETAIL_BYTES, MOST_EDITS, place } from "./input";
import { applyEdits } from "./rows";

export type FormerTables = Readonly<Record<string, readonly LensRow[]>>;
type ContentFault = "content_missing" | "content_damaged";
/** By SHA-256: the size of a checked file, or why there is none. */
export type CheckedContents = Map<string, number | ContentFault>;
export type LeftBehind = Readonly<{ table: string; key: string; field: string | null; reason: string }>;
export type PinPlace = Readonly<{ kind: "pin"; subject: LensRow; reason?: ContentFault }
  | { kind: "whole_file"; quote: string; reason: string }>;
const TABLES = ["review_files", "review_versions", "review_text_edits", "review_marks", "review_sends", "review_suggestions"] as const;
export type CopiedReviews = Readonly<{
  rows: Record<typeof TABLES[number], LensRow[]>;
  places: Map<string, PinPlace>;
  /** Hashes of `<file>.review.json` as Lens wrote it before. */
  exportNotes: { fileId: string; hashes: string[] }[];
  leftBehind: LeftBehind[];
}>;

/**
 * Before the old store is locked, and once more under the lock for what is new since. Every content is read
 * by the type of its file, checked against its hash and kept, one at a time. A checked one is not read again.
 */
export async function checkContents(versions: readonly LensRow[], readStored: (path: string, sha256: string) => Promise<Uint8Array | null>,
  keep: (bytes: Uint8Array) => Promise<unknown>, checked: CheckedContents = new Map()): Promise<CheckedContents> {
  const tried = new Set<string>();
  for (const { path, blob } of versions) {
    const sha256 = String(blob);
    const once = sha256 + /\.[^./\\]*$/.exec(String(path))?.[0].toLowerCase();
    if (typeof checked.get(sha256) === "number" || tried.has(once)) continue;
    tried.add(once);
    let bytes: Uint8Array | null = null;
    let fault: ContentFault = "content_missing";
    try {
      bytes = await readStored(String(path), sha256);
      if (bytes && await hashOf(bytes) !== sha256) [bytes, fault] = [null, "content_damaged"];
    } catch (error) {
      if (!(error instanceof StoredVersionError)) throw error;
      if (error.reason === "damaged") fault = "content_damaged";
    }
    if (bytes) {
      await keep(bytes);
      checked.set(sha256, bytes.byteLength);
    } else if (checked.get(sha256) !== "content_damaged") checked.set(sha256, fault);
  }
  return checked;
}

const isHash = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const isTime = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const isCount = (value: unknown, least = 1): value is number => Number.isSafeInteger(value) && (value as number) >= least;
const isPage = (value: unknown) => isCount(value) && value <= 100_000;
const fits = (value: unknown, most: number, least = 0): value is string => typeof value === "string" && value.length >= least
  && (value.length <= most || Array.from(value).length <= most);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const VERSION_KINDS = ["initial", "manual", "ai_accepted", "auto_before_send", "restore", "return"];
const SUGGESTION_KINDS = ["text_replace", "text_insert", "highlight", "whiteout", "form_value", "note", "pdf_patch"];
const NO_HASH = "0".repeat(64);

function parsed(value: unknown): unknown {
  try {
    return JSON.parse(String(value));
  } catch {
    return undefined;
  }
}
const isObject = (value: unknown): value is LensRow => !!value && typeof value === "object" && !Array.isArray(value);
const objectOf = (value: unknown): LensRow | null => {
  const object = parsed(value);
  return isObject(object) ? object : null;
};

type History = { path: string; versions: LensRow[]; document?: LensRow; highest: number;
  /** Former number -> number here, for versions and by how much for pins. */
  numbers: Map<unknown, number>; pinsBefore: number };

export function reviewRowsForCopy({ tables, fileIds, contents }: {
  tables: FormerTables; fileIds: ReadonlyMap<string, string>; contents: ReadonlyMap<string, number | ContentFault>;
}): CopiedReviews {
  const rows = Object.fromEntries(TABLES.map((name) => [name, []])) as unknown as CopiedReviews["rows"];
  const places: CopiedReviews["places"] = new Map();
  const exportNotes: CopiedReviews["exportNotes"] = [];
  const leftBehind: LeftBehind[] = [];
  const leave = (table: string, key: string, field: string | null, reason: string) => { leftBehind.push({ table, key, field, reason }); };
  const former = (name: string) => tables[name] ?? [];
  /** The version must come for the sake of the ones after it, so an impossible name is only shortened. */
  const label = (value: unknown, table: string, key: string, most: number, none: string) => {
    if (fits(value, most, none.length ? 1 : 0)) return value;
    leave(table, key, none.length ? "author" : "summary", "value_not_allowed");
    return typeof value === "string" && value ? Array.from(value).slice(0, most).join("") : none;
  };

  const histories = new Map<string, History>();
  /** Never named in the error: a path is private. */
  function history(name: string, position: number, path: unknown): History {
    const key = String(path);
    if (!fileIds.has(key)) throw new Error(`No file ID for ${name} row ${position + 1} of the snapshot`);
    let known = histories.get(key);
    if (!known) histories.set(key, known = { path: key, versions: [], highest: 0, numbers: new Map(), pinsBefore: 0 });
    return known;
  }
  for (const [at, row] of former("review_documents").entries()) {
    const known = history("review_documents", at, row.path);
    known.document = row;
    if (isCount(row.highest_mark_number)) known.highest = row.highest_mark_number;
  }
  for (const [at, row] of former("review_versions").entries()) history("review_versions", at, row.path).versions.push(row);
  const marks = new Map<unknown, LensRow>();
  for (const [at, row] of former("review_marks").entries()) {
    const known = history("review_marks", at, row.path);
    known.highest = Math.max(known.highest, Number(row.number));
    marks.set(row.thread_id, row);
  }

  // Two former names of one file are one review now. Its newest history comes last and keeps its end.
  const files = new Map<string, History[]>();
  for (const item of histories.values()) {
    const fileId = fileIds.get(item.path)!;
    files.set(fileId, [...files.get(fileId) ?? [], item]);
  }
  const lastChange = ({ versions }: History) => Math.max(-Infinity, ...versions.map((row) => Number(row.updated_at ?? row.created_at)));
  for (const [fileId, group] of [...files].sort(([a], [b]) => byText(a, b))) {
    const filled = group.filter(({ versions }) => versions.length).map((item) => ({ item, at: lastChange(item) }))
      .sort((a, b) => a.at - b.at || byText(a.item.path, b.item.path)).map(({ item }) => item);
    let pins = 0;
    for (const item of group) if (!item.versions.length) pins = Math.max(pins, item.highest);
    let count = 0;
    const versionRows: LensRow[] = [];
    for (const item of filled) {
      item.pinsBefore = pins;
      pins += item.highest;
      item.versions.sort((a, b) => Number(a.number) - Number(b.number));
      const first = count + 1;
      let edits: ReviewTextEdit[] = [];
      for (const row of item.versions) {
        const number = ++count;
        item.numbers.set(row.number, number);
        const key = fileId + "#" + number;
        if (row.number !== number) leave("review_versions", key, "number", "renumbered");
        const previous = number > first ? versionRows.at(-1) : undefined;
        const hash = isHash(row.blob) ? row.blob : NO_HASH;
        const content = isHash(row.blob) ? contents.get(row.blob) : "content_missing";
        if (content === undefined) throw new Error("A saved version was not checked before the copy");
        if (typeof content !== "number") leave("review_versions", key, "content", content);
        if (!VERSION_KINDS.includes(String(row.kind ?? "manual"))) leave("review_versions", key, "kind", "value_not_allowed");
        const created = isTime(row.created_at) ? row.created_at : 0;
        const wanted = editsOf(row.edits, key);
        const changes = changesOf(wanted, edits, key, previous?.content_sha256 === hash && edits.length > 0);
        edits = wanted;
        versionRows.push({
          file_id: fileId, version_number: number, fingerprint: isHash(row.hash) ? row.hash : hash, content_sha256: hash,
          byte_size: typeof content === "number" ? content : 0, mime_type: typeOf(item.path, key), storage_kind: "local_cas", blob_ref: hash,
          edits_from: changes.onTop ? previous!.edits_from : number,
          author_label: label(row.author, "review_versions", key, 120, "Unknown"),
          kind: VERSION_KINDS.includes(String(row.kind)) ? row.kind : "manual",
          summary: label(row.summary ?? "", "review_versions", key, 500, ""), merged_count: isCount(row.merged_count) ? row.merged_count : 1,
          created_at: created, updated_at: isTime(row.updated_at) ? row.updated_at : created,
        });
        for (const [ordinal, edit] of changes.list.entries()) {
          rows.review_text_edits.push({ file_id: fileId, version_number: number, ordinal, text_key: edit.key, page: edit.page,
            before_text: edit.before, after_text: edit.after, anchor_json: JSON.stringify(edit.anchor) });
        }
      }
      if (isHash(item.document?.sidecar_hash)) {
        const note = exportNotes.at(-1);
        if (note?.fileId === fileId) note.hashes.push(item.document.sidecar_hash);
        else exportNotes.push({ fileId, hashes: [item.document.sidecar_hash] });
      }
    }
    if (!filled.length) {
      leave("review_documents", fileId, null, "no_versions");
      continue;
    }
    const seen = filled.at(-1)!.document;
    const known = isHash(seen?.disk_hash) && fits(seen.disk_stamp, 256, 1);
    if (!known) leave("review_documents", fileId, "disk_stamp", "value_not_allowed");
    // An unknown stamp only means that the file is looked at once more.
    rows.review_files.push({ file_id: fileId, disk_sha256: known ? seen!.disk_hash : versionRows.at(-1)!.content_sha256,
      disk_stamp: known ? seen!.disk_stamp : "unknown", former_mark_numbers: pins,
      updated_at: versionRows.reduce((latest, row) => Math.max(latest, row.updated_at as number), 0) });
    for (const row of versionRows) rows.review_versions.push(row);
  }

  function typeOf(path: string, key: string) {
    try {
      return mediaOf(path).mime;
    } catch {
      leave("review_versions", key, "type", "value_not_allowed");
      return "application/octet-stream";
    }
  }

  function editsOf(raw: unknown, key: string): ReviewTextEdit[] {
    const list = parsed(raw);
    if (!Array.isArray(list)) {
      leave("review_versions", key, "edits", "unreadable");
      return [];
    }
    const good = list.filter((item): item is ReviewTextEdit => isObject(item) && fits(item.key, 2048, 1) && isPage(item.page)
      && fits(item.before, 16000) && fits(item.after, 16000) && item.before !== item.after && isObject(item.anchor))
      .map(({ key, page, before, after, anchor }) => ({ key, page, before, after, anchor }));
    if (good.length < list.length) leave("review_versions", key, "edits", "value_not_allowed");
    return good;
  }

  /** What this version changed, when that gives back its very list; otherwise the whole list. */
  function changesOf(wanted: ReviewTextEdit[], before: ReviewTextEdit[], key: string, sameBytes: boolean) {
    if (!wanted.length) return { onTop: false, list: [] };
    if (sameBytes) {
      const now = new Set(wanted.map((item) => item.key)), old = new Map(before.map((item) => [item.key, item]));
      const list = [...before.filter((item) => !now.has(item.key)).map((item) => ({ ...item, after: item.before })),
        ...wanted.filter((item) => !same(item, old.get(item.key)))];
      if (list.length <= MOST_EDITS && same(applyEdits(before, list), wanted)) return { onTop: true, list };
    }
    if (wanted.length > MOST_EDITS) leave("review_versions", key, "edits", "too_many");
    return { onTop: false, list: wanted.slice(0, MOST_EDITS) };
  }

  const versionAt = new Map(rows.review_versions.map((row) => [row.file_id + "#" + row.version_number, row]));
  /** The version that a former number of this path means here. */
  const versionOf = (path: unknown, number: unknown) => {
    const at = histories.get(String(path))?.numbers.get(number);
    return at === undefined ? undefined : versionAt.get(fileIds.get(String(path)) + "#" + at);
  };

  const through = new Map(former("review_repeat").map((row) => [row.thread_id, row.through_entry]));
  const threads = new Map(former("comment_threads").map((row) => [row.id, row]));
  /** The file a discussion belongs to. Two names of one file are the same; an old row may still point elsewhere. */
  const fileOf = (threadId: unknown) => fileIds.get(String(threads.get(threadId)?.subject_key));
  for (const thread of threads.values()) {
    if (thread.subject_kind !== "file_mark") continue;
    const id = String(thread.id), mark = marks.get(id), old = objectOf(thread.subject_json);
    const quote = typeof old?.quote === "string" ? old.quote : "";
    const wholeFile = (reason: string) => {
      places.set(id, { kind: "whole_file", quote, reason });
      leave("review_marks", id, null, reason);
    };
    if (!mark) { wholeFile("mark_missing"); continue; }
    const fileId = fileIds.get(String(mark.path))!;
    if (fileId !== fileOf(id)) { wholeFile("other_file"); continue; }
    const removed = mark.hidden !== 0;
    let version = versionOf(mark.path, old?.version);
    let at: LensRow | null = null;
    try {
      const { page, rect, key, quote } = place(old as Parameters<typeof place>[0]);
      at = { page, rect, key, quote };
    } catch { /* No such place on any page. */ }
    let fault = !version ? "version_missing" : version.fingerprint !== old?.contentHash ? "version_changed"
      : !at || old?.number !== mark.number || !isCount(mark.number) ? "place_invalid" : null;
    if (fault && removed) {
      // A pin that the person took away stays away. Nobody sees its place any more.
      version ??= versionOf(mark.path, histories.get(String(mark.path))?.versions.at(-1)?.number);
      at ??= { page: 1, rect: [0, 0, 1, 1], key: null, quote: null };
      if (version && isCount(mark.number)) {
        leave("review_marks", id, "place", fault);
        fault = null;
      }
    }
    if (fault) { wholeFile(fault); continue; }
    const number = Number(mark.number) + histories.get(String(mark.path))!.pinsBefore;
    if (number !== mark.number) leave("review_marks", id, "number", "renumbered");
    const link = (field: "kept_version" | "addressed_version") => {
      const target = mark[field] === null ? null : versionOf(mark.path, mark[field])?.version_number;
      if (target === undefined) leave("review_marks", id, field, "version_missing");
      return target ?? null;
    };
    const addressed = link("addressed_version");
    const answered = addressed !== null && isCount(mark.addressed_entry) ? mark.addressed_entry : null;
    if (answered !== mark.addressed_entry) leave("review_marks", id, "addressed_entry", "version_missing");
    const repeat = through.get(id) ?? 0;
    rows.review_marks.push({ thread_id: id, file_id: fileId, mark_number: number, version_number: version!.version_number,
      kept_version: link("kept_version"), addressed_version: addressed, addressed_entry: answered,
      repeat_through_entry: isCount(repeat, 0) ? repeat : 0, resend_entry: null, hidden: removed ? 1 : 0 });
    const content = isHash(version!.content_sha256) ? contents.get(version!.content_sha256) : undefined;
    places.set(id, { kind: "pin", subject: { kind: "file_mark", v: 1, fileId, version: version!.version_number,
      contentHash: version!.fingerprint, number, ...at }, ...(typeof content === "string" && { reason: content }) });
  }

  const entries = new Set(former("comment_entries").map((row) => row.thread_id + "#" + row.number));
  for (const row of former("review_send_versions")) {
    const key = row.thread_id + "#" + row.entry_number;
    const version = versionOf(marks.get(row.thread_id)?.path ?? threads.get(row.thread_id)?.subject_key, row.version);
    const reason = !version ? "version_missing" : version.file_id !== fileOf(row.thread_id) ? "other_file" : (row.source_hash ?? version.content_sha256) !== version.content_sha256 ? "version_changed"
      : !entries.has(key) ? "comment_missing" : null;
    if (reason) leave("review_send_versions", key, null, reason);
    else rows.review_sends.push({ thread_id: row.thread_id, entry_number: row.entry_number, file_id: version!.file_id,
      version_number: version!.version_number, content_sha256: version!.content_sha256 });
  }

  for (const [at, row] of former("review_suggestions").entries()) {
    const id = String(row.id), fileId = fileIds.get(String(row.path));
    if (!fileId) throw new Error(`No file ID for review_suggestions row ${at + 1} of the snapshot`);
    const payload = String(row.payload_json || "{}");
    const wrong = ([["file", files.get(fileId)?.some(({ versions }) => versions.length)], ["base_hash", isHash(row.base_hash)],
      ["kind", SUGGESTION_KINDS.includes(String(row.kind))], ["page", isPage(row.page)], ["summary", fits(row.summary, 1000)],
      ["rect_json", row.rect_json === null || objectOf(row.rect_json)], ["before_text", fits(row.before_text, 16000)],
      ["after_text", fits(row.after_text, 16000)], ["anchor_key", fits(row.anchor_key, 2048)],
      ["payload_json", new TextEncoder().encode(payload).length <= MOST_DETAIL_BYTES && objectOf(payload)],
      ["status", ["pending", "accepted", "rejected"].includes(String(row.status))],
      ["created_at", isTime(row.created_at) && isTime(row.updated_at)]] as const).find(([, ok]) => !ok);
    if (wrong) {
      leave("review_suggestions", id, wrong[0], "value_not_allowed");
      continue;
    }
    const thread = row.thread_id !== null && fileOf(row.thread_id) === fileId ? row.thread_id : null;
    if (thread !== row.thread_id) leave("review_suggestions", id, "thread_id", threads.has(row.thread_id) ? "other_file" : "discussion_missing");
    rows.review_suggestions.push({ id, file_id: fileId, thread_id: thread, author_label: label(row.author, "review_suggestions", id, 120, "Unknown"),
      summary: row.summary, base_sha256: row.base_hash, kind: row.kind, page: row.page, rect_json: row.rect_json,
      before_text: row.before_text, after_text: row.after_text, anchor_key: row.anchor_key, payload_json: payload,
      status: row.status, created_at: row.created_at, updated_at: row.updated_at });
  }
  return { rows, places, exportNotes, leftBehind };
}
