import type { CommentReceipt, CommentThread } from "../../runtime/types/comments";
import type { Scope } from "./discussion";
import { isTogether, messageNumber } from "./dispatch";
import { prepare } from "./mutations";
import { LensStoreError, type LensFilter, type LensReadRequest, type LensRow, type LensStoreTransport, type LensWriteOp } from "./transport";

type Store = Pick<LensStoreTransport, "read" | "batch">;
type Current = {
  subject: string;
  revision: number;
  thread: Pick<CommentThread, "id" | "subject_kind" | "subject_key" | "project_id">;
};
type Evidence = Pick<CommentReceipt, "entry_recipient_id" | "state" | "provider_id" | "message_id" | "detail">;
type Args = Pick<Evidence, "entry_recipient_id" | "state"> & Partial<Omit<Evidence, "entry_recipient_id" | "state">>
  & { dispatch_key?: string };
const one = { min: 1, max: 1 };
const strip = (value: string) => value.replace(/^[\p{White_Space}\u001c-\u001f]+|[\p{White_Space}\u001c-\u001f]+$/gu, "");
const eq = (col: string, value: unknown): LensFilter => ({ col, op: "eq", value });

function normalize(args: Args): Evidence {
  if (!args || Object.keys(args).some(k => !["entry_recipient_id", "state", "provider_id", "message_id", "detail", "dispatch_key"].includes(k))) {
    throw new Error("Invalid receipt fields");
  }
  if (args.dispatch_key !== undefined && (typeof args.dispatch_key !== "string" || !args.dispatch_key
    || args.dispatch_key.length > 256 || /[\p{Cc}\p{Cs}\s]/u.test(args.dispatch_key))) throw new Error("Invalid dispatch key");
  const { state, provider_id = null, detail = "" } = args;
  const id = typeof args.entry_recipient_id === "string" ? strip(args.entry_recipient_id) : "";
  if (!id || Array.from(id).length > 128 || /[\p{Cc}\p{Cs}]/u.test(id)) throw new Error("invalid comment recipient id");
  if (!["not_sent", "accepted_by_bus", "delivered", "failed", "unknown"].includes(state)) throw new Error("invalid receipt state");
  if (provider_id !== null && (typeof provider_id !== "string" || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(provider_id))) {
    throw new Error("invalid receipt provider_id");
  }
  let message_id = null;
  if (args.message_id != null) {
    if (typeof args.message_id !== "string" || /[\p{Cc}\p{Cs}]/u.test(args.message_id)) throw new Error("invalid receipt message_id");
    message_id = strip(args.message_id);
    if (!message_id || Array.from(message_id).length > 256) throw new Error("invalid receipt message_id");
  }
  if ((state === "accepted_by_bus" || state === "delivered") && (!provider_id || !message_id)) {
    throw new Error(`${state} needs provider_id and message_id`);
  }
  if (state === "not_sent" && message_id) throw new Error("not_sent cannot carry a message_id");
  if (typeof detail !== "string" || /[\p{Cc}\p{Cs}]/u.test(detail.replace(/[\n\t]/g, ""))) throw new Error("invalid receipt detail");
  if (Array.from(detail).length > 1000) throw new Error("receipt detail exceeds 1000 characters");
  return { entry_recipient_id: id, state, provider_id, message_id, detail };
}

function check(ok: unknown): asserts ok {
  if (!ok) throw new LensStoreError("invalid_response", "Invalid comment receipt snapshot");
}

function reader(store: Store, { subject, revision }: Current) {
  let epoch: string | undefined;
  return async (table: string, filter: LensFilter[], orderBy?: LensReadRequest["orderBy"]) => {
    const page = await store.read({ subject, table, filter, orderBy, limit: 1 });
    epoch ??= page.bootEpoch;
    if (page.revision !== revision || page.bootEpoch !== epoch) {
      throw new LensStoreError("conflict", "Discussion changed during receipt lookup");
    }
    check(page.rows.length <= 1 && (!page.truncated || page.rows.length === 1));
    if (table === "comment_delivery_batch_members") check(!page.truncated);
    return page.rows[0];
  };
}

// Message ownership spans subjects. Read a shared counter BEFORE the absence
// check and advance it atomically with the receipt. Competing first inserts
// or a changed counter roll back the batch, including the new evidence.
async function guardMessage(read: ReturnType<typeof reader>, evidence: Evidence, dispatchKey: string | undefined): Promise<LensWriteOp> {
  const { message_id, provider_id, entry_recipient_id } = evidence;
  const name = "comment_receipt";
  const counter = await read("ref_counters", [eq("name", name)]);
  const previous = counter ? counter.value : 0;
  check((!counter || counter.name === name) && typeof previous === "number" && previous >= 0
    && Number.isSafeInteger(previous) && Number.isSafeInteger(previous + 1));
  const foreign = await read("comment_entry_receipts", [
    provider_id === null ? { col: "provider_id", op: "is_null" } : eq("provider_id", provider_id),
    eq("message_id", message_id), { col: "entry_recipient_id", op: "ne", value: entry_recipient_id },
  ]);
  // Comments that went out as one message have its ID in common.
  const other = foreign && dispatchKey && isTogether(dispatchKey)
    ? await read("comment_delivery_batches", [eq("provider_id", provider_id), eq("message_id", message_id)]) : undefined;
  if (foreign && !(typeof other?.idempotency_key === "string" && messageNumber(other.idempotency_key) === messageNumber(dispatchKey!))) throw new LensStoreError("conflict", "message " + message_id + " already belongs to another comment recipient");
  return counter ? { table: "ref_counters", op: "update", expectChanges: one,
    filter: [eq("name", name), eq("value", previous)], set: { value: previous + 1 } }
    : { table: "ref_counters", op: "insert", row: { name, value: 1 }, expectChanges: one };
}

function conflict(): never {
  throw new LensStoreError("conflict", "Comment dispatch claim changed");
}

// A settled send may no longer own the recipient's claim. Return its recorded
// answer even if a different send now has the latest receipt for this recipient.
async function recordedAnswer(read: ReturnType<typeof reader>, batch: LensRow, evidence: Evidence): Promise<CommentReceipt> {
  const { entry_recipient_id: id, state } = evidence;
  const { provider_id, message_id, detail } = batch;
  check((provider_id === null || typeof provider_id === "string") && (message_id === null || typeof message_id === "string")
    && typeof detail === "string");
  const accepted = batch.state === "accepted_by_bus";
  if (accepted) {
    check(typeof provider_id === "string" && provider_id && typeof message_id === "string" && message_id);
    if (state === "accepted_by_bus" && (provider_id !== evidence.provider_id || message_id !== evidence.message_id)) conflict();
  } else if (batch.state !== (state === "not_sent" ? "failed" : state) || provider_id !== evidence.provider_id
    || message_id !== evidence.message_id || detail !== evidence.detail) conflict();
  const answer: Evidence = { entry_recipient_id: id, state: accepted ? "accepted_by_bus" : state,
    provider_id, message_id, detail };
  const row = await read("comment_entry_receipts", Object.entries(answer).map(([col, value]) =>
    value === null ? { col, op: "is_null" } : eq(col, value)), [{ col: "number", dir: "desc" }]);
  check(row && Object.entries(answer).every(([col, value]) => row[col] === value)
    && typeof row.id === "string" && row.id && typeof row.recorded_at === "number" && Number.isFinite(row.recorded_at));
  return { ...answer, id: row.id, recorded_at: Math.trunc(row.recorded_at * 1000) };
}

// A standalone delivery owns exactly one frozen recipient. An uncertain
// outcome keeps that claim so recovery can use the same provider key.
async function finishDispatch(read: ReturnType<typeof reader>, snapshot: LensRow, threadId: string,
  key: string | undefined, evidence: Evidence, now: number): Promise<LensWriteOp[] | CommentReceipt> {
  const { entry_recipient_id: id, state, provider_id, message_id, detail } = evidence;
  const claim = await read("comment_dispatch_claims", [eq("entry_recipient_id", id)]);
  if (!claim && key === undefined) return [];
  if (!key || (claim && claim.entry_recipient_id !== id)) conflict();
  const active = claim?.dispatch_key === key;
  check(typeof snapshot.source === "string" && typeof snapshot.target_id === "string" && snapshot.target_id);
  const batch = await read("comment_delivery_batches", [eq("idempotency_key", key)]);
  if (!batch || typeof batch.id !== "string" || !batch.id || batch.idempotency_key !== key || batch.path !== ""
    || batch.project_id !== snapshot.project_id || batch.recipient_kind !== snapshot.kind
    || batch.recipient_source !== snapshot.source || batch.recipient_target_id !== snapshot.target_id) {
    throw new LensStoreError("conflict", "Comment dispatch destination changed");
  }
  const batchId = batch.id;
  if (active) {
    if (claim.batch_id !== batchId || (batch.state !== "pending" && batch.state !== "unknown")) conflict();
  } else if (claim?.batch_id === batchId ||
    (batch.state !== "accepted_by_bus" && batch.state !== "failed" && batch.state !== "unknown")) {
    conflict();
  }
  const member = await read("comment_delivery_batch_members", [eq("batch_id", batchId)]);
  check(member?.batch_id === batchId && member.ordinal === 0 && member.entry_recipient_id === id
    && member.entry_id === snapshot.entry_id && member.thread_id === threadId);
  // Only a late acceptance may advance a released send. Never downgrade
  // acceptance or touch a newer claim on the same frozen recipient.
  if (!active && (state !== "accepted_by_bus" || batch.state === "accepted_by_bus")) {
    return recordedAnswer(read, batch, evidence);
  }
  if (state === "unknown" && batch.state === state && batch.provider_id === provider_id
    && batch.message_id === message_id && batch.detail === detail) return [];
  const update: LensWriteOp = { op: "update", table: "comment_delivery_batches", expectChanges: one,
    filter: [eq("id", batchId), eq("idempotency_key", key), eq("path", ""), eq("state", batch.state)],
    set: { state: state === "not_sent" ? "failed" : state, provider_id, message_id, detail, updated_at: now } };
  if (!active) return [update];
  const claimFilter = [eq("entry_recipient_id", id), eq("dispatch_key", key), eq("batch_id", batchId)];
  return [update, state === "unknown"
    ? { op: "update", table: "comment_dispatch_claims", filter: claimFilter, set: { updated_at: now }, expectChanges: one }
    : { op: "delete", table: "comment_dispatch_claims", filter: claimFilter, expectChanges: one }];
}

/** Late evidence remains valid for frozen recipients, including superseded ones. */
export async function prepareReceipt(store: Store, current: Current, args: Args,
  intent: { mutationId: string; nowMs: number }, owner: Scope & { assertCurrent(): Promise<void> },
): Promise<() => Promise<CommentReceipt>> {
  const evidence = normalize(args);
  const key = args.dispatch_key;
  const { thread } = current;
  if (owner.subject !== current.subject || owner.kind !== thread.subject_kind || owner.key !== thread.subject_key
    || owner.projectId !== thread.project_id) throw new LensStoreError("conflict", "Discussion subject or project changed");
  const { entry_recipient_id: id, provider_id, message_id, state, detail } = evidence;
  const read = reader(store, current);
  const snapshot = await read("comment_entry_recipients", [eq("id", id)]);
  if (!snapshot) throw new LensStoreError("not_found", "comment recipient not found: " + id);
  check(snapshot.id === id && typeof snapshot.entry_id === "string" && !!snapshot.entry_id
    && typeof snapshot.project_id === "string" && typeof snapshot.kind === "string");
  const entry = await read("comment_entries", [eq("id", snapshot.entry_id), eq("thread_id", thread.id)]);
  check(entry?.id === snapshot.entry_id && entry.thread_id === thread.id);
  if (snapshot.project_id === "" && provider_id !== null
    && snapshot.kind !== "file-owner:" + provider_id && snapshot.kind !== "direct-agent:" + provider_id) {
    throw new Error(snapshot.kind.startsWith("file-owner:") ? "Receipt provider does not match the file owner."
      : "Receipt provider does not match the direct recipient.");
  }
  const operations = await finishDispatch(read, snapshot, thread.id, key, evidence, intent.nowMs / 1000);
  if (!Array.isArray(operations)) return async () => {
    await owner.assertCurrent();
    return operations;
  };
  const messageGuard = message_id === null ? null : await guardMessage(read, evidence, key);
  const latest = await read("comment_entry_receipts", [eq("entry_recipient_id", id)], [{ col: "number", dir: "desc" }]);
  let receipt: CommentReceipt | undefined;
  if (latest) {
    check(latest.entry_recipient_id === id && typeof latest.id === "string" && latest.id
      && typeof latest.number === "number" && Number.isSafeInteger(latest.number) && latest.number > 0
      && typeof latest.recorded_at === "number" && Number.isFinite(latest.recorded_at));
    if (latest.state === state && latest.provider_id === provider_id && latest.message_id === message_id && latest.detail === detail) {
      receipt = { ...evidence, id: latest.id, recorded_at: Math.trunc(latest.recorded_at * 1000) };
    }
  }
  if (!receipt) {
    const number = latest ? Number(latest.number) + 1 : 1;
    check(Number.isSafeInteger(number));
    receipt = { ...evidence, id: crypto.randomUUID().replace(/-/g, ""), recorded_at: intent.nowMs };
    if (messageGuard) operations.push(messageGuard);
    operations.push({ op: "insert", table: "comment_entry_receipts", expectChanges: one,
      row: { ...receipt, number, recorded_at: intent.nowMs / 1000 } });
  }
  const result = receipt;
  const commit = operations.length
    ? prepare(store, current, intent, "comments.receipt_record", operations, result)
    : async () => result;
  return async () => {
    await owner.assertCurrent();
    return commit();
  };
}
