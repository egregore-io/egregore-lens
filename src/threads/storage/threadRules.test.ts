import { describe, expect, it } from "vitest";
import { threadRules } from "./threadRules";
import { LensStoreError, type LensRow } from "./transport";

function check(table: string, before: LensRow | null, after: LensRow | null, rows: LensRow[] = []) {
  threadRules({ table, before, after, rows: () => rows });
}

const recipient = { id: "r", thread_id: "t", project_id: "p", kind: "agent", source: "local",
  target_id: "alice", added_at: 1, removed_at: null };
const file = { file_id: "file_" + "a".repeat(32), revision: 1, path: "A", location: "a", project_id: null };
const other = { ...file, file_id: "file_" + "b".repeat(32), project_id: "p" };
const issued = { id: "c", state: "issued", issued_at_ms: 1, expires_at_ms: 86_400_001, target_id: "alice" };
const consumed = { ...issued, state: "consumed", state_at_ms: 5, reply_entry_id: "e", submission_digest: "d" };
const revoked = { ...issued, state: "revoked", state_at_ms: 3, revoked_reason: "cancelled" };

describe("thread write rules", () => {
  it("allows only a first tombstone and preserves the original recipient", () => {
    const removed = { ...recipient, removed_at: 3 };
    check("comment_thread_recipients", recipient, removed);
    for (const [old, next] of [[recipient, recipient], [removed, removed], [recipient, { ...removed, target_id: "bob" }]]) {
      expect(() => check("comment_thread_recipients", old, next)).toThrow(LensStoreError);
    }
    expect(() => check("comment_thread_recipients", null, { ...recipient, id: "r2" }, [recipient])).toThrow(LensStoreError);
    check("comment_thread_recipients", null, { ...recipient, id: "r2" }, [removed]);
  });

  it.each(["comment_entries", "comment_entry_attachments", "comment_entry_recipients",
    "comment_entry_receipts", "comment_entry_admissions", "comment_file_owner_envelopes",
    "lens_store_identity"])("rejects even a same-value update of %s", table => {
    expect(() => check(table, { id: "a" }, { id: "a" })).toThrow(/frozen|append-only|never changes/);
  });

  it("allows a single capability transition with no rebinding", () => {
    check("comment_reply_capabilities", issued, consumed);
    check("comment_reply_capabilities", issued, revoked);
    for (const [before, after] of [[issued, issued], [revoked, consumed], [consumed, revoked],
      [issued, { ...consumed, target_id: "bob" }], [issued, { ...revoked, authority_ref: "other" }]]) {
      expect(() => check("comment_reply_capabilities", before, after)).toThrow(LensStoreError);
    }
  });

  it.each(["file_identities", "lens_store_identity"])("never deletes %s", table => {
    expect(() => check(table, file, null)).toThrow(LensStoreError);
  });

  it("inserts only new attached identities at revision one with an available location", () => {
    check("file_identities", null, file);
    for (const bad of [{ ...file, revision: 2 }, { ...file, path: null, location: null }, { ...file, file_id: "file_123" }]) {
      expect(() => check("file_identities", null, bad)).toThrow(LensStoreError);
    }
    expect(() => check("file_identities", null, file, [file])).toThrow(/new file identity/);
    expect(() => check("file_identities", null, file, [other])).toThrow(expect.objectContaining({ kind: "file_identity_conflict" }));
    check("file_identities", null, { ...file, project_id: "q" }, [other]);
  });

  it("protects scoped and unscoped destinations on relocation", () => {
    for (const project_id of [null, "p"]) {
      const old = { ...file, location: "b", path: "B", project_id };
      expect(() => check("file_identities", old, { ...file, project_id, revision: 2 }, [old, other]))
        .toThrow(expect.objectContaining({ kind: "file_identity_conflict" }));
    }
  });

  it("requires exactly one revision for a changed path or detachment", () => {
    check("file_identities", file, file);
    check("file_identities", file, { ...file, revision: 2, path: "a" });
    check("file_identities", file, { ...file, revision: 2, path: null, location: null });
    for (const patch of [{ revision: 2 }, { path: "a" }, { path: "a", revision: 3 }]) {
      expect(() => check("file_identities", file, { ...file, ...patch })).toThrow(LensStoreError);
    }
  });

  it("permits only in-place adoption and keeps the identity immutable", () => {
    check("file_identities", file, { ...file, project_id: "p", revision: 2 });
    const detached = { ...file, path: null, location: null, revision: 2 };
    const adopt = (old: LensRow, patch: LensRow) => check("file_identities", old, { ...old, ...patch });
    expect(() => adopt(file, { file_id: other.file_id })).toThrow(LensStoreError);
    expect(() => adopt(other, { project_id: "q", revision: 2 })).toThrow(LensStoreError);
    expect(() => adopt(file, { project_id: "q", revision: 2, path: "a" })).toThrow(LensStoreError);
    expect(() => adopt(detached, { project_id: "q", revision: 3 })).toThrow(LensStoreError);
  });
});

describe("thread row checks", () => {
  it.each<[string, LensRow]>([
    ["ref_counters", { value: -1 }],
    ["comment_threads", { subject_version: 1, state: "closed" }],
    ["comment_entries", { number: 1, kind: "ask", source: "local_user", author_type: "agent" }],
    ["comment_entries", { number: 1, kind: "reply", source: "relay", author_type: "agent", relay_message_id: "m" }],
    ["comment_entries", { number: 1, kind: "reply", source: "local_reply_door", author_type: "agent" }],
    ["comment_entry_attachments", { number: 1, size: 1.5 }],
    ["comment_entry_recipients", { origin: "mention", label: "A", admission_version: 2, mention_ordinal: 1 }],
    ["comment_entry_receipts", { number: 1, state: "accepted_by_bus", provider_id: "x" }],
    ["comment_entry_admissions", { admission_version: 2, recipient_count: 33 }],
    ["comment_reply_capabilities", { ...issued, state_at_ms: 4 }],
    ["comment_reply_capabilities", { ...revoked, revoked_reason: "bad" }],
    ["comment_reply_capabilities", { ...consumed, submission_digest: null }],
    ["lens_store_identity", { singleton: 2 }],
    ["file_comment_anchors", { start_line: 2, end_line: 1, state: "placed" }],
    ["file_comment_baselines", { size: -1 }],
    ["file_change_log", { added: 1, removed: 1, truncated: 2 }],
    ["file_owners", { owner_kind: "invalid" }],
    ["comment_delivery_batches", { state: "invalid" }],
    ["comment_delivery_batch_members", { ordinal: -1 }],
    ["comment_file_owner_envelopes", { message_body: "" }],
    ["comment_thread_closures", { cause: "invalid" }],
    ["comment_lifecycle_catch_up", { id: 1, closed_count: -1 }],
  ])("rejects invalid %s rows", (table, row) => {
    expect(() => check(table, null, row)).toThrow(expect.objectContaining({ kind: "constraint_violation" }));
  });
});
