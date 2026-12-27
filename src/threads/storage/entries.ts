import type { CommentThread, CommentEntryPreview, CommentEntriesListResult, CommentEntry, CommentEntryRecipient, CommentReceipt } from "../../runtime/types/comments";
import { parseEntryAddress } from "../entryAddress";
import { addStoredAttachment } from "./attachments";
import { parseStoredMetadata } from "./metadata";
import { LensStoreError, type LensReadRequest, type LensReadResult, type LensRow, type LensStoreTransport } from "./transport";

function check(condition: unknown): asserts condition {
  if (!condition) throw new LensStoreError("invalid_response", "Incomplete comment entry or delivery evidence");
}

function text(value: unknown): string {
  check(typeof value === "string");
  return value;
}

function optional(value: unknown): string | null {
  return value === null ? null : text(value);
}

function positive(value: unknown): number {
  check(typeof value === "number" && Number.isSafeInteger(value) && value > 0);
  return value;
}

function milliseconds(value: unknown): number {
  check(typeof value === "number" && Number.isFinite(value));
  return Math.trunc(value * 1000);
}

function entryFields(row: LensRow, threadRef: string): Omit<CommentEntryPreview, "preview"> {
  const address = text(row.address);
  let parsed;
  try { parsed = parseEntryAddress(address); }
  catch { throw new LensStoreError("invalid_response", "Invalid stored comment address"); }
  check(parsed.threadRef === threadRef && parsed.address === address && parsed.parent);
  const { kind, source, author_type } = row;
  check(author_type === "agent" || author_type === "user");
  check(kind === "note" || kind === "ask" || kind === "reply" || kind === "system");
  check(source === "local_user" || source === "local_reply_door" || source === "relay");
  const id = text(row.id);
  const provider_id = optional(row.relay_provider_id);
  const message_id = optional(row.relay_message_id);
  check((source === "relay") === (provider_id !== null) && (provider_id === null) === (message_id === null));
  const script = provider_id === "lens.thread-script" && message_id === id;
  return {
    id, address, kind,
    author: { type: author_type, id: text(row.author_id), label: text(row.author_label) },
    source: script ? "local_script" : source,
    relay: !script && provider_id !== null && message_id !== null ? { provider_id, message_id } : null,
    created_at: milliseconds(row.created_at),
    reply_to_entry_id: optional(row.reply_to_entry_id), reply_capability_id: optional(row.reply_capability_id),
  };
}

function entry(row: LensRow, thread: { id: string; ref: string }): CommentEntry {
  check(row.thread_id === thread.id);
  const number = positive(row.number);
  return {
    ...entryFields(row, thread.ref), thread_id: thread.id, number, ref: thread.ref + "#" + number,
    body: text(row.body), metadata: parseStoredMetadata(row.metadata_json), recipients: [],
  };
}

export function entryPreview(row: LensRow, threadRef: string): CommentEntryPreview {
  return { ...entryFields(row, threadRef), preview: Array.from(text(row.body)).slice(0, 160).join("") };
}

// Delivery snapshots also include direct agents and file owners without a project.
export function entryRecipientIdentity(row: LensRow): CommentEntryRecipient["recipient"] {
  return { project_id: text(row.project_id), kind: text(row.kind), source: text(row.source), target_id: text(row.target_id) };
}

function recipient(row: LensRow): CommentEntryRecipient {
  const { origin } = row;
  check(origin === "mention" || origin === "thread");
  check((origin === "mention") === (row.mention_ordinal !== null) && (origin === "thread") === (row.thread_recipient_id !== null));
  return {
    id: text(row.id), origin, thread_recipient_id: optional(row.thread_recipient_id),
    mention_ordinal: row.mention_ordinal === null ? null : positive(row.mention_ordinal),
    link_id: optional(row.link_id), label: optional(row.label),
    recipient: entryRecipientIdentity(row),
    agent_id: optional(row.agent_id), session_id: optional(row.session_id),
    admitted_at: milliseconds(row.admitted_at), delivery: null,
  };
}

function receipt(row: LensRow): CommentReceipt {
  const { state } = row;
  check(state === "not_sent" || state === "accepted_by_bus" || state === "delivered" || state === "failed" || state === "unknown");
  const provider_id = optional(row.provider_id);
  const message_id = optional(row.message_id);
  if (state === "accepted_by_bus" || state === "delivered") check(provider_id && message_id);
  return {
    id: text(row.id), entry_recipient_id: text(row.entry_recipient_id), state, provider_id, message_id,
    detail: text(row.detail), recorded_at: milliseconds(row.recorded_at),
  };
}

// Each read has its own transaction. Never splice evidence from another snapshot
// onto an earlier page. A short, truncated read cannot prove a complete result.
export async function* relatedRows(
  store: LensStoreTransport, subject: string, snapshot: LensReadResult, table: string, column: string,
  ids: string[], orderBy: LensReadRequest["orderBy"], columns?: LensReadRequest["columns"],
) {
  const limit = 2000;
  for (let start = 0; start < ids.length; start += 256) {
    const filter = [{ col: column, op: "in" as const, value: ids.slice(start, start + 256) }];
    for (let offset = 0; ; offset += limit) {
      const page = await store.read({ subject, table, filter, orderBy, limit, offset, ...(columns && { columns }) });
      if (page.bootEpoch !== snapshot.bootEpoch || page.revision !== snapshot.revision) {
        throw new LensStoreError("conflict", "Comment thread changed during read");
      }
      check(page.rows.length <= limit && (!page.truncated || page.rows.length === limit));
      for (const row of page.rows) {
        check(filter[0].value.includes(text(row[column])));
        yield row;
      }
      if (!page.truncated) break;
    }
  }
}

async function snapshots(store: LensStoreTransport, subject: string, snapshot: LensReadResult, entries: CommentEntry[]) {
  const byId = new Map(entries.map(item => [item.id, item]));
  check(byId.size === entries.length);
  const recipients = new Map<string, { entry: CommentEntry; row: CommentEntryRecipient }>();
  for await (const raw of relatedRows(store, subject, snapshot, "comment_entry_recipients", "entry_id",
    [...byId.keys()], [{ col: "admitted_at" }, { col: "insertion_order" }])) {
    const parent = byId.get(text(raw.entry_id));
    const row = recipient(raw);
    check(parent && !recipients.has(row.id));
    recipients.set(row.id, { entry: parent, row });
  }
  for await (const raw of relatedRows(store, subject, snapshot, "comment_entry_attachments", "entry_id",
    [...byId.keys()], [{ col: "entry_id" }, { col: "number" }])) {
    const parent = byId.get(text(raw.entry_id));
    check(parent);
    addStoredAttachment(parent.attachments ??= [], raw);
  }
  const ids = [...recipients.keys()];
  const accepted = new Set<string>();
  const hidden = new Set<string>();
  for await (const raw of relatedRows(store, subject, snapshot, "comment_superseded_snapshots", "entry_recipient_id",
    ids, [{ col: "entry_recipient_id" }])) {
    hidden.add(text(raw.entry_recipient_id));
  }
  // Supersession loses to any late acceptance. Display the highest receipt
  // number even when the final state differs from the acceptance.
  const latest = new Map<string, number>();
  for await (const raw of relatedRows(store, subject, snapshot, "comment_entry_receipts", "entry_recipient_id",
    ids, [{ col: "entry_recipient_id" }, { col: "number" }])) {
    const evidence = receipt(raw);
    const id = evidence.entry_recipient_id;
    const target = recipients.get(id);
    check(target);
    if (evidence.state === "accepted_by_bus" || evidence.state === "delivered") {
      accepted.add(target.entry.id);
      hidden.delete(id);
    }
    const number = positive(raw.number);
    if (number > (latest.get(id) ?? 0)) {
      latest.set(id, number);
      target.row.delivery = evidence;
    }
  }
  for (const { entry, row } of recipients.values()) {
    if (!hidden.has(row.id)) entry.recipients.push(row);
  }
  return accepted;
}

/** Page lightweight indexes first. Never load reply bodies for the file Send list. */
export async function unsentEntries(store: LensStoreTransport, subject: string, snapshot: LensReadResult,
  threads: Map<string, CommentThread>, limit: number) {
  const candidates: string[] = [];
  for await (const row of relatedRows(store, subject, snapshot, "comment_entries", "thread_id",
    [...threads.keys()], [{ col: "created_at" }, { col: "number" }, { col: "id" }],
    ["thread_id", "number", "id", "kind", "source"])) {
    const thread = threads.get(text(row.thread_id));
    check(thread);
    thread.entry_count = Math.max(thread.entry_count, positive(row.number));
    if (row.source === "local_user" && (row.kind === "note" || row.kind === "ask")) candidates.push(text(row.id));
  }
  const items = [];
  for (let i = 0; i < candidates.length && items.length < limit; i += 100) {
    const ids = candidates.slice(i, i + 100);
    const entries = [];
    for await (const row of relatedRows(store, subject, snapshot, "comment_entries", "id", ids,
      [{ col: "created_at" }, { col: "number" }, { col: "id" }])) {
      const thread = threads.get(text(row.thread_id));
      check(thread && row.source === "local_user" && (row.kind === "note" || row.kind === "ask"));
      entries.push(entry(row, thread));
    }
    check(entries.length === ids.length);
    const accepted = await snapshots(store, subject, snapshot, entries);
    for (const entry of entries) {
      if (!accepted.has(entry.id)) items.push({ entry, thread: threads.get(entry.thread_id)! });
    }
  }
  return items;
}

/** What says who wrote an entry, without its text. */
export const AUTHOR_COLUMNS = ["thread_id", "number", "id", "source", "relay_provider_id", "relay_message_id",
  "author_type", "author_id", "author_label", "created_at"];

/** The newest entries of many discussions, read together: first who wrote when, then only the texts that are shown. */
export async function newestEntries(store: LensStoreTransport, subject: string, snapshot: LensReadResult,
  threads: readonly CommentThread[], limit: number) {
  const byId = new Map(threads.map(thread => [thread.id, { thread, authors: [] as LensRow[], entries: [] as CommentEntry[], before: null as number | null }]));
  for await (const row of relatedRows(store, subject, snapshot, "comment_entries", "thread_id",
    [...byId.keys()], [{ col: "thread_id" }, { col: "number", dir: "desc" }], AUTHOR_COLUMNS)) {
    const { authors } = byId.get(text(row.thread_id))!;
    check(!authors.length || positive(row.number) < Number(authors.at(-1)!.number));
    authors.push(row);
  }
  const shown: string[] = [];
  for (const found of byId.values()) {
    const { thread, authors } = found;
    thread.entry_count = authors.length ? positive(authors[0].number) : 0;
    if (authors.length > limit) found.before = positive(authors[limit - 1].number);
    shown.push(...authors.slice(0, limit).map(row => text(row.id)));
  }
  const entries: CommentEntry[] = [];
  // A text has at most 8000 characters, so a page stays far below what one answer may hold.
  for (let i = 0; i < shown.length; i += 100) {
    for await (const row of relatedRows(store, subject, snapshot, "comment_entries", "id", shown.slice(i, i + 100), [{ col: "id" }])) {
      const found = byId.get(text(row.thread_id));
      check(found);
      const item = entry(row, found.thread);
      found.entries.push(item);
      entries.push(item);
    }
  }
  check(entries.length === shown.length);
  await snapshots(store, subject, snapshot, entries);
  for (const found of byId.values()) found.entries.sort((a, b) => a.number - b.number);
  return byId;
}

/** The caller resolves and authorizes the thread within the supplied storage subject. */
export async function entriesSnapshot(
  store: LensStoreTransport, subject: string, thread: { id: string; ref: string },
  { before = null, limit = 50 }: { before?: number | null; limit?: number } = {},
) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error("limit must be between 1 and 200");
  if (before !== null && (!Number.isSafeInteger(before) || before < 1)) throw new Error("before must be a positive number");
  const filter = [{ col: "thread_id", op: "eq", value: thread.id }] satisfies NonNullable<LensReadRequest["filter"]>;
  const page = await store.read({
    subject, table: "comment_entries", limit, orderBy: [{ col: "number", dir: "desc" }],
    filter: before === null ? filter : [...filter, { col: "number", op: "lt", value: before }],
  });
  check(page.rows.length <= limit && (!page.truncated || page.rows.length === limit));
  const entries = page.rows.map(row => entry(row, thread)).reverse();
  for (let i = 0; i < entries.length; ++i) {
    check(before === null || entries[i].number < before);
    check(i === 0 || entries[i - 1].number < entries[i].number);
  }
  await snapshots(store, subject, page, entries);
  const result: CommentEntriesListResult = {
    thread_id: thread.id, entries, before: page.truncated ? entries[0].number : null,
  };
  return { page: result, revision: page.revision, seq: page.seq, bootEpoch: page.bootEpoch };
}

export async function entriesList(...args: Parameters<typeof entriesSnapshot>): Promise<CommentEntriesListResult> {
  return (await entriesSnapshot(...args)).page;
}

/** Watch the newest page of one authorized discussion. Older pages use entriesList. */
export async function* watchEntries(
  store: LensStoreTransport, subject: string, thread: { id: string; ref: string }, signal: AbortSignal,
) {
  let conflicts = 0;
  while (!signal.aborted) {
    let snapshot;
    try {
      snapshot = await entriesSnapshot(store, subject, thread);
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof LensStoreError && error.kind === "conflict" && ++conflicts <= 2) continue;
      throw error;
    }
    if (signal.aborted) return;
    conflicts = 0;
    const { page, revision, bootEpoch, seq } = snapshot;
    yield { page, revision };

    // Watch from the read itself. A write during rendering must be observable
    // even if it happened before the consumer requested the next page.
    let afterSeq = seq;
    while (!signal.aborted) {
      const changes = await store.changes({ subject, afterSeq, expectedBootEpoch: bootEpoch, waitMs: 5000 }, signal);
      if (signal.aborted) return;
      if (changes.gap || changes.bootEpoch !== bootEpoch || changes.currentRevision !== revision
          || changes.events.length || changes.nextSeq < afterSeq) break;
      afterSeq = changes.nextSeq;
    }
  }
}
