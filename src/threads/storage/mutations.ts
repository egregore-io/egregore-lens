import type { CommentAppendInput, CommentEntry, CommentThread } from "../../runtime/types/comments";
import type { Scope } from "./discussion";
import { validateAttachments } from "./attachments";
import { validateMetadata } from "./metadata";
import { LensStoreError, validReceipt, type LensReadRequest, type LensStoreTransport, type LensWriteOp } from "./transport";

type Writer = Pick<LensStoreTransport, "batch"> & Partial<Pick<LensStoreTransport, "receipt">>;
type Intent = { mutationId: string; nowMs: number };
type Owner = Scope & { closedReason: string | null; subjectClosed?: string | null; assertCurrent(): Promise<void> };
type Current = {
  subject: string;
  revision: number;
  thread: Pick<CommentThread, "id" | "ref" | "state" | "entry_count" | "closed_at" | "closed_reason"
    | "subject_kind" | "subject_key" | "project_id">;
};

function line(value: string, limit: number) {
  if (typeof value !== "string" || !value.trim() || /[\p{Cc}\p{Cs}]/u.test(value)
      || Array.from(value.trim()).length > limit) throw new Error("Invalid comment author");
  return value.trim();
}

// Capture the exact guarded request once. An explicit retry must not mint a
// different entry ID or timestamp, even when the first response was lost.
export function prepare<T>(store: Writer, current: Pick<Current, "subject" | "revision">, intent: Intent, operation: string,
  operations: LensWriteOp[], value: T, onRecovered?: () => void) {
  const { subject, revision: expectedRevision } = current;
  const { mutationId } = intent;
  return async () => {
    try {
      await store.batch({ subject, mutationId, expectedRevision, operation, operations, visibility: "shared" });
    } catch (error) {
      const replay = error instanceof LensStoreError && error.kind === "duplicate_mutation_id";
      let receipt;
      if (replay) {
        receipt = error.data.receipt;
      } else {
        // The authenticated host generated this mutation ID. Look it up once
        // after a lost response, without ever resubmitting the write.
        if (!store.receipt || (!onRecovered && operation !== "comments.ticket_comment") ||
            (error instanceof LensStoreError && !["internal_error", "invalid_response", "timeout", "unavailable"].includes(error.kind))) {
          throw error;
        }
        const answer = await store.receipt(mutationId).catch(() => null);
        if (!answer?.found) throw error;
        receipt = answer.receipt;
      }
      if (!validReceipt(receipt) || receipt.subject !== subject || receipt.mutationId !== mutationId
          || receipt.revision !== expectedRevision + 1 || receipt.result.operationChanges.length !== operations.length
          || operations.some(({ expectChanges }, index) => {
            const changed = receipt.result.operationChanges[index];
            return changed < (expectChanges?.min ?? 0) || changed > (expectChanges?.max ?? Infinity);
          })) throw error;
      if (!replay) onRecovered?.();
    }
    return value;
  };
}

function requireOwner({ subject, thread }: Current, owner: Owner) {
  if (owner.subject !== subject || owner.kind !== thread.subject_kind
      || owner.key !== thread.subject_key || owner.projectId !== thread.project_id) {
    throw new Error("Discussion subject or project changed");
  }
}

export function subjectClosure(owner: Owner) {
  const reason = owner.closedReason;
  if (reason === null || (owner.kind === "decision" && reason === "decision decided")) return null;
  const [noun, state] = reason.split(" ");
  return owner.subjectClosed ?? ((owner.subjectRef ?? "this " + noun) + " is " + state + ": reopen it to start a discussion");
}

function threadLabel(owner: Owner | undefined, ref: string) {
  return owner?.subjectRef ? owner.subjectRef + "/" + ref : ref;
}

type ReopenStore = Writer & Partial<Pick<LensStoreTransport, "read">>;

// A pin is kept on the newest version. Only entries previously addressed count
// as historical, so a later unsent note remains eligible for its first Send.
async function resetPin(store: ReopenStore, { subject, revision, thread }: Current): Promise<LensWriteOp> {
  let epoch: string | undefined;
  async function read(request: Omit<LensReadRequest, "subject">) {
    if (!store.read) throw new LensStoreError("unsupported", "Review storage unavailable");
    const page = await store.read({ subject, ...request });
    epoch ??= page.bootEpoch;
    if (page.revision !== revision || page.bootEpoch !== epoch) {
      throw new LensStoreError("conflict", "Review changed during reopen");
    }
    if (page.truncated && page.rows.length !== request.limit) {
      throw new LensStoreError("invalid_response", "Incomplete review history");
    }
    return page;
  }
  const file = { col: "file_id", op: "eq", value: thread.subject_key } as const;
  const pin = { col: "thread_id", op: "eq", value: thread.id } as const;
  const versions = await read({ table: "review_versions", filter: [file], columns: ["version_number"],
    orderBy: [{ col: "version_number", dir: "desc" }], limit: 1 });
  const latest = versions.rows[0]?.version_number;
  if (typeof latest !== "number" || !Number.isSafeInteger(latest) || latest < 1) {
    throw new LensStoreError("invalid_response", "Missing review version");
  }
  let through = 0;
  for (let offset = 0; ; offset += 50) {
    const entries = await read({ table: "comment_entries", filter: [pin], columns: ["id", "number"],
      orderBy: [{ col: "number", dir: "desc" }], limit: 50, offset });
    if (!entries.rows.length) break;
    const sent = new Set<unknown>();
    for (let start = 0; ; start += 2000) {
      const recipients = await read({ table: "comment_entry_recipients", columns: ["entry_id"],
        filter: [{ col: "entry_id", op: "in", value: entries.rows.map(row => row.id) }],
        orderBy: [{ col: "id" }], limit: 2000, offset: start });
      for (const row of recipients.rows) sent.add(row.entry_id);
      if (!recipients.truncated) break;
    }
    const last = entries.rows.find(row => sent.has(row.id));
    if (last) {
      if (typeof last.number !== "number" || !Number.isSafeInteger(last.number) || last.number < 1 || last.number > thread.entry_count) {
        throw new LensStoreError("invalid_response", "Invalid review entry");
      }
      through = last.number;
      break;
    }
    if (!entries.truncated) break;
  }
  return { op: "update", table: "review_marks", expectChanges: { min: 1, max: 1 },
    filter: [pin, file, { col: "hidden", op: "eq", value: 0 }],
    set: { kept_version: latest, addressed_version: null, addressed_entry: null, repeat_through_entry: through } };
}

export function prepareReopen<T extends Current>(store: ReopenStore, current: T, intent: Intent, owner: Owner, onRecovered?: () => void) {
  requireOwner(current, owner);
  const { thread } = current;
  if (thread.state === "open") return async () => thread;
  const refusal = subjectClosure(owner);
  if (refusal) throw new Error(refusal);
  if (thread.closed_reason) throw new Error(threadLabel(owner, thread.ref) + " was closed (" + thread.closed_reason + "); start a new discussion");
  const snapshot = { subject: current.subject, revision: current.revision, thread: { ...thread } };
  const reopened = { ...thread, state: "open" as const, closed_at: null, closed_reason: null };
  const request = { ...intent };
  const update: LensWriteOp = { op: "update", table: "comment_threads", expectChanges: { min: 1, max: 1 },
    filter: [{ col: "id", op: "eq", value: thread.id }, { col: "state", op: "eq", value: "closed" }],
    set: { state: "open", closed_at: null } };
  // Keep the same reset on replay, even if a newer version has since arrived.
  let reset: Promise<LensWriteOp> | undefined;
  return async () => {
    const operations: LensWriteOp[] = [update];
    if (snapshot.thread.subject_kind === "file_mark") {
      reset ??= resetPin(store, snapshot).catch(error => {
        reset = undefined;
        throw error;
      });
      operations.push(await reset);
    }
    await owner.assertCurrent();
    return prepare(store, snapshot, request, "comments.thread_reopen", operations, reopened, onRecovered)();
  };
}

export function decisionFollowup(thread: { id: string; subject_key: string }): LensWriteOp[] {
  // The closure and the entry must change together. The decision itself stays decided.
  const subject = [
    { col: "subject_kind", op: "eq", value: "decision" },
    { col: "subject_key", op: "eq", value: thread.subject_key },
  ] as const;
  return [
    { op: "update", table: "comment_threads", expectChanges: { min: 1, max: 1 },
      filter: [{ col: "id", op: "eq", value: thread.id }, ...subject, { col: "state", op: "eq", value: "closed" }],
      set: { state: "open", closed_at: null } },
    { op: "delete", table: "comment_thread_closures", expectChanges: { min: 1, max: 1 },
      filter: [{ col: "thread_id", op: "eq", value: thread.id }, ...subject,
        { col: "reason", op: "eq", value: "decision decided" }] },
  ];
}

/** Local author only. The host supplies the current authorized thread snapshot. */
export function localEntry(current: Current,
  args: CommentAppendInput & { thread_id: string }, intent: Intent & { address: string },
  owner?: Owner, entryId = crypto.randomUUID().replace(/-/g, "")) {
  const { thread } = current;
  const { kind, body, author = { id: "user", label: "User" } } = args;
  if (args.thread_id !== thread.id || Object.keys(args).some(k => !["thread_id", "kind", "body", "author", "metadata", "parent_address", "attachments"].includes(k))
      || !author || Object.keys(author).some(k => k !== "id" && k !== "label")
      || !["note", "ask", "system"].includes(kind)) throw new Error("Invalid local comment");
  if (owner) {
    requireOwner(current, owner);
  }
  if (thread.subject_kind === "decision" && !owner) throw new Error("Decision owner required");
  const reopen = thread.state === "closed" && kind !== "system";
  if ((reopen || (kind !== "system" && owner && subjectClosure(owner))) && (owner?.kind !== "decision" || owner.closedReason !== "decision decided"
      || thread.closed_reason !== "decision decided")) {
    const reason = thread.closed_reason ?? owner?.closedReason;
    throw new Error(threadLabel(owner, thread.ref) + " is closed" +
      (reason ? " (" + reason + "): start a new discussion once it is reopened" : ""));
  }
  const attachments = validateAttachments(args.attachments);
  if (typeof body !== "string" || (!body.trim() && !attachments.length) || Array.from(body).length > 8000
      || /[\p{Cc}\p{Cs}]/u.test(body.replace(/[\n\t]/g, ""))) throw new Error("Invalid comment body");
  const metadata = validateMetadata(args.metadata);
  if (metadata.mentions.length && kind === "system") throw new Error("Only notes and asks can mention recipients");
  if (metadata.mentions.some(item => item.recipient.project_id !== thread.project_id)) {
    throw new Error("A mention must name the thread's project");
  }
  const number = thread.entry_count + 1;
  const entry: CommentEntry = {
    id: entryId, thread_id: thread.id, number,
    ...(attachments.length && { attachments }),
    ref: thread.ref + "#" + number, address: intent.address, kind, body, metadata, created_at: intent.nowMs,
    author: { type: "user", id: line(author.id, 128), label: line(author.label, 120) },
    source: "local_user", relay: null, reply_to_entry_id: null, reply_capability_id: null, recipients: [],
  };
  const operations: LensWriteOp[] = [];
  if (reopen) {
    operations.push(...decisionFollowup(thread));
  }
  operations.push({
    op: "insert", table: "comment_entries", expectChanges: { min: 1, max: 1 },
    row: {
      id: entry.id, thread_id: thread.id, number, address: intent.address, kind, body, created_at: intent.nowMs / 1000,
      author_type: entry.author.type, author_id: entry.author.id, author_label: entry.author.label,
      source: entry.source, metadata_json: JSON.stringify(metadata),
    },
  });
  if (attachments.length) operations.push({
    op: "insert", table: "comment_entry_attachments",
    rows: attachments.map((item, index) => ({ entry_id: entry.id, number: index + 1, ...item })),
    expectChanges: { min: attachments.length, max: attachments.length },
  });
  return { operations, entry };
}

export function prepareAppend(store: Writer, current: Current,
  args: CommentAppendInput & { thread_id: string }, intent: Intent & { address: string; entryId?: string },
  owner?: Owner, onRecovered?: () => void, more: readonly LensWriteOp[] = []) {
  const { operations, entry } = localEntry(current, args, intent, owner, intent.entryId);
  const commit = prepare(store, current, intent, "comments.entry_append", [...operations, ...more], entry, onRecovered);
  return async () => {
    if (owner) await owner.assertCurrent();
    return commit();
  };
}

export function prepareClose<T extends Current>(store: Writer, current: T, intent: Intent, onRecovered?: () => void) {
  const { thread } = current;
  if (thread.state === "closed") return async () => thread;
  return prepare(store, current, intent, "comments.thread_close", [
    { op: "update", table: "comment_threads", expectChanges: { min: 1, max: 1 },
      filter: [{ col: "id", op: "eq", value: thread.id }, { col: "state", op: "eq", value: "open" }],
      set: { state: "closed", closed_at: intent.nowMs / 1000 } },
    { op: "update", table: "comment_reply_capabilities",
      filter: [{ col: "thread_id", op: "eq", value: thread.id }, { col: "state", op: "eq", value: "issued" }],
      set: { state: "revoked", state_at_ms: intent.nowMs, revoked_reason: "thread_closed" } },
  ], { ...thread, state: "closed" as const, closed_at: intent.nowMs }, onRecovered);
}
