import { discussionFilters, type Scope } from "./discussion";
import { nextEntryAddress } from "./entryAddress";
import { prepare } from "./mutations";
import { LensStoreError, type LensRow, type LensStoreTransport, type LensWriteOp } from "./transport";

// The owner resolves custom column IDs to their kind before calling Threads.
export function terminalState({ kind, subjectRef }: Scope, state: string) {
  const task = kind === "task";
  if (!(task ? ["not_started", "active", "waiting", "review", "done", "dropped"].includes(state)
    : kind === "decision" && ["open", "decided", "withdrawn"].includes(state))) {
    throw new LensStoreError("invalid_params", "Missing or invalid discussion owner state");
  }
  const noun = task ? "ticket" : "decision";
  const word = state === "dropped" ? "cancelled" : state;
  const terminal = ["done", "cancelled", "decided", "withdrawn"].includes(word);
  return {
    closedReason: terminal ? noun + " " + word : null,
    subjectClosed: terminal && word !== "decided"
      ? (subjectRef ?? "this " + noun) + " is " + word + ": reopen it to start a discussion" : null,
  };
}

// A single commit guards the whole subject. Each IN predicate carries at most
// 256 IDs. A grouped upsert keeps larger subjects within 64 operations.
export async function prepareTerminalClose(
  store: Pick<LensStoreTransport, "read" | "batch">,
  owner: Scope & { assertCurrent(): Promise<void> }, state: string,
  intent: { mutationId: string; nowMs: number },
  /** When it was finished: a later discussion is not closed. With `body` each one says so first. */
  finished?: { id: string; body?: string; at: number },
) {
  const { closedReason } = terminalState(owner, state);
  if (!closedReason) return async (): Promise<string[]> => [];
  const { subject, key, kind, subjectRef } = owner;
  const filter = discussionFilters(owner);
  const outcome = finished?.body === undefined ? undefined : { id: finished.id, at: finished.at, body: finished.body };
  if (!outcome) filter.push({ col: "state", op: "eq", value: "open" });
  // A new discussion after it is a follow-up. Never close it during recovery.
  if (finished) filter.push({ col: "created_at", op: "lte", value: finished.at });
  if (outcome) {
    if (kind !== "decision" || state !== "decided") throw new LensStoreError("invalid_params", "Expected a decision");
    // One atomic batch. The first system entry carries the Board event ID even after a reopen.
    const prior = await store.read({ subject, table: "comment_entries", columns: ["kind", "body"], limit: 1,
      filter: [{ col: "id", op: "eq", value: outcome.id }] });
    if (prior.rows.length) {
      if (prior.rows[0].kind !== "system" || prior.rows[0].body !== outcome.body) {
        throw new LensStoreError("conflict", "Decision event already used");
      }
      return async (): Promise<string[]> => [];
    }
  }
  const page = await store.read({ subject, table: "comment_threads", columns: outcome ? ["id", "ref_number", "state", "closed_at"] : ["id"], filter,
    limit: 2000, orderBy: [{ col: "ref_number" }] });
  if (page.truncated || page.rows.length > 2000) {
    throw new LensStoreError("limit_exceeded", "Discussion closure exceeds one atomic batch");
  }
  // A manual close while the host was away must not lose the earlier answer
  // or change the later close reason.
  const targets = outcome ? page.rows.filter(row => row.state === "open" || Number(row.closed_at) > outcome.at) : page.rows;
  let ids = targets.map(({ id }) => {
    if (typeof id !== "string" || !id) throw new LensStoreError("invalid_response", "Missing discussion ID");
    return id;
  });
  if (new Set(ids).size !== ids.length) throw new LensStoreError("invalid_response", "Repeated discussion ID");
  if (!ids.length) return async (): Promise<string[]> => [];
  const closed_at = intent.nowMs / 1000;
  const operations: LensWriteOp[] = [];
  if (outcome) {
    const entries: LensRow[] = [];
    const closing: string[] = [];
    for (const [index, thread_id] of ids.entries()) {
      const last = await store.read({ subject, table: "comment_entries", columns: ["number", "created_at"], limit: 1,
        filter: [{ col: "thread_id", op: "eq", value: thread_id }], orderBy: [{ col: "number", dir: "desc" }] });
      if (last.revision !== page.revision || last.bootEpoch !== page.bootEpoch) {
        throw new LensStoreError("stale_revision", "Discussion changed");
      }
      if (targets[index].state === "open" && Number(last.rows[0]?.created_at ?? 0) <= outcome.at) closing.push(thread_id);
      const thread = { id: thread_id, ref: "TH-" + targets[index].ref_number };
      const address = await nextEntryAddress(store, { subject, revision: page.revision, thread });
      entries.push({ id: index ? crypto.randomUUID().replace(/-/g, "") : outcome.id, thread_id,
        number: Number(last.rows[0]?.number ?? 0) + 1, address, kind: "system", body: outcome.body,
        author_type: "user", author_id: "user", author_label: "User", source: "local_user", created_at: outcome.at });
    }
    operations.push({ op: "insert", table: "comment_entries", rows: entries, expectChanges: { min: ids.length, max: ids.length } });
    ids = closing;
    filter.push({ col: "state", op: "eq", value: "open" });
  }
  for (let start = 0; start < ids.length; start += 256) {
    const chunk = ids.slice(start, start + 256);
    operations.push(
      { table: "comment_threads", op: "update", filter: [...filter, { col: "id", op: "in", value: chunk }],
        set: { state: "closed", closed_at }, expectChanges: { min: chunk.length, max: chunk.length } },
      { table: "comment_reply_capabilities", op: "update",
        filter: [{ col: "thread_id", op: "in", value: chunk }, { col: "state", op: "eq", value: "issued" }],
        set: { state: "revoked", revoked_reason: "thread_closed", state_at_ms: intent.nowMs } },
    );
  }
  const rows = ids.map(thread_id => ({
    thread_id, subject_kind: kind, subject_key: key, subject_ref: subjectRef, reason: closedReason,
    cause: "subject", closed_at,
  }));
  const upsert = { table: "comment_thread_closures", op: "upsert", conflictColumns: ["thread_id"] } as const;
  if (operations.length + rows.length <= 64) {
    for (const row of rows) operations.push({ ...upsert, row, expectChanges: { min: 1, max: 1 } });
  } else {
    operations.push({ ...upsert, rows, expectChanges: { min: rows.length, max: rows.length } });
  }
  const commit = prepare(store, { subject, revision: page.revision }, intent, "comments.subject_state", operations, ids);
  return async () => {
    await owner.assertCurrent();
    return commit();
  };
}
