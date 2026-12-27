// What an agent may bring back for a note: only the agent the newest request
// went to, only for that request, and only for the version it was sent with.
import type { FileReference } from "../files/identity";
import type { CommentEntry, CommentThread } from "../runtime/types/comments";
import { replyTarget } from "../threads/storage/replyTarget";
import type { LensStoreTransport } from "../threads/storage/transport";
import { discussion, isRequest, readMark } from "./marks";
import { check, eq, readMarks, type Reader, type StoredVersion } from "./rows";

/** Proven by the host from the connection or the message. A name that somebody typed is never one. */
export type VerifiedAgent = Omit<Parameters<typeof replyTarget>[3], "outbound">;
export type AgentLinks = Parameters<typeof replyTarget>[4];
const UNNAMED = "No version of the file was known when this was sent, so suggestions cannot be taken for it. Ask for it to be sent again.";
type Asked = Readonly<{ thread: CommentThread; entry: number; label: string; entries: readonly CommentEntry[] }>;
/** On the page, or in an ordinary discussion of the file. There a sentence can say why nothing but words is taken. */
export type Pending = Asked & (Readonly<{ pinned: true; base: StoredVersion }> | Readonly<{ pinned: false; base: StoredVersion | string }>);

const accepted = (entry: CommentEntry) => entry.recipients.flatMap(({ delivery }) =>
  (delivery?.state === "accepted_by_bus" && delivery.message_id ? [delivery.message_id] : []));

/** The newest request on a discussion that this agent may answer now, or why it may not. */
async function openRequest(db: Reader, subject: string, thread: CommentThread, requests: readonly CommentEntry[],
  agent: VerifiedAgent, links: AgentLinks, forEntry: number | "newest" | null) {
  if (thread.state !== "open") throw new Error("This note is closed. Its discussion is only for reading.");
  const latest = requests.at(-1);
  const sent = requests.filter((entry) => accepted(entry).length > 0);
  if (!latest || !sent.length) throw new Error("This review note has no pending send to answer");
  if (accepted(latest).length !== latest.recipients.length || !latest.recipients.length) {
    throw new Error("This review note has a newer instruction that was not sent to everybody yet");
  }
  // Threads knows its recipients: a project link of now, or the very agent it was sent to directly.
  const mine: { entry: CommentEntry; label: string }[] = [];
  for (const entry of sent) {
    const target = await replyTarget(db.store as LensStoreTransport, subject, thread, { ...agent, outbound: new Set(accepted(entry)) }, links);
    if (target?.entryId === entry.id) mine.push({ entry, label: target.label });
  }
  if (typeof forEntry === "number" && forEntry !== latest.number) {
    throw new Error(sent.some((entry) => entry.number === forEntry)
      ? "A newer review instruction is pending; fetch the history and answer the latest send"
      : "This review note has no matching pending send for that entry");
  }
  const hit = mine.find(({ entry }) => entry === latest);
  if (!hit) {
    throw new Error(mine.length ? "A newer review instruction is pending; fetch the history and answer the latest send"
      : "This review send was addressed to a different recipient");
  }
  if (forEntry === null && mine.length > 1) {
    throw new Error(`Several sends of this note are open; answer with entry ${latest.number} after reading the history`);
  }
  return { latest, label: hit.label };
}

export async function pendingSend(db: Reader, subject: string, file: FileReference, threadId: string, versions: readonly StoredVersion[],
  agent: VerifiedAgent, links: AgentLinks, forEntry: number | "newest" | null): Promise<Pending> {
  const row = await db.first("comment_threads", [eq("id", threadId), eq("subject_key", file.fileId)]);
  if (row?.subject_kind === "file") return pendingInDiscussion();
  const mark = (await readMarks(db, file.fileId)).find((item) => item.threadId === threadId);
  if (!mark) throw new Error("Unknown review mark on this file");
  const { thread, entries } = await readMark(db, subject, file, mark);
  const answered = Math.max(mark.repeatThrough, mark.addressedEntry ?? 0);
  const { latest, label } = await openRequest(db, subject, thread,
    entries.filter((entry) => isRequest(entry) && entry.number > answered), agent, links, forEntry);
  const bound = await db.first("review_sends", [eq("thread_id", thread.id), eq("entry_number", latest.number)]);
  const base = versions[Number(bound?.version_number ?? mark.kept ?? mark.version) - 1];
  check(base);
  if (bound && bound.content_sha256 !== base.source_hash) throw new Error(`Version ${base.number} is no longer the one that was sent`);
  return { thread, entry: latest.number, label, base, pinned: true, entries };

  /** An ordinary discussion of the file. The version was named in the write that sent the comment. */
  async function pendingInDiscussion(): Promise<Pending> {
    const { thread, entries } = await discussion(db, subject, file, threadId, "file");
    const { latest, label } = await openRequest(db, subject, thread, entries.filter(isRequest), agent, links, forEntry);
    const bound = await db.first("review_sends", [eq("thread_id", thread.id), eq("entry_number", latest.number)]);
    const base = bound && versions[Number(bound.version_number) - 1];
    if (base && bound.content_sha256 !== base.source_hash) throw new Error(`Version ${base.number} is no longer the one that was sent`);
    return { thread, entry: latest.number, label, pinned: false, entries, base: !base ? UNNAMED
      : base.mimeType === "application/pdf" ? base : "Only a PDF takes suggestions in its discussions" };
  }
}
