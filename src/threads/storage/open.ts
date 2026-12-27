import type { discussionFile } from "../../files/identity";
import type { CommentAttachment, CommentEntry, CommentThread, CommentFileSubject } from "../../runtime/types/comments";
import { childAddress } from "../entryAddress";
import { relocate, splitLines } from "../fileAnchors";
import { projectId as validateProjectId, validateSubject } from "../subjects";
import type { Scope } from "./discussion";
import { changedBaseline } from "./observe";
import { validateRecipient } from "./metadata";
import { localEntry, prepare, subjectClosure } from "./mutations";
import { LensStoreError, type LensReadResult, type LensStoreTransport, type LensWriteOp } from "./transport";

function id() {
  return crypto.randomUUID().replace(/-/g, "");
}

function insert(table: string, row: Record<string, unknown>): LensWriteOp {
  return { table, op: "insert", row, expectChanges: { min: 1, max: 1 } };
}

/** Private host input. The caller supplies only the text and a stable request ID. */
export type FirstComment = {
  requestId: string; body: string; author: { id: string; label: string }; attachments?: CommentAttachment[];
  saved(entry: CommentEntry): void;
  /** What else belongs in the same write: to whom the comment goes. */
  addressed?(thread: CommentThread, entry: CommentEntry, revision: number): Promise<LensWriteOp[]>;
};

/** Owner resolves the current lifecycle and project before preparing an open. */
export async function prepareOpen(
  store: Pick<LensStoreTransport, "read" | "batch"> & Partial<Pick<LensStoreTransport, "receipt">>,
  owner: Scope & { closedReason: string | null; subjectClosed?: string | null; assertCurrent(): Promise<void>; file?: FileCapture },
  args: { subject: unknown; title?: string | null; expect_project_id?: string | null; recipients?: readonly unknown[] },
  { mutationId, nowMs, first }: { mutationId: string; nowMs: number; first?: FirstComment },
  binding?: Awaited<ReturnType<typeof discussionFile>>,
  onRecovered?: () => void,
  opening?: { agentId: string; label: string; body: string; entryId: string },
) {
  const { subject, projectId, subjectRef } = owner;
  const refusal = subjectClosure(owner);
  if (refusal) throw new Error(refusal);
  const { value, key, version, kind } = validateSubject(args.subject);
  if (key !== owner.key || kind !== owner.kind || (args.expect_project_id != null && validateProjectId(args.expect_project_id) !== projectId)
      || (kind === "file_range" && (value.kind !== "file_range" || (value.projectId ?? null) !== projectId))) {
    throw new Error("Discussion subject or project changed");
  }
  if (kind === "file" && !owner.file) throw new Error("File anchor required");
  const { title = null, recipients = [] } = args;
  if (Object.keys(args).some(k => !["subject", "title", "expect_project_id", "recipients"].includes(k))
      || (title !== null && (typeof title !== "string" || /[\p{Cc}\p{Cs}]/u.test(title) || Array.from(title.trim()).length > 200))
      || !Array.isArray(recipients)) throw new Error("Invalid discussion");
  const unique = new Map<string, ReturnType<typeof validateRecipient>>();
  for (const raw of recipients) {
    const recipient = validateRecipient(raw);
    unique.set(JSON.stringify(recipient), recipient);
    if (unique.size > 32) throw new Error("A comment thread has at most 32 recipients");
  }

  const counter = await store.read({ table: "ref_counters", subject, limit: 1,
    filter: [{ col: "name", op: "eq", value: "thread" }] });
  const [previous] = counter.rows;
  const last = previous ? previous.value : 0;
  if (counter.truncated || counter.rows.length > 1 || (previous && previous.name !== "thread")
      || typeof last !== "number" || last < 0 || !Number.isSafeInteger(last) || !Number.isSafeInteger(last + 1)) {
    throw new Error("Invalid thread counter");
  }
  // Other subjects can advance this counter without changing our revision.
  // A failed compare or first-insert race rolls back the whole batch.
  const number = last + 1;
  const allocate: LensWriteOp = previous ? {
    table: "ref_counters", op: "update", set: { value: number }, expectChanges: { min: 1, max: 1 },
    filter: [{ col: "name", op: "eq", value: "thread" }, { col: "value", op: "eq", value: last }],
  } : insert("ref_counters", { name: "thread", value: number });
  const thread: CommentThread = {
    id: first?.requestId ?? id(), ref: "TH-" + number, subject: value, subject_kind: kind, subject_key: key, subject_ref: subjectRef,
    project_id: projectId, title: title?.trim() || null, state: "open", created_at: nowMs, closed_at: null, closed_reason: null, entry_count: 0,
  };
  const operations = [allocate, insert("comment_threads", {
    id: thread.id, ref_number: number, subject_kind: kind, subject_version: version, subject_key: key,
    subject_json: JSON.stringify(value.kind === "file" ? { ...value, path: undefined } : value), project_id: projectId, title: thread.title, state: "open",
    created_at: nowMs / 1000, closed_at: null,
  })];
  for (const recipient of unique.values()) {
    operations.push(insert("comment_thread_recipients", {
      id: id(), thread_id: thread.id, ...recipient, added_at: nowMs / 1000, removed_at: null,
    }));
  }
  if (value.kind === "file" && owner.file) {
    const initial = await fileOperations(store, subject, value, owner.file, thread.id, nowMs, counter);
    operations.push(...initial.operations);
    thread.file_anchor = initial.anchor;
  }
  if (kind === "file" || kind === "file_range") {
    if (!binding || binding.ref.fileId !== key || binding.ref.projectId !== projectId
        || (value.kind === "file" && binding.ref.path !== value.path)) throw new Error("File binding required");
    operations.unshift(...binding.operations);
  }
  let firstEntry: CommentEntry | undefined;
  if (first) {
    if (opening) throw new Error("Conflicting authors");
    const added = localEntry({ subject, revision: counter.revision, thread },
      { thread_id: thread.id, kind: "note", body: first.body, author: first.author, ...(first.attachments ? { attachments: first.attachments } : {}) },
      { mutationId, nowMs, address: childAddress(thread.ref, 1) }, owner, "first_" + first.requestId);
    firstEntry = added.entry;
    operations.push(...added.operations);
    if (first.addressed) operations.push(...await first.addressed(thread, firstEntry, counter.revision));
    thread.entry_count = 1;
  }
  if (opening) {
    if (kind !== "task") throw new Error("Expected a ticket");
    operations.push(insert("comment_entries", {
      id: opening.entryId, thread_id: thread.id, number: 1, address: childAddress(thread.ref, 1),
      kind: "reply", body: opening.body, created_at: nowMs / 1000, author_type: "agent",
      author_id: opening.agentId, author_label: opening.label, source: "relay",
      relay_provider_id: "lens.plugin-mcp", relay_message_id: opening.entryId,
    }));
    thread.entry_count = 1;
  }
  const commit = prepare(store, { subject, revision: counter.revision }, { mutationId, nowMs },
    opening ? "comments.ticket_comment" : "comments.thread_open", operations, thread, first ? undefined : onRecovered);
  return async () => {
    await owner.assertCurrent();
    const result = await commit();
    if (first && firstEntry) first.saved(firstEntry);
    return result;
  };
}

// Only the file owner reads the path. Null denotes an unavailable or oversized file.
type FileCapture = { page: boolean; bytes: Uint8Array | null };

async function fileOperations(
  store: Pick<LensStoreTransport, "read">, subject: string, file: CommentFileSubject, capture: FileCapture,
  threadId: string, nowMs: number, counter: LensReadResult,
) {
  const { fileId: file_id, startLine, endLine, anchor, contentHash, block } = file;
  const baseline = await store.read({ subject, table: "file_comment_baselines", limit: 1,
    filter: [{ col: "file_id", op: "eq", value: file_id }] });
  if (baseline.bootEpoch === counter.bootEpoch && baseline.revision !== counter.revision) {
    throw new LensStoreError("stale_revision", "File changed during discussion creation");
  }
  if (baseline.bootEpoch !== counter.bootEpoch) {
    throw new LensStoreError("conflict", "File changed during discussion creation");
  }
  const [saved] = baseline.rows;
  if (baseline.truncated || baseline.rows.length > 1 || (saved && (saved.file_id !== file_id ||
      typeof saved.content !== "string" || typeof saved.content_hash !== "string"))) {
    throw new Error("Invalid file baseline");
  }
  const operations: LensWriteOp[] = [];
  let position = { start_line: startLine, end_line: endLine, state: "placed" };
  const now = nowMs / 1000;
  if (!file.revision && (saved || (capture.bytes && capture.bytes.byteLength <= 2 * 1024 * 1024))) {
    const bytes = capture.bytes && capture.bytes.byteLength <= 2 * 1024 * 1024 ? capture.bytes.slice() : null;
    let digest: string;
    let text: string;
    if (bytes) {
      const hash = await crypto.subtle.digest("SHA-256", bytes);
      digest = "sha256:" + Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, "0")).join("");
      text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
    } else {
      digest = String(saved.content_hash);
      text = String(saved.content);
    }
    const lines = splitLines(text);
    const target = splitLines(anchor);
    while (target.length > 1 && target[target.length - 1] === "") target.pop();
    const exact = endLine <= lines.length && target.every((line, i) => line === lines[startLine - 1 + i]);
    const sameCapture = contentHash === digest || (capture.page && !contentHash && block !== "list_item");
    if (!exact || ((capture.page || block === "list_item") && !sameCapture)) {
      // A delayed selection has no proven previous snapshot. Keep the subject as
      // captured and only move its current anchor when the evidence supports it.
      const { start_line, end_line, state } = relocate({
        anchor, start_line: startLine, end_line: endLine, old_lines: null, new_lines: lines,
        page: capture.page, block, quote: file.quote, capture_hash: contentHash, current_hash: digest,
      });
      position = { start_line, end_line, state };
    }
    if (bytes && saved && saved.content_hash !== digest && saved.content !== text) {
      operations.push(...await changedBaseline(store, subject, counter, {
        fileId: file_id!, path: file.path, page: capture.page, baseline: saved, bytes, digest, now,
      }));
    } else if (bytes && !saved && (contentHash ? contentHash === digest : exact)) {
      operations.push(insert("file_comment_baselines", {
        file_id, content_hash: digest, content: text, size: bytes.byteLength, mtime_ns: null, observed_at: now,
      }));
    }
  }
  operations.push(insert("file_comment_anchors", {
    thread_id: threadId, file_id, ...position,
    change_id: null, updated_at: now, drift_line: null,
  }));
  return { operations, anchor: { ...position, change_id: null, change_ref: null, updated_at: nowMs } };
}
