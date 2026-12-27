import type { LensStoreTransport, LensWriteOp } from "../threads/storage/transport";
import type { ReviewHost } from "./host";
import { check, eq, insert, reader } from "./rows";

export type Dispatching = Readonly<{
  /** Reads held to the revision that the write expects. */
  store: Pick<LensStoreTransport, "read">;
  subject: string;
  /** Where the file is now, under its own path. */
  path: string;
  thread: Readonly<{ id: string; subject_kind: string; subject_key: string }>;
  entry: Readonly<{ id: string; number: number }>;
}>;

/**
 * Names the version of the file that a comment of an ordinary discussion goes out with. Threads puts these
 * operations in front of its own, into the very write that addresses the comment. Only the first one names
 * it, for everybody who gets the comment then or later. When the newest known version is not the file as it
 * is now, none is named: the comment goes out, and suggestions wait for another send.
 */
export async function sentVersion(disk: Pick<ReviewHost["disk"], "stamp">, { store, subject, path, thread, entry }: Dispatching): Promise<LensWriteOp[]> {
  // A pin names its version by itself, when it is made ready to be sent.
  if (thread.subject_kind !== "file") return [];
  const db = reader(store, subject);
  if (await db.first("review_sends", [eq("thread_id", thread.id), eq("entry_number", entry.number)])) return [];
  if (await db.first("comment_entry_recipients", [eq("entry_id", entry.id)], undefined, ["id"])) return [];
  const mine = eq("file_id", thread.subject_key);
  const known = await db.first("review_files", [mine]);
  if (!known || await disk.stamp(path).catch(() => null) !== known.disk_stamp) return [];
  const version = await db.first("review_versions", [mine], [{ col: "version_number", dir: "desc" }], ["version_number", "content_sha256"]);
  check(version);
  return [insert("review_sends", { thread_id: thread.id, entry_number: entry.number, file_id: thread.subject_key,
    version_number: version.version_number, content_sha256: version.content_sha256 })];
}
