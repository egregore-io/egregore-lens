// Made-up rows of the former store, as its export gives them, and what the copy writes from them.
import { createHash } from "node:crypto";
import type { FormerTables, CopiedReviews } from "../copyReviews";
import type { LensRow, LensStoreTransport, LensWriteOp } from "@/threads/storage/transport";
import { locationKey } from "@/files/location";
import { readDiscussion, type Scope } from "@/threads/storage/discussion";

export const sha = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
export const idOf = (path: string) => "file_" + sha(path).slice(0, 32);
type Edit = [key: string, before: string, after: string];

export function formerReviews() {
  const tables: Record<string, LensRow[]> = { comment_threads: [], comment_entries: [], review_documents: [], review_versions: [],
    review_marks: [], review_repeat: [], review_send_versions: [], review_suggestions: [] };
  const contents = new Map<string, Uint8Array>();
  let reference = 0;
  return {
    tables: tables as FormerTables & typeof tables, contents,
    read: async (path: string, sha256: string) => contents.get(sha256 + path.slice(path.lastIndexOf(".")).toLowerCase()) ?? null,
    file(path: string, more: LensRow = {}) {
      tables.review_documents.push({ path, disk_hash: "", disk_stamp: "1:2:3:4:5", sidecar_hash: null, highest_mark_number: 0, ...more });
      return {
        version(number: number, text: string, edits: Edit[] = [], more: LensRow = {}) {
          const bytes = new TextEncoder().encode(text), blob = sha(bytes);
          contents.set(blob + path.slice(path.lastIndexOf(".")).toLowerCase(), bytes);
          const list = edits.map(([key, before, after]) => ({ after, anchor: { height: 0.1, key, page: 1, quote: null, width: 0.5, x: 0.1, y: 0.2 }, before, key, page: 1 }));
          const serial = JSON.stringify(list);
          const row = { path, number, hash: edits.length ? sha(blob + "\0" + serial) : blob, blob, author: "User", created_at: 1000 + number + 0.125, edits: serial,
            kind: number === 1 ? "initial" : "manual", summary: "", merged_count: 1, updated_at: 1000 + number + 0.25, ...more };
          tables.review_versions.push(row);
          tables.review_documents.find((item) => item.path === path)!.disk_hash = blob;
          return row;
        },
        pin(number: number, version: number, { mark = {}, subject = {}, entries = 1 }: { mark?: LensRow | null; subject?: LensRow; entries?: number } = {}) {
          const id = `pin${++reference}`;
          const contentHash = tables.review_versions.find((row) => row.path === path && row.number === version)?.hash ?? "0".repeat(64);
          tables.comment_threads.push({ id, ref_number: reference, subject_kind: "file_mark", subject_version: 1, subject_key: path, project_id: null, title: null,
            state: "open", created_at: 2000, closed_at: null, subject_json: JSON.stringify({ kind: "file_mark", v: 1, path, version, contentHash, number, page: 1,
              rect: [0.1, 0.2, 0.3, 0.4], key: null, quote: "the old words", ...subject }) });
          for (let entry = 1; entry <= entries; entry++) {
            tables.comment_entries.push({ id: `${id}e${entry}`, thread_id: id, number: entry, kind: "note", author_type: "user", author_id: "user", author_label: "User",
              source: "local_user", body: `Comment ${entry} of ${id}`, created_at: 2000 + entry });
          }
          if (mark) tables.review_marks.push({ thread_id: id, path, number, kept_version: null, addressed_version: null, addressed_entry: null, hidden: 0, ...mark });
          return id;
        },
        suggestion(id: string, base_hash: unknown, more: LensRow = {}) {
          tables.review_suggestions.push({ id, path, thread_id: null, author: "Agent", summary: "Shorter", base_hash, kind: "text_replace", page: 1,
            rect_json: '{"height":0.1,"width":0.5,"x":0.1,"y":0.2}', before_text: "long", after_text: "short", anchor_key: "", payload_json: "{}", status: "pending",
            created_at: 3000.5, updated_at: 3000.5, ...more });
        },
      };
    },
  };
}

/** The write of the copy, in its order. `upTo` stops it in the middle, as when Lens ends. */
export async function writeCopy(store: LensStoreTransport, tables: FormerTables, fileIds: ReadonlyMap<string, string>,
  { rows, places }: CopiedReviews, { upTo = Infinity, has = () => false }: { upTo?: number; has?: (table: string, row: LensRow) => boolean } = {}) {
  const identities = new Map([...fileIds].map(([path, file_id]) => [file_id, { file_id, project_id: null, path, location: locationKey(path), revision: 1 }]));
  const threads = tables.comment_threads.map((row) => {
    const place = places.get(String(row.id));
    const file_id = fileIds.get(String(row.subject_key))!;
    return place?.kind === "pin" ? { ...row, subject_key: file_id, subject_json: JSON.stringify(place.subject) }
      : { ...row, subject_key: file_id, subject_kind: "file", subject_json: JSON.stringify({ kind: "file", v: 1, fileId: file_id, startLine: 1, endLine: 1,
        block: "block", anchor: place?.quote || "Place not found" }) };
  });
  const refs = new Map(tables.comment_threads.map((row) => [row.id, row.ref_number]));
  const entries = tables.comment_entries.map((row) => ({ ...row, address: `TH-${refs.get(row.thread_id)}:${String(row.number).padStart(3, "0")}` }));
  const all: [string, readonly LensRow[]][] = [["file_identities", [...identities.values()]], ["review_files", rows.review_files], ["review_versions", rows.review_versions],
    ["review_text_edits", rows.review_text_edits], ["comment_threads", threads], ["review_marks", rows.review_marks], ["comment_entries", entries],
    ["review_sends", rows.review_sends], ["review_suggestions", rows.review_suggestions]];
  const operations = all.flatMap(([table, list]) => list.map((row): LensWriteOp => ({ table, op: "insert", row }))).filter(({ table, row }: any) => !has(table, row));
  let revision = (await store.read({ subject: "copy", table: "file_identities", limit: 1 })).revision;
  for (let from = 0; from < Math.min(upTo, operations.length); from += 50) {
    await store.batch({ subject: "copy", mutationId: crypto.randomUUID(), expectedRevision: revision++, operation: "comments.copy", visibility: "shared",
      operations: operations.slice(from, Math.min(from + 50, upTo)) });
  }
  return operations.length;
}

/** Opens every copied discussion as the screens and agents do, which checks its place, its file and its comments. */
export async function openAll(store: LensStoreTransport, tables: (name: string) => LensRow[]) {
  const files = new Map(tables("file_identities").map((row) => [row.file_id, row]));
  const opened = new Map<string, { kind: unknown; subject: Record<string, unknown>; bodies: string[] }>();
  for (const row of tables("comment_threads")) {
    const file = files.get(row.subject_key);
    const scope: Scope = { subject: "lens", kind: row.subject_kind as Scope["kind"], key: String(row.subject_key), projectId: row.project_id as string | null,
      subjectRef: null, ...(file && { path: String(file.path) }) };
    const { thread, entries } = await readDiscussion(store, scope, String(row.id), 200, undefined, "history");
    opened.set(thread.id, { kind: thread.subject_kind, subject: thread.subject as unknown as Record<string, unknown>, bodies: entries.map(({ body }) => body) });
  }
  return opened;
}
