import type {
  CommentFileUnsentItem, CommentLastSent, CommentThreadPage, CommentThreadsListResult,
} from "../../runtime/types/comments";
import { HiddenReviewMark, discussionHeader, discussionFilters, readDiscussion, type Scope } from "./discussion";
import { newestEntries, relatedRows, unsentEntries } from "./entries";
import { participantContext, participantsOf, lastSent } from "./participants";
import { LensStoreError, type LensRow, type LensStoreTransport } from "./transport";

type ListScope = Scope & { subjectClosed?: string | null; lastSent?: CommentLastSent | null };
type Options = { project_id?: string; entry_limit?: number; thread_limit?: number; threads_before?: number | null };

function check(ok: unknown): asserts ok {
  if (!ok) throw new LensStoreError("invalid_response", "Invalid discussion list snapshot");
}

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function milliseconds(value: unknown) {
  check(typeof value === "number" && Number.isFinite(value));
  return Math.trunc(value * 1000);
}

export async function attachAnchors(store: LensStoreTransport, scope: Scope, pages: Pick<CommentThreadPage, "thread">[]) {
  const byId = new Map(pages.map(({ thread }) => [thread.id, thread]));
  const anchors = await store.read({
    subject: scope.subject, table: "file_comment_anchors", limit: byId.size,
    filter: [{ col: "thread_id", op: "in", value: [...byId.keys()] }, { col: "file_id", op: "eq", value: scope.key }],
  });
  check(!anchors.truncated);
  const changes = new Map<string, string | null>();
  for (const row of anchors.rows) {
    const { thread_id, start_line, end_line, change_id, state } = row;
    check(typeof thread_id === "string" && row.file_id === scope.key && (change_id === null || typeof change_id === "string")
      && positive(start_line) && positive(end_line) && end_line >= start_line
      && (state === "placed" || state === "edited" || state === "drifted"));
    const thread = byId.get(thread_id);
    check(thread && !thread.file_anchor);
    thread.file_anchor = { start_line, end_line, state, change_id, change_ref: null, updated_at: milliseconds(row.updated_at) };
    if (change_id !== null) changes.set(change_id, null);
  }
  if (!changes.size) return;
  const refs = await store.read({
    subject: scope.subject, table: "file_change_log", columns: ["id", "ref_number", "file_id"], limit: changes.size,
    filter: [{ col: "id", op: "in", value: [...changes.keys()] }, { col: "file_id", op: "eq", value: scope.key }],
  });
  check(!refs.truncated);
  for (const { id, ref_number, file_id } of refs.rows) {
    check(file_id === scope.key && typeof id === "string" && changes.get(id) === null && positive(ref_number));
    changes.set(id, "FC-" + ref_number);
  }
  for (const { file_anchor } of byId.values()) {
    if (file_anchor?.change_id) file_anchor.change_ref = changes.get(file_anchor.change_id) ?? null;
  }
}

/** Subject-only comments.threads_list. An explicit null suppresses global suggestions. */
export async function threadsList(
  store: LensStoreTransport, scope: ListScope,
  { project_id, entry_limit = 20, thread_limit = 20, threads_before = null }: Options = {},
): Promise<CommentThreadsListResult & { revision: number }> {
  if (!positive(thread_limit) || thread_limit > 50 || !positive(entry_limit) || entry_limit > 100
      || (threads_before !== null && !positive(threads_before))) {
    throw new LensStoreError("invalid_params", "Invalid discussion page bounds");
  }
  const { subject, kind } = scope;
  const filter = discussionFilters(scope, project_id);
  if (threads_before !== null) filter.push({ col: "ref_number", op: "lt", value: threads_before });
  const index = await store.read({
    subject, table: "comment_threads", filter, limit: thread_limit,
    orderBy: [{ col: "ref_number", dir: "desc" }],
  });
  check(index.rows.length <= thread_limit && (!index.truncated || index.rows.length === thread_limit));
  const snapshot: LensStoreTransport = {
    ...store,
    async read(request) {
      const part = await store.read(request);
      if (part.revision !== index.revision || part.bootEpoch !== index.bootEpoch) {
        throw new LensStoreError("conflict", "Discussion list changed during read");
      }
      return part;
    },
  };
  let cursor = threads_before;
  const seen = new Set<string>();
  for (const { id, ref_number } of index.rows) {
    check(typeof id === "string" && id && !seen.has(id) && positive(ref_number) && (cursor === null || ref_number < cursor));
    cursor = ref_number;
    seen.add(id);
  }
  const threads: CommentThreadPage[] = [];
  if (kind === "file_mark") {
    for (const { id, ref_number } of index.rows) {
      // Removed pins consume a cursor position but expose neither the note nor its replies.
      let page;
      try {
        page = await readDiscussion(snapshot, scope, String(id), entry_limit, project_id);
      } catch (error) {
        if (error instanceof HiddenReviewMark) continue;
        throw error;
      }
      const { thread, entries, entries_before } = page;
      check(thread.ref === "TH-" + ref_number);
      const details = entry_limit > 1 ? await participantContext(snapshot, subject, thread.id) : { recipients: null, repliers: null };
      threads.push({ thread, entries, entries_before, ...details });
    }
  } else if (index.rows.length) {
    // All of them together: the number of discussions does not multiply the reads.
    const closed = new Map<string, LensRow>();
    for await (const row of relatedRows(snapshot, subject, index, "comment_thread_closures", "thread_id",
      index.rows.filter(({ state }) => state === "closed").map(({ id }) => String(id)), [{ col: "thread_id" }])) {
      check(!closed.has(String(row.thread_id)));
      closed.set(String(row.thread_id), row);
    }
    const headers = [];
    for (const row of index.rows) {
      headers.push(await discussionHeader(snapshot, scope, String(row.id), { ...index, rows: [row], truncated: false }, project_id, undefined, closed));
    }
    const newest = await newestEntries(snapshot, subject, index, headers, entry_limit);
    const details = entry_limit > 1
      ? await participantsOf(snapshot, subject, index, new Map([...newest].map(([id, { authors }]) => [id, authors]))) : null;
    for (const [id, { thread, entries, before }] of newest) {
      threads.push({ thread, entries, entries_before: before, ...details?.get(id) ?? { recipients: null, repliers: null } });
    }
  }
  if (kind === "file" && threads.length) await attachAnchors(snapshot, scope, threads);
  return {
    threads, revision: index.revision, threads_before: index.truncated ? cursor : null,
    last_sent: threads_before !== null ? null
      : scope.lastSent === undefined ? await lastSent(snapshot, subject) : scope.lastSent,
    subject_closed: scope.subjectClosed ?? null,
  };
}

/** Open whole-file discussions only. Group reads by page, never by thread. */
export async function fileUnsent(store: LensStoreTransport, scope: Scope, limit = 200) {
  if (!positive(limit) || limit > 200) throw new LensStoreError("invalid_params", "Invalid unsent list limit");
  if (scope.kind !== "file" || scope.detached || !scope.path) throw new LensStoreError("forbidden", "Current file required");
  const items: CommentFileUnsentItem[] = [];
  const { subject } = scope;
  let first: { revision: number; bootEpoch: string } | undefined;
  const snapshot: LensStoreTransport = {
    ...store,
    async read(request) {
      const part = await store.read(request);
      first ??= part;
      if (part.revision !== first.revision || part.bootEpoch !== first.bootEpoch) {
        throw new LensStoreError("conflict", "File discussions changed during read");
      }
      return part;
    },
  };
  for (let offset = 0; ; offset += 50) {
    const page = await snapshot.read({
      subject, table: "comment_threads", orderBy: [{ col: "ref_number" }], limit: 50, offset,
      filter: [...discussionFilters(scope), { col: "state", op: "eq", value: "open" }],
    });
    check(page.rows.length <= 50 && (!page.truncated || page.rows.length === 50));
    const threads = new Map<string, CommentFileUnsentItem["thread"]>();
    for (const row of page.rows) {
      check(row.state === "open" && typeof row.id === "string" && row.id && !threads.has(row.id));
      threads.set(row.id, await discussionHeader(snapshot, scope, row.id, { ...page, rows: [row], truncated: false }));
    }
    items.push(...await unsentEntries(snapshot, subject, page, threads, limit));
    items.sort((a, b) => a.entry.created_at - b.entry.created_at || a.entry.number - b.entry.number || a.entry.id.localeCompare(b.entry.id));
    if (items.length > limit) items.length = limit;
    if (!page.truncated) break;
  }
  if (items.length) await attachAnchors(snapshot, scope, items);
  return { path: scope.path, items };
}
