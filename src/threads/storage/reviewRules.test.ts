import { expect, it } from "vitest";
import { reviewRules } from "./reviewRules";
import { LensStoreError, type LensRow } from "./transport";

type State = Record<string, LensRow[]>;
function check(table: string, before: LensRow | null, after: LensRow | null, state: State = {}) {
  return () => reviewRules({ table, before, after, rows: name => state[name] ?? [] });
}
function refused(action: () => void) {
  expect(action).toThrowError(expect.objectContaining({ kind: "constraint_violation", name: LensStoreError.name }));
}
const sha = "a".repeat(64);
const newer = "b".repeat(64);
const version = { file_id: "f", version_number: 1, content_sha256: sha, blob_ref: sha, storage_kind: "local_cas",
  fingerprint: sha, kind: "manual", merged_count: 1, byte_size: 4, mime_type: "image/png", summary: "",
  author_label: "Author", edits_from: 1 };
const suggestion = { thread_id: null, status: "pending", updated_at: 3, author_label: "Author", summary: "",
  kind: "note", base_sha256: sha, page: 1, before_text: "", after_text: "", anchor_key: "", payload_json: "{}" };
const mark = { file_id: "f", thread_id: "t", mark_number: 2, version_number: 1, repeat_through_entry: 3, hidden: 0 };

it("trg_review_versions_next counts the newest version of this file, including prior writes", () => {
  const state = { review_versions: [{ ...version, file_id: "g", version_number: 9 }] };
  const insert = (n: number) => check("review_versions", null, { ...version, version_number: n }, state);
  refused(insert(2));
  insert(1)();
  state.review_versions.push(version);
  refused(insert(1));
  refused(insert(3));
  insert(2)();
});

it.each([
  { table: "review_text_edits", row: { page: 1, text_key: "k", ordinal: 0, before_text: "", after_text: "x" } },
  { table: "review_sends", row: { entry_number: 1, content_sha256: sha } },
  { table: "review_returns", row: { agent_source: "nexus", agent_id: "a", version_number: 2, base_version: 1 } },
  { table: "review_answers", row: { message_provider: "nexus", message_id: "m", entry_number: 1, content_sha256: sha } },
])("$table frozen trigger refuses even an identical update", ({ table, row }) => {
  refused(check(table, row, { ...row }));
});

it.each(["review_text_edits", "review_sends", "review_answers", "review_versions"])(
  "trg_%s_kept prevents deletion", table => refused(check(table, version, null)),
);

it("trg_review_marks_place allows advancing, reopening and hiding but preserves the original position", () => {
  const update = (set: LensRow) => check("review_marks", mark, { ...mark, ...set });
  update({ repeat_through_entry: 4, addressed_version: null, kept_version: 2 })();
  update({ hidden: 1 })();
  for (const set of [{ thread_id: "u" }, { file_id: "g" }, { mark_number: 3 }, { version_number: 2 },
    { repeat_through_entry: 2 }]) refused(update(set));
  refused(check("review_marks", { ...mark, hidden: 1 }, mark));
});

it("trg_review_sends_place binds the exact version to the thread before file entry recipients exist", () => {
  const send = { ...version, thread_id: "t", entry_number: 7 };
  const thread = { id: "t", subject_key: "f", subject_kind: "file" };
  const entry = { id: "e", thread_id: "t", number: 7 };
  const insert = (extra: State) => check("review_sends", null, send, {
    review_versions: [version], comment_threads: [thread], comment_entries: [entry], ...extra,
  });
  insert({ comment_entry_recipients: [{ entry_id: "other" }] })();
  for (const patch of [{ file_id: "g" }, { version_number: 2 }, { content_sha256: "xyz" }]) {
    refused(insert({ review_versions: [{ ...version, ...patch }] }));
  }
  refused(insert({ comment_threads: [{ ...thread, subject_key: "g" }] }));
  refused(insert({ comment_entries: [{ ...entry, number: 6 }] }));
  refused(insert({ comment_entry_recipients: [{ entry_id: "e" }] }));
  const pin = { comment_threads: [{ ...thread, subject_kind: "review" }], comment_entries: [] };
  refused(insert({ ...pin, review_marks: [{ ...mark, file_id: "g" }] }));
  insert({ ...pin, review_marks: [mark] })();
});

it("trg_review_suggestions_status_only permits only status and update time changes", () => {
  const before = suggestion;
  const update = (set: LensRow) => check("review_suggestions", before, { ...before, ...set });
  update({ status: "accepted", updated_at: 4 })();
  for (const [key, value] of Object.entries({ id: "a", file_id: "f", thread_id: "t", author_label: "Other",
    summary: "changed", base_sha256: newer, kind: "whiteout", page: 2, rect_json: "{}", before_text: "x",
    after_text: "a", anchor_key: "k", payload_json: "[]", created_at: 1 })) {
    refused(update({ [key]: value }));
  }
});

it("trg_review_versions_change freezes identity and permits a single manual merge on an unreferenced tip", () => {
  const merge = { ...version, content_sha256: newer, blob_ref: newer, merged_count: 2, byte_size: 5, fingerprint: newer };
  const update = (set: LensRow) => check("review_versions", version, { ...version, ...set });
  update({ summary: "changed", updated_at: 3 })();
  for (const [key, value] of Object.entries({ file_id: "g", version_number: 2, kind: "initial", author_label: "Other",
    created_at: 7, mime_type: "image/jpeg", byte_size: 3, fingerprint: newer, merged_count: 3 })) {
    refused(update({ [key]: value }));
  }
  refused(update({ content_sha256: newer, blob_ref: newer }));
  const second = { ...version, version_number: 2 };
  refused(check("review_versions", second, { ...second, edits_from: 2 }));
  refused(check("review_versions", { ...version, kind: "initial" }, { ...merge, kind: "initial" }));
  const references = [
    ["review_versions", { version_number: 2 }], ["review_text_edits", { version_number: 1 }],
    ["review_marks", { version_number: 1 }], ["review_marks", { kept_version: 1 }],
    ["review_marks", { addressed_version: 1 }], ["review_sends", { version_number: 1 }],
    ["review_suggestions", { base_sha256: sha }],
  ] as const;
  for (const [table, row] of references) {
    const change = (file_id: string) => check("review_versions", version, merge, { [table]: [{ ...row, file_id }] });
    change("g")();
    refused(change("f"));
  }
});

it("checks file metadata, byte limits and version references before insertion", () => {
  const file = { disk_sha256: sha, disk_stamp: "stamp", former_mark_numbers: 0 };
  check("review_files", null, file)();
  for (const patch of [{ disk_sha256: sha.toUpperCase() }, { disk_stamp: "" }, { former_mark_numbers: 0.5 }]) {
    refused(check("review_files", null, { ...file, ...patch }));
  }
  for (const patch of [{ byte_size: 52428801 }, { edits_from: 2 }, { fingerprint: "f" }, { storage_kind: "other" },
    { blob_ref: newer }, { kind: "unknown" }, { summary: "x".repeat(501) }, { merged_count: 0 }]) {
    refused(check("review_versions", null, { ...version, ...patch }));
  }
  refused(check("review_marks", null, { ...mark, addressed_entry: 1 }));
  refused(check("review_marks", null, { ...mark, hidden: 2 }));
});

it("checks text lengths in code points and payloads in bytes", () => {
  const edit = { page: 1, text_key: "k", ordinal: 511, before_text: "", after_text: "🌿".repeat(16000) };
  check("review_text_edits", null, edit)();
  for (const patch of [{ page: 0 }, { ordinal: 512 }, { text_key: "" }, { after_text: edit.after_text + "a" }]) {
    refused(check("review_text_edits", null, { ...edit, ...patch }));
  }
  const payload_json = "🌿".repeat(131072);
  check("review_suggestions", null, { ...suggestion, payload_json })();
  refused(check("review_suggestions", null, { ...suggestion, payload_json: payload_json + "a" }));
  refused(check("review_suggestions", null, { ...suggestion, status: "invalid" }));
});

it("requires complete answer evidence and a return from an earlier version", () => {
  const answer = { message_provider: "nexus", message_id: "m", entry_number: 1, content_sha256: sha };
  check("review_answers", null, answer)();
  check("review_answers", null, { ...answer, returned_size: 7, returned_sha256: newer })();
  for (const patch of [{ returned_size: 7 }, { returned_sha256: newer }, { message_id: "" }, { entry_number: 0 }]) {
    refused(check("review_answers", null, { ...answer, ...patch }));
  }
  const returned = { agent_source: "nexus", agent_id: "a", version_number: 2, base_version: 1 };
  check("review_returns", null, returned)();
  refused(check("review_returns", null, { ...returned, base_version: 2 }));
  refused(check("review_returns", null, { ...returned, agent_source: "" }));
});
