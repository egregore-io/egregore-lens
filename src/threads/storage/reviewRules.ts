import type { RuleChange } from "./rules";
import { LensStoreError, type LensRow } from "./transport";

function refuse(reason: string): never {
  throw new LensStoreError("constraint_violation", reason);
}

function text(value: unknown, min: number, max = Infinity) {
  if (typeof value !== "string") return false;
  // SQLite length(TEXT) counts Unicode code points up to the first NUL.
  let length = 0;
  for (const char of value) {
    if (char === "\0") break;
    if (++length > max) return false;
  }
  return length >= min;
}

function between(value: unknown, min: number, max = Infinity): value is number {
  return typeof value === "number" && value >= min && value <= max;
}

function digest(value: unknown) {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

function fieldsValid(table: string, row: LensRow): boolean {
  switch (table) {
    case "review_files":
      return digest(row.disk_sha256) && text(row.disk_stamp, 1, 256)
        && Number.isInteger(row.former_mark_numbers) && between(row.former_mark_numbers, 0);
    case "review_versions":
      return Number.isInteger(row.version_number) && between(row.version_number, 1)
        && digest(row.fingerprint) && digest(row.content_sha256)
        && Number.isInteger(row.byte_size) && between(row.byte_size, 0, 52428800)
        && text(row.mime_type, 3, 127) && row.storage_kind === "local_cas" && row.blob_ref === row.content_sha256
        && between(row.edits_from, 1, row.version_number) && text(row.author_label, 1, 120)
        && ["initial", "manual", "ai_accepted", "auto_before_send", "restore", "return"].some(k => row.kind === k)
        && text(row.summary, 0, 500) && between(row.merged_count, 1);
    case "review_text_edits":
      return between(row.ordinal, 0, 511) && text(row.text_key, 1, 2048) && between(row.page, 1, 100000)
        && text(row.before_text, 0, 16000) && text(row.after_text, 0, 16000);
    case "review_marks":
      return between(row.mark_number, 1) && between(row.repeat_through_entry, 0)
        && (row.addressed_entry == null || (between(row.addressed_entry, 1) && row.addressed_version != null))
        && (row.resend_entry == null || between(row.resend_entry, 1)) && (row.hidden === 0 || row.hidden === 1);
    case "review_sends":
      return between(row.entry_number, 1) && text(row.content_sha256, 64, 64);
    case "review_returns":
      return Number(row.base_version) < Number(row.version_number) && text(row.agent_source, 1) && text(row.agent_id, 1);
    case "review_answers":
      return text(row.message_provider, 1) && text(row.message_id, 1) && between(row.entry_number, 1)
        && text(row.content_sha256, 64, 64) && (row.returned_sha256 == null || text(row.returned_sha256, 64, 64))
        && (row.returned_size == null) === (row.returned_sha256 == null);
    case "review_suggestions":
      return text(row.author_label, 1, 120) && text(row.summary, 0, 1000) && text(row.base_sha256, 64, 64)
        && ["text_replace", "text_insert", "highlight", "whiteout", "form_value", "note", "pdf_patch"].some(k => row.kind === k)
        && between(row.page, 1, 100000) && text(row.before_text, 0, 16000) && text(row.after_text, 0, 16000)
        && text(row.anchor_key, 0, 2048) && typeof row.payload_json === "string"
        && new TextEncoder().encode(row.payload_json).length <= 524288
        && ["pending", "accepted", "rejected"].some(status => row.status === status);
    default:
      return true;
  }
}

function canSend(send: LensRow, rows: RuleChange["rows"]) {
  if (!rows("review_versions").some(v => v.file_id === send.file_id && v.version_number === send.version_number
    && v.content_sha256 === send.content_sha256)) return false;
  const thread = rows("comment_threads").find(t => t.id === send.thread_id && t.subject_key === send.file_id);
  if (!thread) return false;
  if (thread.subject_kind !== "file") {
    return rows("review_marks").some(mark => mark.thread_id === send.thread_id && mark.file_id === send.file_id);
  }
  const entry = rows("comment_entries").find(e => e.thread_id === send.thread_id && e.number === send.entry_number);
  return !!entry && !rows("comment_entry_recipients").some(r => r.entry_id === entry.id);
}

function changed(before: LensRow, after: LensRow, keys: string[]) {
  return keys.some(key => (before[key] ?? null) !== (after[key] ?? null));
}

function canChangeVersion(before: LensRow, after: LensRow, rows: RuleChange["rows"]) {
  if (changed(before, after, ["file_id", "version_number", "kind", "author_label", "created_at", "mime_type", "edits_from"])) return false;
  if (!changed(before, after, ["content_sha256", "merged_count"])) {
    return !changed(before, after, ["byte_size", "fingerprint"]);
  }
  const file = (r: LensRow) => r.file_id === before.file_id;
  const same = (r: LensRow) => file(r) && r.version_number === before.version_number;
  return before.kind === "manual" && after.merged_count === Number(before.merged_count) + 1
    && !rows("review_versions").some(r => file(r) && Number(r.version_number) > Number(before.version_number))
    && !rows("review_text_edits").some(same)
    && !rows("review_marks").some(r => file(r) && [r.version_number, r.kept_version, r.addressed_version].includes(before.version_number))
    && !rows("review_sends").some(same)
    && !rows("review_suggestions").some(r => file(r) && r.base_sha256 === before.content_sha256);
}

/** Every lookup sees earlier steps of the same guarded batch. */
export function reviewRules({ table, before, after, rows }: RuleChange): void {
  if (after && !fieldsValid(table, after)) refuse("Invalid fields in " + table);
  if (!before && after) {
    if (table === "review_versions") {
      const latest = rows(table).reduce((max, row) =>
        row.file_id === after.file_id ? Math.max(max, Number(row.version_number)) : max, 0);
      if (after.version_number !== latest + 1) refuse("a review version is added after the newest one");
    }
    if (table === "review_sends" && !canSend(after, rows)) {
      refuse("a send is about a version of its own file and is bound before it goes out");
    }
    return;
  }
  if (!before) return;
  if (!after) {
    switch (table) {
      case "review_text_edits": refuse("the text edits of a review version are kept");
      case "review_sends": refuse("what was sent is kept");
      case "review_answers": refuse("what became of a message is kept");
      case "review_versions": refuse("review versions are kept");
    }
    return;
  }
  switch (table) {
    case "review_text_edits": refuse("the text edits of a review version are frozen");
    case "review_sends": refuse("a send stays bound to its version");
    case "review_returns": refuse("who returned a version is fixed");
    case "review_answers": refuse("what became of a message is fixed");
    case "review_marks":
      if (before.hidden === 1 || changed(before, after, ["thread_id", "file_id", "mark_number", "version_number"])
        || Number(after.repeat_through_entry) < Number(before.repeat_through_entry)) {
        refuse("a review mark keeps its place, and a removed one stays removed");
      }
      break;
    case "review_suggestions":
      if (changed(before, after, ["id", "file_id", "thread_id", "author_label", "summary", "base_sha256", "kind",
        "page", "rect_json", "before_text", "after_text", "anchor_key", "payload_json", "created_at"])) {
        refuse("a suggestion only changes its status");
      }
      break;
    case "review_versions":
      if (!canChangeVersion(before, after, rows)) refuse("a review version that something points at does not change");
      break;
  }
}
