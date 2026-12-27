import type { CommentDecisionSummary, CommentDecisionSummariesResult } from "../runtime/types/comments";
import type { BoardThreadSource } from "../stores/actionColumns/threadLifecycle";
import { projectId, subjectFilter } from "./subjects";
import { entryPreview } from "./storage/entries";
import { LensStoreError, type LensReadRequest, type LensStoreTransport } from "./storage/transport";

type Board = { generation: BoardThreadSource["generation"]; actionItems: Pick<BoardThreadSource["actionItems"], "listDecisions"> };
type Store = Pick<LensStoreTransport, "read">;
type Group = {
  summary: Pick<CommentDecisionSummary, "count" | "open_threads" | "state" | "only_thread" | "latest">;
  active: number;
  candidates: string[];
};
type Thread = { group: Group; ref: string; state: "open" | "closed"; created: number; empty: boolean };

function check(valid: unknown): asserts valid {
  if (!valid) throw new LensStoreError("invalid_response", "Invalid Board discussion snapshot");
}

// One global change cursor covers all the subjects in a batch, even when
// individual subjects have different revisions.
export async function readBoardSummaries(store: Store, board: Pick<BoardThreadSource, "generation">,
  kind: "decision" | "task", query: string[] | string) {
  const generation = board.generation();
  function current() {
    if (generation === null || board.generation() !== generation)
      throw new LensStoreError("forbidden", "Board discussions unavailable");
  }
  let snapshot: { seq: number; bootEpoch: string } | undefined;
  async function* rows(request: Omit<LensReadRequest, "subject">) {
    for (let offset = 0; ; offset += 2000) {
      current();
      const page = await store.read({ ...request, subject: kind + "-summaries", offset, limit: 2000 });
      current();
      snapshot ??= { seq: page.seq, bootEpoch: page.bootEpoch };
      if (snapshot.seq !== page.seq || snapshot.bootEpoch !== page.bootEpoch)
        throw new LensStoreError("conflict", "Discussions changed during summary read");
      check(page.rows.length <= 2000 && (!page.truncated || page.rows.length === 2000));
      yield* page.rows;
      if (!page.truncated) break;
    }
  }
  const groups = new Map<string, Group>();
  const threads = new Map<string, Thread>();
  const projects = new Map<string, string | null>();
  for await (const row of rows({
    table: "comment_threads", columns: ["id", "ref_number", "subject_key", "project_id", "state", "created_at"],
    filter: [{ col: "subject_kind", op: "eq", value: kind }, { col: "subject_version", op: "eq", value: 1 },
      typeof query === "string" ? { col: "project_id", op: "eq", value: query } : { col: "subject_key", op: "in", value: query }],
    orderBy: [{ col: "id" }],
  })) {
    const { id, ref_number, subject_key: key, project_id, state, created_at } = row;
    check(typeof id === "string" && !threads.has(id) && typeof key === "string"
      && typeof ref_number === "number" && Number.isSafeInteger(ref_number) && ref_number > 0
      && (project_id === null || typeof project_id === "string") && (state === "open" || state === "closed")
      && typeof created_at === "number" && Number.isFinite(created_at)
      && (typeof query === "string" ? query === project_id : query.includes(key)));
    let group = groups.get(key);
    if (!group) {
      group = { active: -Infinity, candidates: [], summary: { count: 0, open_threads: 0,
        state: "closed", only_thread: { id, created_at: Math.trunc(created_at * 1000) }, latest: null } };
      groups.set(key, group);
      projects.set(key, project_id);
    } else {
      if (kind === "decision") check(projects.get(key) === project_id);
      group.summary.only_thread = null;
    }
    if (state === "open") {
      group.summary.open_threads++;
      group.summary.state = state;
    }
    threads.set(id, { group, ref: "TH-" + ref_number, state, created: created_at, empty: true });
  }

  // Count using narrow rows. Only fetch bodies for the selected subjects.
  const ids = [...threads.keys()];
  for (let start = 0; start < ids.length; start += 256) {
    const seen = new Set<Group>();
    const batch = ids.slice(start, start + 256);
    for await (const row of rows({
      table: "comment_entries", columns: ["thread_id", "id", "created_at"],
      filter: [{ col: "thread_id", op: "in", value: batch }],
      orderBy: [{ col: "insertion_order", dir: "desc" }],
    })) {
      const { id, thread_id, created_at } = row;
      check(typeof thread_id === "string" && typeof id === "string" && typeof created_at === "number" && Number.isFinite(created_at));
      const thread = threads.get(thread_id);
      check(thread && batch.includes(thread_id));
      thread.empty = false;
      const { group } = thread;
      group.summary.count++;
      group.active = Math.max(group.active, created_at);
      if (!seen.has(group)) group.candidates.push(id);
      seen.add(group);
    }
  }
  for (const { group, empty, created } of threads.values()) if (empty) group.active = Math.max(group.active, created);

  async function previews(selected: Group[]) {
    // A subject spanning multiple IN batches has one candidate per batch.
    // Compare them in the store's insertion order, never by wall clock.
    const latest: string[] = [];
    for (const { candidates } of selected) {
      while (candidates.length > 1) {
        const subset = candidates.splice(0, 256);
        const first = await rows({ table: "comment_entries", columns: ["id"], filter: [{ col: "id", op: "in", value: subset }],
          orderBy: [{ col: "insertion_order", dir: "desc" }] }).next();
        check(!first.done && typeof first.value.id === "string" && subset.includes(first.value.id));
        candidates.push(first.value.id);
      }
      if (candidates.length) latest.push(candidates[0]);
    }
    // Bodies may contain 8,000 Unicode characters each. Keep responses small.
    for (let start = 0; start < latest.length; start += 16) {
      for await (const row of rows({
        table: "comment_entries", filter: [{ col: "id", op: "in", value: latest.slice(start, start + 16) }],
        columns: ["id", "thread_id", "address", "body", "created_at", "kind", "author_type", "author_id", "author_label",
          "source", "relay_provider_id", "relay_message_id", "reply_to_entry_id", "reply_capability_id"],
      })) {
        const thread = typeof row.thread_id === "string" && threads.get(row.thread_id);
        check(thread && thread.group.candidates[0] === row.id && !thread.group.summary.latest);
        thread.group.summary.latest = entryPreview(row, thread.ref);
        thread.group.summary.state = thread.state;
      }
    }
    current();
    check(selected.every(({ summary }) => !summary.count || summary.latest));
  }
  return { groups, projects, previews, current };
}

async function summaries(store: Store, board: Board, query: string[] | string): Promise<CommentDecisionSummariesResult> {
  const { groups, projects, previews, current } = await readBoardSummaries(store, board, "decision", query);
  const cursors = new Set<string>();
  let cursor: string | undefined;
  const visible = new Map<string, { ref: string | null; title: string | null }>();
  while (visible.size < groups.size) {
    current();
    const page = await board.actionItems.listDecisions({ limit: 100, ...(cursor && { cursor }),
      ...(typeof query === "string" && { project_id: query }) });
    current();
    for (const decision of page.decisions) {
      const group = groups.get(decision.id);
      if (!group || projects.get(decision.id) !== decision.project_id) continue;
      check(!visible.has(decision.id));
      visible.set(decision.id, { ref: decision.ref,
        title: "title" in decision && typeof decision.title === "string" ? decision.title : null });
    }
    if (!page.has_more) break;
    check(page.next_cursor && !cursors.has(page.next_cursor));
    cursor = page.next_cursor;
    cursors.add(cursor);
  }
  const ordered = typeof query === "string"
    ? [...visible.keys()].sort((a, b) => groups.get(b)!.active - groups.get(a)!.active || (a < b ? -1 : a > b ? 1 : 0))
    : query.filter(key => visible.has(key));
  const selected = ordered.slice(0, 200);
  await previews(selected.map(key => groups.get(key)!));
  current();
  return {
    summaries: selected.map(decision_id => ({ decision_id, ...visible.get(decision_id)!, ...groups.get(decision_id)!.summary })),
    has_more: ordered.length > 200,
  };
}

export function decisionSummaryCommands(store: Store, board: Board) {
  return {
    async listDecisionSummaries(ids: readonly string[]) {
      if (!Array.isArray(ids) || ids.length < 1 || ids.length > 200)
        throw new LensStoreError("invalid_params", "Expected 1 to 200 decision IDs");
      return summaries(store, board, [...new Set(ids.map(decisionId => subjectFilter({ kind: "decision", decisionId })[1]))]);
    },
    async listProjectDecisionSummaries(project: string) {
      return summaries(store, board, projectId(project));
    },
  };
}
