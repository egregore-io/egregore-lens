import type { RuleChange } from "./rules";
import { LensStoreError, type LensRow } from "./transport";

const frozen = new Map([
  ["comment_entries", "comments are append-only"],
  ["comment_entry_attachments", "a comment attachment is frozen"],
  ["comment_entry_recipients", "a comment recipient snapshot is frozen"],
  ["comment_entry_receipts", "comment receipts are append-only"],
  ["comment_entry_admissions", "a comment admission is frozen"],
  ["comment_file_owner_envelopes", "a file owner delivery envelope is frozen"],
  ["lens_store_identity", "the store identity never changes"],
]);

function requireRule(condition: boolean, message: string) {
  if (!condition) throw new LensStoreError("constraint_violation", message);
}

function same(a: LensRow, b: LensRow, fields: readonly string[]) {
  return fields.every(field => (a[field] ?? null) === (b[field] ?? null));
}

const address = ["thread_id", "project_id", "kind", "source", "target_id"];
const binding = [...address, "id", "request_id", "entry_recipient_id", "entry_id", "store_identity_id",
  "profile_binding", "authority_kind", "authority_account_uid", "authority_ref", "link_id", "label",
  "digest", "issued_at_ms", "expires_at_ms"];

export function threadRules(change: RuleChange): void {
  const { table, before, after, rows } = change;
  if (!after) {
    requireRule(table !== "lens_store_identity", "the store identity is never deleted");
    requireRule(table !== "file_identities", "detach a file identity instead of deleting it");
    return;
  }
  if (before) {
    const message = frozen.get(table);
    if (message) throw new LensStoreError("constraint_violation", message);
    if (table === "comment_thread_recipients") {
      requireRule(before.removed_at == null && after.removed_at != null &&
        same(before, after, [...address, "id", "added_at"]), "comment thread recipients change only by tombstone");
    }
    if (table === "comment_reply_capabilities") {
      requireRule(before.state === "issued" && (after.state === "consumed" || after.state === "revoked") &&
        same(before, after, binding), "reply capabilities change only from issued to consumed or revoked");
    }
  }
  requireRule(validRow(table, after), "Invalid row for " + table);
  if (table === "comment_thread_recipients" && after.removed_at == null) {
    requireRule(!rows(table).some(row => row.removed_at == null && same(row, after, address)),
      "recipient already active");
  }
  if (table === "file_identities") fileRules(before, after, rows(table));
}

function fileRules(before: LensRow | null, after: LensRow, files: readonly LensRow[]) {
  if (!before) {
    requireRule(after.revision === 1 && after.location != null && !files.some(file => file.file_id === after.file_id),
      "expected a new file identity and available location");
  } else {
    const adopted = !same(before, after, ["project_id"]);
    const moved = !same(before, after, ["location", "path"]);
    requireRule(after.file_id === before.file_id &&
      (!adopted || (before.project_id == null && before.location != null && !moved)),
      "only an attached unscoped file can be adopted in place");
    requireRule(after.revision === Number(before.revision) + Number(adopted || moved),
      "advance the revision once for each file relocation or adoption");
  }
  // A project-less identity reserves the location across all projects.
  if (after.location != null && files.some(file => file.file_id !== after.file_id && file.location === after.location &&
    (file.project_id == null || after.project_id == null || file.project_id === after.project_id))) {
    throw new LensStoreError("file_identity_conflict", "file location already occupied",
      { table: "file_identities", cause: "location_conflict" });
  }
}

function integer(value: unknown, min = 0): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min;
}

function text(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value[0] !== "\0";
}

function oneOf(value: unknown, ...allowed: string[]) {
  return typeof value === "string" && allowed.includes(value);
}

function validCapability(r: LensRow) {
  if (!integer(r.issued_at_ms) || r.expires_at_ms !== r.issued_at_ms + 86_400_000 ||
    (r.authority_kind === "host_local_user" && r.authority_ref != null)) return false;
  if (r.state === "issued") return r.state_at_ms == null && r.revoked_reason == null &&
    r.reply_entry_id == null && r.submission_digest == null;
  if (!integer(r.state_at_ms, r.issued_at_ms)) return false;
  if (r.state === "consumed") return r.revoked_reason == null && r.reply_entry_id != null && r.submission_digest != null;
  return r.state === "revoked" && r.reply_entry_id == null && r.submission_digest == null &&
    oneOf(r.revoked_reason, "thread_closed", "cancelled", "target_deleted", "access_revoked", "recipient_removed");
}

// Shape constraints formerly installed by threads_schema.sql. The schema still
// supplies types, defaults, non-null columns and ordinary unique keys.
function validRow(table: string, r: LensRow): boolean {
  switch (table) {
    case "ref_counters": return integer(r.value);
    case "comment_threads": return integer(r.subject_version, 1) && oneOf(r.state, "open", "closed") &&
      (r.state === "closed") === (r.closed_at != null);
    case "comment_entries": {
      const relay = r.source === "relay";
      const door = r.source === "local_reply_door";
      return integer(r.number, 1) && oneOf(r.kind, "note", "ask", "reply", "system") &&
        oneOf(r.author_type, "user", "agent") && (relay || door || (r.source === "local_user" && r.author_type === "user")) &&
        relay === (r.relay_provider_id != null) && relay === (r.relay_message_id != null) &&
        door === (r.reply_to_entry_id != null) && door === (r.reply_capability_id != null) &&
        (!door || (r.kind === "reply" && r.author_type === "agent"));
    }
    case "comment_entry_attachments": return integer(r.number, 1) && integer(r.size);
    case "comment_entry_recipients": {
      const thread = r.origin === "thread";
      if (!oneOf(r.origin, "thread", "mention") || thread !== (r.thread_recipient_id != null) ||
          thread !== (r.mention_ordinal == null)) return false;
      if (r.admission_version == null) return thread && r.label == null && r.link_id == null;
      return r.admission_version === 2 && r.label != null && (thread || r.link_id != null);
    }
    case "comment_entry_receipts": return integer(r.number, 1) &&
      oneOf(r.state, "not_sent", "accepted_by_bus", "delivered", "failed", "unknown") &&
      ((r.state !== "accepted_by_bus" && r.state !== "delivered") || (r.provider_id != null && r.message_id != null)) &&
      (r.state !== "not_sent" || r.message_id == null);
    case "comment_entry_admissions": return r.admission_version === 2 &&
      integer(r.recipient_count, 1) && r.recipient_count <= 32 &&
      (r.authority_kind !== "host_local_user" || r.authority_ref == null);
    case "comment_reply_capabilities": return validCapability(r);
    case "lens_store_identity": return r.singleton === 1;
    case "file_identities": return text(r.file_id) && /^file_[0-9a-f]{32}$/.test(r.file_id) &&
      (r.project_id == null || text(r.project_id)) && integer(r.revision, 1) &&
      ((r.path == null && r.location == null) || (text(r.path) && text(r.location)));
    case "file_comment_anchors": return integer(r.start_line, 1) && integer(r.end_line, r.start_line) &&
      oneOf(r.state, "placed", "edited", "drifted");
    case "file_comment_baselines": return integer(r.size);
    case "file_change_log": return integer(r.added) && integer(r.removed) && (r.truncated === 0 || r.truncated === 1);
    case "file_owners": return oneOf(r.owner_kind, "agent", "human", "none");
    case "comment_delivery_batches": return oneOf(r.state, "pending", "accepted_by_bus", "failed", "unknown");
    case "comment_delivery_batch_members": return integer(r.ordinal);
    case "comment_file_owner_envelopes": return text(r.message_body);
    case "comment_thread_closures": return oneOf(r.cause, "subject", "catch_up");
    case "comment_lifecycle_catch_up": return r.id === 1 && integer(r.closed_count);
    default: return true;
  }
}
