import { absolutePath, locationKey } from "./location";
import { LensStoreError, type LensFilter, type LensReadResult, type LensStoreTransport, type LensWriteOp } from "../threads/storage/transport";

export type FileLocation = { projectId: string | null; path: string };
export type FileReference = FileLocation & { fileId: string };
type Store = Pick<LensStoreTransport, "read" | "batch">;
const table = "file_identities";
const one = { min: 1, max: 1 };

export function fileId(value: unknown): string {
  if (typeof value !== "string" || !/^file_[0-9a-f]{32}$/.test(value)) throw new Error("Invalid file ID");
  return value;
}

function project(value: string | null): LensFilter {
  if (value === null) return { col: "project_id", op: "is_null" };
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,96}$/.test(value)) throw new Error("Invalid project ID");
  return { col: "project_id", op: "eq", value };
}

function changed(): never {
  throw new LensStoreError("conflict", "File location changed");
}

async function current(store: Store, query: FileLocation | Omit<FileReference, "path">, given?: LensReadResult) {
  const { projectId } = query;
  const id = "fileId" in query ? fileId(query.fileId) : null;
  const location = "path" in query ? locationKey(query.path) : null;
  const filter: LensFilter[] = [project(projectId), { col: id ? "file_id" : "location", op: "eq", value: id ?? location }];
  const result = given ?? await store.read({ subject: id ? "file:" + id : "files", table, filter, limit: 1 });
  const [row] = result.rows;
  if (result.truncated || result.rows.length > 1) changed();
  if (!row) return null;
  const key = fileId(row.file_id);
  if (row.project_id !== projectId || (id && id !== key) || (location && location !== row.location)
    || typeof row.revision !== "number" || !Number.isSafeInteger(row.revision) || row.revision < 1) changed();
  if (row.path === null && row.location === null) return null;
  const path = absolutePath(row.path);
  if (row.location !== locationKey(path)) changed();
  return { ref: { fileId: key, projectId, path }, revision: row.revision, subjectRevision: result.revision };
}

function guard(ref: FileReference, revision: number): LensFilter[] {
  return [project(ref.projectId), { col: "file_id", op: "eq", value: ref.fileId },
    { col: "location", op: "eq", value: locationKey(ref.path) }, { col: "revision", op: "eq", value: revision }];
}

type Attached = NonNullable<Awaited<ReturnType<typeof current>>>;

async function atLocation(store: Store, { path, projectId }: FileLocation) {
  if (projectId === null) return current(store, { path, projectId });
  project(projectId);
  // The file in its project, or the one that has none yet: asked for together.
  const found = await store.read({ subject: "files", table, limit: 2000, filter: [{ col: "location", op: "eq", value: locationKey(path) }] });
  if (found.truncated) changed();
  const of = (id: string | null) => ({ ...found, rows: found.rows.filter(row => row.project_id === id) });
  return await current(store, { path, projectId }, of(projectId)) ?? current(store, { path, projectId: null }, of(null));
}

function adopt(saved: Attached, projectId: string, minimumThreads = 0): LensWriteOp[] {
  if (saved.ref.projectId !== null) changed();
  project(projectId);
  return [
    { table, op: "update", filter: guard(saved.ref, saved.revision), expectChanges: one,
      set: { project_id: projectId, revision: saved.revision + 1 } },
    // An explicit review can already own a version before anyone pins a note.
    { table: "comment_threads", op: "update", expectChanges: { min: minimumThreads },
      filter: [{ col: "subject_kind", op: "in", value: ["file", "file_range", "file_mark"] },
        { col: "subject_key", op: "eq", value: saved.ref.fileId }, project(null)], set: { project_id: projectId } },
  ];
}

/** Append to the same batch as the first authorized recipient. */
export async function adoptFile(store: Store, id: string, path: string, projectId: string) {
  const saved = await current(store, { fileId: id, projectId: null });
  if (!saved || locationKey(saved.ref.path) !== locationKey(path)) changed();
  return adopt(saved, projectId, 1);
}

/** Until its first comment a file has no subject of its own. Any file that gets one may be this. */
export function watchFirst(store: Pick<LensStoreTransport, "read" | "batch" | "changes">, input: FileLocation, invalidate: () => void) {
  const target = { path: absolutePath(input.path), projectId: input.projectId };
  project(target.projectId);
  const stopped = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  async function follow() {
    let at: { afterSeq: number; expectedBootEpoch: string } | undefined;
    try {
      for (;;) {
        const page = await store.changes(at ? { ...at, waitMs: 5000 } : { afterSeq: 0, waitMs: 0, limit: 1 }, stopped.signal);
        const look = !at || page.gap || page.events.some(({ subject }) => subject.startsWith("file:"));
        at = { afterSeq: !at || page.gap ? page.latestSeq : page.nextSeq, expectedBootEpoch: page.bootEpoch };
        if (stopped.signal.aborted) return;
        if (!look || !await atLocation(store, target)) continue;
        if (!stopped.signal.aborted) invalidate();
        return;
      }
    } catch (error) {
      if (stopped.signal.aborted
        || (error instanceof LensStoreError && ["unauthorized", "forbidden", "unsupported", "invalid_params"].includes(error.kind))) return;
      // Only until Nexus answers again.
      timer = setTimeout(follow, 15000);
    }
  }
  void follow();
  return () => { stopped.abort(); clearTimeout(timer); };
}

/** Host only. Confirmation follows a successful filesystem move. */
export function fileIdentities(store: Store) {
  return {
    async lookup(input: FileLocation) {
      // An unscoped result is an offer. A read alone never changes ownership.
      return (await atLocation(store, input))?.ref ?? null;
    },
    async locate(input: Omit<FileReference, "path">) {
      return (await current(store, input))?.ref ?? null;
    },
    async confirmMove(input: { fileId: string; from: FileLocation; to: FileLocation }) {
      const { fileId: id, from, to } = structuredClone(input);
      project(to.projectId);
      const location = locationKey(to.path);
      const saved = await current(store, { projectId: from.projectId, fileId: id });
      if (!saved || locationKey(saved.ref.path) !== locationKey(from.path)) changed();
      const adopting = from.projectId === null && to.projectId !== null;
      const keep = adopting || from.projectId === to.projectId;
      if (!adopting && keep && saved.ref.path === to.path) return saved.ref;
      const displaced = await atLocation(store, to);
      const operations: LensWriteOp[] = [];
      if (displaced && displaced.ref.fileId !== id) {
        operations.push({ table, op: "update", filter: guard(displaced.ref, displaced.revision), expectChanges: one,
          set: { path: null, location: null, revision: displaced.revision + 1 } });
      }
      let { ref, revision } = saved;
      if (adopting && to.projectId) {
        operations.push(...adopt(saved, to.projectId));
        ref = { ...ref, projectId: to.projectId };
        revision++;
      }
      if (!keep || ref.path !== to.path) {
        const set = { path: keep ? to.path : null, location: keep ? location : null, revision: revision + 1 };
        operations.push({ table, op: "update", set, filter: guard(ref, revision), expectChanges: one });
      }
      await store.batch({ subject: "file:" + id, expectedRevision: saved.subjectRevision, mutationId: crypto.randomUUID(),
        operation: "files.confirm_move", visibility: "shared", operations });
      return keep ? { fileId: id, path: to.path, projectId: to.projectId } : null;
    },
  };
}

/** This write belongs to the thread-open transaction. A read alone cannot reserve an ID. */
export async function discussionFile(store: Store, input: FileLocation, expected?: string | null) {
  const { path, projectId } = input;
  const location = locationKey(path);
  const saved = await atLocation(store, { path, projectId });
  if (expected === null ? !!saved : expected !== undefined && fileId(expected) !== saved?.ref.fileId) changed();
  if (saved && projectId && saved.ref.projectId === null) {
    return { ref: { ...saved.ref, projectId }, operations: adopt(saved, projectId) };
  }
  const ref = saved?.ref ?? { path, projectId, fileId: "file_" + crypto.randomUUID().replace(/-/g, "") };
  const operation: LensWriteOp = saved
    ? { table, op: "update", set: { revision: saved.revision }, filter: guard(ref, saved.revision), expectChanges: one }
    : { table, op: "insert", row: { file_id: ref.fileId, project_id: projectId, path, location, revision: 1 }, expectChanges: one };
  return { ref, operations: [operation] };
}
