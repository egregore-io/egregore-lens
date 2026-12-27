import type { CommentRecipientIdentity } from "@/runtime/types/comments";
import { elementSubject } from "@/threads/elementOwner";
import { validateRecipient } from "@/threads/storage/metadata";
import { LensStoreError, type LensFilter, type LensReadRequest, type LensRow, type LensStoreTransport,
  type LensWriteOp } from "@/threads/storage/transport";
import { boardThreadSubject } from "../actionColumns/threadLifecycle";

const eq = (col: string, value: string): LensFilter => ({ col, op: "eq", value });
const active: LensFilter = { col: "removed_at", op: "is_null" };
const one = { min: 1, max: 1 };
const members = "comment_thread_recipients";

function id(value: unknown) {
  if (typeof value !== "string" || !value) throw new LensStoreError("invalid_response", "Missing discussion or file ID");
  return value;
}

/** Host only, after a successful project relink. Retry in project order on the same store.
 * Revisions and change subscriptions belong to each file or Board item, not the project. */
export async function relinkProjectRecipient(store: LensStoreTransport, former: CommentRecipientIdentity, next: CommentRecipientIdentity) {
  const old = validateRecipient(former), replacement = validateRecipient(next);
  const { project_id, kind, source, target_id } = old;
  if (replacement.project_id !== project_id || replacement.kind !== kind || replacement.source !== source
    || Array.from(replacement.target_id).length > 256 || replacement.target_id.trim() !== replacement.target_id) {
    throw new LensStoreError("invalid_request", "Invalid project relink");
  }
  if (replacement.target_id === target_id) return;
  const project = eq("project_id", project_id);
  const owner = [project, eq("owner_kind", "agent"), eq("recipient_kind", kind), eq("recipient_source", source),
    eq("recipient_target_id", target_id)];
  const link = [project, eq("kind", kind), eq("source", source), active];
  let boot: string | undefined;
  function check(epoch: string) {
    boot ??= epoch;
    if (boot !== epoch) throw new LensStoreError("wrong_boot", "Lens store restarted");
  }
  async function read(request: LensReadRequest) {
    const page = await store.read(request);
    check(page.bootEpoch);
    return page;
  }
  async function collect(table: string, columns: string[], filter: LensFilter[]) {
    const rows: LensRow[] = [];
    let seq: number | undefined;
    for (;;) {
      const page = await read({ subject: "lens", table, columns, filter, orderBy: [{ col: "insertion_order" }],
        limit: 2000, offset: rows.length });
      seq ??= page.seq;
      if (seq !== page.seq) throw new LensStoreError("conflict", "Project changed during relink");
      rows.push(...page.rows);
      if (!page.truncated) return rows;
      if (!page.rows.length) throw new LensStoreError("invalid_response", "Incomplete project relink");
    }
  }

  // Finish discovery before changing any row that participates in pagination.
  const groups = new Map<string, { file?: string; threads: string[] }>();
  for (const row of await collect("file_owners", ["file_id"], owner)) {
    const file = id(row.file_id);
    groups.set("file:" + file, { file, threads: [] });
  }
  const pending = await collect(members, ["thread_id"], [...link, eq("target_id", target_id)]);
  for (let i = 0; i < pending.length; i += 256) {
    const ids = pending.slice(i, i + 256).map(row => id(row.thread_id));
    const threads = await collect("comment_threads", ["id", "subject_kind", "subject_key"],
      [eq("state", "open"), { col: "id", op: "in", value: ids }]);
    for (const row of threads) {
      const key = id(row.subject_key), type = row.subject_kind;
      const subject = type === "task" || type === "decision" ? boardThreadSubject(type, key)
        : type === "element" ? elementSubject(key) : "file:" + key;
      const group = groups.get(subject) ?? { threads: [] as string[] };
      group.threads.push(id(row.id));
      groups.set(subject, group);
    }
  }

  for (const [subject, { file, threads }] of groups) {
    let revision: number | undefined;
    async function current(request: Omit<LensReadRequest, "subject">) {
      const page = await read({ ...request, subject });
      revision ??= page.revision;
      if (revision !== page.revision) throw new LensStoreError("stale_revision", "Discussion changed during relink");
      if (page.truncated) throw new LensStoreError("limit_exceeded", "Incomplete project relink");
      return page.rows;
    }
    const operations: LensWriteOp[] = [];
    const now = Date.now() / 1000;
    if (file) {
      const filter = [...owner, eq("file_id", file)];
      const rows = await current({ table: "file_owners", columns: ["file_id"], filter, limit: 1 });
      if (rows.length) operations.push({ table: "file_owners", op: "update", filter, expectChanges: one,
        set: { recipient_target_id: replacement.target_id, updated_at: now } });
    }
    const additions: LensRow[] = [];
    for (let i = 0; i < threads.length; i += 256) {
      const ids = threads.slice(i, i + 256);
      const open = await current({ table: "comment_threads", columns: ["id"], limit: ids.length,
        filter: [eq("state", "open"), { col: "id", op: "in", value: ids }] });
      const remove: string[] = [];
      for (const row of open) {
        const thread_id = id(row.id);
        const rows = await current({ table: members, columns: ["id", "project_id", "kind", "source", "target_id", "removed_at"],
          filter: [eq("thread_id", thread_id), { col: "project_id", op: "ne", value: "" }], limit: 256 });
        const matches = rows.filter(r => r.removed_at === null && r.project_id === project_id && r.kind === kind && r.source === source);
        const previous = matches.find(r => r.target_id === target_id);
        if (!previous) continue;
        remove.push(id(previous.id));
        if (matches.some(r => r.target_id === replacement.target_id)) continue;
        if (rows.length >= 256) throw new LensStoreError("limit_exceeded", "Discussion recipient history is full");
        additions.push({ ...replacement, id: crypto.randomUUID().replace(/-/g, ""), thread_id, added_at: now, removed_at: null });
      }
      if (remove.length) operations.push({ table: members, op: "update", set: { removed_at: now },
        filter: [active, { col: "id", op: "in", value: remove }],
        expectChanges: { min: remove.length, max: remove.length } });
    }
    if (additions.length) operations.push({ table: members, op: "insert", rows: additions,
      expectChanges: { min: additions.length, max: additions.length } });
    if (!operations.length || revision === undefined) continue;
    const result = await store.batch({ subject, expectedRevision: revision, mutationId: crypto.randomUUID(),
      operation: "comments.project_relink", visibility: "shared", operations });
    check(result.bootEpoch);
  }
}
