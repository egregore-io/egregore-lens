import type {
  CommentLastSent, CommentRecipientsListResult, CommentReplier, CommentThread, CommentThreadRecipient,
} from "../../runtime/types/comments";
import type { Scope } from "./discussion";
import { entryRecipientIdentity, relatedRows } from "./entries";
import { validateRecipient } from "./metadata";
import { prepare } from "./mutations";
import {
  LensStoreError, type LensReadResult, type LensRow, type LensStoreTransport, type LensWriteOp,
} from "./transport";

type Reader = Pick<LensStoreTransport, "read">;
type Current = {
  subject: string;
  revision: number;
  thread: Pick<CommentThread, "id" | "subject_kind" | "subject_key" | "project_id">;
};
type Owner = Scope & { assertCurrent(): Promise<void>; tidyCredentials?(ids: string[]): Promise<void> };

function check(ok: unknown): asserts ok {
  if (!ok) throw new LensStoreError("invalid_response", "Invalid discussion participants");
}

function scoped(current: Current, owner: Scope) {
  const { thread } = current;
  if (owner.subject !== current.subject || owner.kind !== thread.subject_kind
    || owner.key !== thread.subject_key || owner.projectId !== thread.project_id) {
    throw new LensStoreError("conflict", "Discussion subject or project changed");
  }
}

function snapshot(store: Reader, revision?: number): Reader {
  let first: LensReadResult | undefined;
  return {
    async read(request) {
      const page = await store.read(request);
      first ??= page;
      if ((revision !== undefined && page.revision !== revision) || page.revision !== first.revision
        || page.bootEpoch !== first.bootEpoch) {
        throw new LensStoreError("conflict", "Discussion changed during read");
      }
      return page;
    },
  };
}

function milliseconds(value: unknown) {
  check(typeof value === "number" && Number.isFinite(value));
  return Math.trunc(value * 1000);
}

function identity({ project_id, kind, source, target_id }: LensRow) {
  return validateRecipient({ project_id, kind, source, target_id });
}

function member(row: LensRow, thread_id: string): CommentThreadRecipient {
  check(row.thread_id === thread_id && typeof row.id === "string" && row.id);
  return {
    id: row.id, thread_id, recipient: identity(row), added_at: milliseconds(row.added_at),
    removed_at: row.removed_at === null ? null : milliseconds(row.removed_at),
  };
}

/** `rows`: what agents wrote in this discussion, the newest first. */
function repliersOf(id: string, rows: readonly LensRow[]): CommentReplier[] {
  const groups = new Map<string, CommentReplier>();
  for (const row of rows) {
    check(row.thread_id === id && typeof row.id === "string" && typeof row.author_id === "string" && row.author_id
      && (row.author_label === null || typeof row.author_label === "string") && typeof row.source === "string");
    const source = row.source === "relay" && row.relay_provider_id === "lens.thread-script" && row.relay_message_id === row.id
      ? "local_script" : row.source;
    const key = JSON.stringify([source, row.author_id]);
    if (groups.has(key)) continue;
    groups.set(key, {
      source, author_id: row.author_id, author_label: row.author_label ?? "", last_reply_at: milliseconds(row.created_at),
    });
    if (groups.size === 32) break;
  }
  return [...groups.values()];
}

/** The recipients of many discussions together, and who answered, from the authors that were read already. */
export async function participantsOf(store: LensStoreTransport, subject: string, page: LensReadResult, authors: ReadonlyMap<string, readonly LensRow[]>) {
  const members = new Map([...authors.keys()].map(id => [id, [] as CommentThreadRecipient[]]));
  for await (const row of relatedRows(store, subject, page, "comment_thread_recipients", "thread_id",
    [...authors.keys()], [{ col: "added_at" }, { col: "insertion_order" }])) {
    if (row.project_id === "") continue;
    const own = members.get(String(row.thread_id))!;
    const next = member(row, String(row.thread_id));
    check(own.length < 256 && !own.some(({ id }) => id === next.id));
    own.push(next);
  }
  return new Map([...authors].map(([id, rows]) => {
    const answers = rows.filter(row => row.author_type === "agent" && row.author_id !== "")
      .sort((a, b) => Number(b.created_at) - Number(a.created_at) || Number(b.number) - Number(a.number)).slice(0, 500);
    return [id, { recipients: members.get(id)!, repliers: repliersOf(id, answers) }];
  }));
}

/** The full composer includes tombstones. Repliers are suggestions only. */
export async function participantContext(reader: Reader, subject: string, id: string, includeRemoved = true, revision?: number) {
  const store = snapshot(reader, revision);
  const thread = { col: "thread_id", op: "eq", value: id } as const;
  const recipients = await store.read({
    table: "comment_thread_recipients", subject, limit: 256,
    filter: [thread, { col: "project_id", op: "ne", value: "" },
      ...(includeRemoved ? [] : [{ col: "removed_at", op: "is_null" } as const])],
    orderBy: [{ col: "added_at" }, { col: "insertion_order" }],
  });
  check(!recipients.truncated && recipients.rows.length <= 256);
  const members = recipients.rows.map(row => member(row, id));
  check(new Set(members.map(item => item.id)).size === members.length
    && (includeRemoved || members.every(item => item.removed_at === null)));
  const replies = await store.read({
    table: "comment_entries", subject, limit: 500,
    columns: ["thread_id", "id", "source", "relay_provider_id", "relay_message_id", "author_id", "author_label", "created_at"],
    filter: [thread, { col: "author_type", op: "eq", value: "agent" }, { col: "author_id", op: "ne", value: "" }],
    orderBy: [{ col: "created_at", dir: "desc" }, { col: "number", dir: "desc" }],
  });
  check(replies.rows.length <= 500 && (!replies.truncated || replies.rows.length === 500));
  return { repliers: repliersOf(id, replies.rows), recipients: members };
}

export async function recipientsList(store: Reader, current: Current, { include_removed = false }: { include_removed?: boolean },
  owner: Owner): Promise<CommentRecipientsListResult> {
  scoped(current, owner);
  if (typeof include_removed !== "boolean") throw new LensStoreError("invalid_params", "Invalid include_removed");
  const { subject, revision, thread: { id } } = current;
  await owner.assertCurrent();
  const context = await participantContext(store, subject, id, include_removed, revision);
  await owner.assertCurrent();
  return { thread_id: id, ...context };
}

// Only issued capabilities for this exact registration may be revoked. The
// same identity can also have mentions and earlier, removed registrations.
async function issuedFor(reader: Reader, subject: string, thread: string, recipient: string) {
  const issued = new Map<string, string>();
  const limit = 256;
  for (let offset = 0; ; offset += limit) {
    const caps = await reader.read({ subject, table: "comment_reply_capabilities", limit, offset,
      columns: ["thread_id", "state", "entry_recipient_id", "request_id"],
      filter: [{ col: "thread_id", op: "eq", value: thread }, { col: "state", op: "eq", value: "issued" }],
      orderBy: [{ col: "entry_recipient_id" }],
    });
    check(caps.rows.length <= limit && (!caps.truncated || caps.rows.length === limit));
    if (!caps.rows.length) break;
    const requests = new Map<string, string>();
    for (const row of caps.rows) {
      const { entry_recipient_id, request_id } = row;
      check(row.thread_id === thread && row.state === "issued" && typeof entry_recipient_id === "string"
        && entry_recipient_id && typeof request_id === "string" && request_id && !requests.has(entry_recipient_id));
      requests.set(entry_recipient_id, request_id);
    }
    const linked = await reader.read({ subject, table: "comment_entry_recipients", limit,
      columns: ["id", "thread_recipient_id"],
      filter: [{ col: "id", op: "in", value: [...requests.keys()] },
        { col: "thread_recipient_id", op: "eq", value: recipient }],
    });
    check(!linked.truncated && linked.rows.length <= requests.size);
    for (const row of linked.rows) {
      check(typeof row.id === "string" && row.thread_recipient_id === recipient && !issued.has(row.id));
      const request = requests.get(row.id);
      check(request);
      issued.set(row.id, request);
    }
    if (!caps.truncated) break;
  }
  return issued;
}

export async function prepareRecipientRemove(store: Pick<LensStoreTransport, "read" | "batch">, current: Current,
  args: { thread_id: string; recipient_id: string }, intent: { mutationId: string; nowMs: number }, owner: Owner) {
  scoped(current, owner);
  const { subject, revision, thread: { id: thread } } = current;
  const id = typeof args.recipient_id === "string" ? args.recipient_id.trim() : "";
  if (args.thread_id !== thread || !id || Array.from(id).length > 128 || /[\p{Cc}\p{Cs}]/u.test(id)) {
    throw new LensStoreError("invalid_params", "Invalid thread recipient");
  }
  const filter = [{ col: "id", op: "eq", value: id }, { col: "thread_id", op: "eq", value: thread },
    { col: "project_id", op: "ne", value: "" }] as const;
  await owner.assertCurrent();
  const reader = snapshot(store, revision);
  const page = await reader.read({ subject, table: "comment_thread_recipients", filter, limit: 1 });
  check(!page.truncated && page.rows.length <= 1);
  if (!page.rows.length) throw new LensStoreError("not_found", "comment thread recipient not found: " + id);
  const result = member(page.rows[0], thread);
  check(result.id === id);
  if (result.removed_at !== null) return async () => {
    await owner.assertCurrent();
    return result;
  };
  const issued = await issuedFor(reader, subject, thread, id);
  const ids = [...issued.keys()].sort();
  const operations: LensWriteOp[] = [{
    op: "update", table: "comment_thread_recipients", expectChanges: { min: 1, max: 1 },
    filter: [...filter, { col: "removed_at", op: "is_null" }], set: { removed_at: intent.nowMs / 1000 },
  }];
  for (let start = 0; start < ids.length; start += 256) {
    const page = ids.slice(start, start + 256);
    operations.push({ op: "update", table: "comment_reply_capabilities", expectChanges: { min: page.length, max: page.length },
      filter: [{ col: "thread_id", op: "eq", value: thread }, { col: "state", op: "eq", value: "issued" },
        { col: "entry_recipient_id", op: "in", value: page }],
      set: { state: "revoked", state_at_ms: intent.nowMs, revoked_reason: "recipient_removed" } });
  }
  const commit = prepare(store, { subject, revision }, intent, "comments.recipient_remove", operations,
    { ...result, removed_at: intent.nowMs });
  return async () => {
    await owner.assertCurrent();
    const removed = await commit();
    if (issued.size && owner.tidyCredentials) {
      try {
        await owner.tidyCredentials([...issued.values()]);
      } catch {
        // The store already revoked access. Reconciliation can retry host file cleanup.
      }
    }
    return removed;
  };
}

/** Newest accepted snapshot across discussions. This never grants delivery rights. */
export async function lastSent(reader: Reader, subject: string): Promise<CommentLastSent | null> {
  const store = snapshot(reader);
  const limit = 32;
  for (let offset = 0; ; offset += limit) {
    const receipts = await store.read({ subject, table: "comment_entry_receipts", limit, offset,
      columns: ["entry_recipient_id", "recorded_at", "state"],
      filter: [{ col: "state", op: "eq", value: "accepted_by_bus" }],
      orderBy: [{ col: "recorded_at", dir: "desc" }, { col: "insertion_order", dir: "desc" }],
    });
    check(receipts.rows.length <= limit && (!receipts.truncated || receipts.rows.length === limit));
    if (!receipts.rows.length) return null;
    const ids = receipts.rows.map(row => {
      check(row.state === "accepted_by_bus" && typeof row.entry_recipient_id === "string" && row.entry_recipient_id);
      return row.entry_recipient_id;
    });
    const targets = await store.read({ subject, table: "comment_entry_recipients", limit,
      columns: ["id", "project_id", "kind", "source", "target_id", "label"],
      filter: [{ col: "id", op: "in", value: ids }] });
    check(!targets.truncated && targets.rows.length <= ids.length);
    for (const receipt of receipts.rows) {
      const row = targets.rows.find(target => target.id === receipt.entry_recipient_id);
      if (!row) continue;
      check(row.label === null || typeof row.label === "string");
      return { recipient: entryRecipientIdentity(row), label: row.label ?? "", sent_at: milliseconds(receipt.recorded_at) };
    }
    if (!receipts.truncated) return null;
  }
}
