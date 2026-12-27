import { parseEntryAddress } from "./entryAddress";
import { readDiscussion, type Scope } from "./storage/discussion";
import { LensStoreError, type LensStoreTransport } from "./storage/transport";

type Lookup = { ref: string } | { threadId: string } | { entryId: string } | { snapshotId: string };
type Host = {
  generation(): number | null;
  resolve(hint: Pick<Scope, "kind" | "key"> & { threadId: string; projectId: string | null }):
    Promise<Scope & { assertCurrent(): Promise<void> }>;
};

function missing(): never {
  throw new LensStoreError("not_found", "Discussion not found");
}

function id(value: unknown, most = 128) {
  if (typeof value !== "string" || !value.trim() || value.length > most || /[\p{Cc}\p{Cs}]/u.test(value)) missing();
  return value;
}

// The index is only a routing hint. Do not expose its rows, accept a project
// from the caller, or rely on a prior visit having populated a pane's cache.
export function discussionLookup(store: LensStoreTransport, host: Host) {
  const visit = host.generation();
  function check() {
    if (visit === null || host.generation() !== visit) throw new LensStoreError("conflict", "Lens source changed");
  }
  return async function lookup(input: Lookup) {
    check();
    if (!input || typeof input !== "object" || Object.keys(input).length !== 1) missing();
    const query = structuredClone(input);
    let epoch: string | undefined;
    async function one(table: string, columns: string[], col: string, value: string | number) {
      check();
      const page = await store.read({ subject: "discussion-lookup", table, columns, limit: 1,
        filter: [{ col, op: "eq", value }] });
      check();
      epoch ??= page.bootEpoch;
      if (epoch !== page.bootEpoch) throw new LensStoreError("wrong_boot", "Lens store restarted");
      if (page.truncated || page.rows.length !== 1 || page.rows[0][col] !== value) missing();
      return page.rows[0];
    }
    const ref = "ref" in query ? parseEntryAddress(query.ref) : null;
    const entryId = "snapshotId" in query
      ? id((await one("comment_entry_recipients", ["id", "entry_id"], "id", id(query.snapshotId))).entry_id)
      : "entryId" in query ? id(query.entryId) : undefined;
    const columns = ["id", "thread_id", "number", "address"];
    const entry = ref?.parent ? await one("comment_entries", columns, "address", ref.address)
      : entryId ? await one("comment_entries", columns, "id", entryId) : undefined;
    const key = entry ? id(entry.thread_id) : "threadId" in query ? id(query.threadId) : undefined;
    if (!key && !ref) missing();
    const hint = await one("comment_threads", ["id", "ref_number", "subject_kind", "subject_key", "project_id"],
      key ? "id" : "ref_number", key ?? Number(ref!.threadRef.slice(3)));
    const threadId = id(hint.id);
    const kind = hint.subject_kind;
    if (kind !== "task" && kind !== "decision" && kind !== "file" && kind !== "file_range" && kind !== "file_mark" && kind !== "element") missing();
    const owner = await host.resolve({ kind, key: id(hint.subject_key, kind === "element" ? 1000 : 128), threadId,
      projectId: hint.project_id === null ? null : id(hint.project_id) });
    check();
    if (owner.kind !== kind || owner.key !== hint.subject_key) missing();
    await owner.assertCurrent();
    check();
    const source: LensStoreTransport = { ...store, async read(request) {
      check();
      const result = await store.read(request);
      check();
      if (result.bootEpoch !== epoch) throw new LensStoreError("wrong_boot", "Lens store restarted");
      return result;
    } };
    const { thread } = await readDiscussion(source, owner, threadId, 1);
    if (ref && (ref.threadRef !== thread.ref || (ref.subjectRef && ref.subjectRef !== thread.subject_ref))) missing();
    let focus = null;
    if (entry) {
      if (typeof entry.address !== "string") missing();
      const address = parseEntryAddress(entry.address);
      if (!address.parent || address.subjectRef || address.threadRef !== thread.ref ||
          typeof entry.number !== "number" || !Number.isSafeInteger(entry.number) ||
          entry.number < 1 || entry.number > thread.entry_count) missing();
      focus = { id: id(entry.id), number: entry.number, address: address.address };
    }
    await owner.assertCurrent();
    check();
    return { thread, entry: focus };
  };
}
