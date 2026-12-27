import type { CommentAttachment, CommentThread } from "../../runtime/types/comments";
import { historyCommand, sectionIn, type CommentMessage, type DescribePlace, type PlaceNow, type ReplyInstructionConfig } from "../commentMessage";
import { readReplyInstruction } from "../replyInstructionSettings";
import { parseEntryAddress } from "../entryAddress";
import { relocate, splitLines } from "../fileAnchors";
import { absolutePath, fileId } from "../subjects";
import { LensStoreError, type LensStoreTransport } from "./transport";

type Current = { subject: string; revision: number; thread: CommentThread };
/** The file as it is now, or null when it cannot be read. */
export type ReadText = () => Promise<string | null>;
const MOST_TEXT = 2 * 1024 * 1024;

/** How the owner of a discussion gives the text of its file, whether it is just being captured or was there before. */
export function textOf(owner: { file?: { bytes: Uint8Array | null }; observation?: { read(maxBytes: number): Promise<Uint8Array | null> } }): ReadText {
  return async () => {
    const bytes = owner.file ? owner.file.bytes : await owner.observation?.read(MOST_TEXT).catch(() => null) ?? null;
    return bytes && new TextDecoder().decode(bytes);
  };
}

/** Where a discussion on a file is now, what it is about, and under which headings. The marked text finds the lines again. */
export async function placeNow(store: Pick<LensStoreTransport, "read">, { subject, revision, thread }: Current, readText?: ReadText,
  worktreeAt?: (path: string, branch: string) => Promise<string | null>): Promise<PlaceNow> {
  const type = thread.subject_kind;
  const descriptor = thread.subject as Record<string, unknown>;
  const path = absolutePath(descriptor.path);
  if (fileId(descriptor.fileId) !== thread.subject_key || descriptor.kind !== type) throw new Error("File subject changed");
  const marked = [descriptor.quote, descriptor.anchor].find((text): text is string => typeof text === "string" && !!text.trim());
  if (type === "file_mark") {
    return { path, page: Number(descriptor.page), version: Number(descriptor.version), mark: Number(descriptor.number), ...(marked ? { marked } : {}) };
  }
  if (descriptor.block === "file") return { path };
  const result = await store.read({ subject, table: "file_comment_anchors", limit: 1, filter: [
    { col: "thread_id", op: "eq", value: thread.id }, { col: "file_id", op: "eq", value: thread.subject_key },
  ] });
  const [saved] = result.rows;
  if (result.revision !== revision || result.truncated || result.rows.length > 1
    || (saved && (saved.thread_id !== thread.id || saved.file_id !== thread.subject_key))) {
    throw new LensStoreError("conflict", "Discussion location changed");
  }
  const known = saved ?? thread.file_anchor;
  const placed = [known?.start_line ?? descriptor.startLine, known?.end_line ?? descriptor.endLine];
  let lost = known?.state === "drifted";
  let [start, end] = placed as number[];
  if (!placed.every(line => typeof line === "number" && Number.isSafeInteger(line)) || start < 1 || end < start) throw new Error("Invalid file location");
  const rawRev = descriptor.revision && typeof descriptor.revision === "object"
    ? (descriptor.revision as { commit?: unknown; branch?: unknown })
    : null;
  const fileRev = rawRev && typeof rawRev.commit === "string"
    ? { commit: rawRev.commit, ...(typeof rawRev.branch === "string" && rawRev.branch ? { branch: rawRev.branch } : {}) }
    : undefined;
  if (fileRev) {
    const worktreePath = fileRev.branch && worktreeAt ? await worktreeAt(path, fileRev.branch).catch(() => null) : null;
    return { path, lines: { start, end }, revision: fileRev, ...(worktreePath ? { worktreePath } : {}), ...(marked ? { marked } : {}) };
  }
  const text = await readText?.().catch(() => null) ?? null;
  if (text !== null && typeof descriptor.anchor === "string" && descriptor.anchor.trim()) {
    const now = relocate({ anchor: descriptor.anchor, start_line: start, end_line: end, old_lines: null, new_lines: splitLines(text),
      quote: typeof descriptor.quote === "string" ? descriptor.quote : undefined, block: String(descriptor.block ?? ""), current_state: lost ? "drifted" : "placed" });
    lost = now.state === "drifted";
    if (!lost) ({ start_line: start, end_line: end } = now);
  }
  const section = text === null ? [] : sectionIn(path, text, start);
  return { path, lines: { start, end }, ...(section.length ? { section } : {}), ...(marked ? { marked } : {}),
    ...(lost ? { note: "The marked text is no longer in the file. The lines are only near where it was." } : {}) };
}

export type EnvelopeSource = {
  /** What the person who wrote is called. */
  author: string;
  /** The kind of place that this discussion is on names itself. */
  describe: DescribePlace;
  text?: ReadText;
  /** Where the agent finds the rest, when it is not a command. */
  more?(thread: string): string;
  /** Optional override for the reply command and instruction line. */
  replyInstruction?: Partial<ReplyInstructionConfig> | null;
  /** Optional worktree resolver at send time for revision-anchored file comments. */
  worktreeAt?: (path: string, branch: string) => Promise<string | null>;
};

/** What the message says of one comment. */
export async function entryMessage(store: Pick<LensStoreTransport, "read">, current: Current,
  { address, body, attachments, number }: { address: string; body: string; number: number; attachments?: CommentAttachment[] },
  { author, describe, text, more, replyInstruction, worktreeAt }: EnvelopeSource): Promise<CommentMessage> {
  const { thread } = current;
  const parsed = parseEntryAddress(address);
  if (parsed.threadRef !== thread.ref || !parsed.parent || parsed.address !== address) {
    throw new LensStoreError("invalid_response", "Invalid discussion entry address");
  }
  const place = await describe(() => placeNow(store, current, text, worktreeAt), thread.subject);
  const history = (more ?? historyCommand)(thread.ref);
  return { author, on: place.on, thread: thread.ref, comment: body, attachments,
    more: !place.more || more ? history : place.more + (number > 1 ? ", " + history : ""), address, command: !more,
    replyInstruction: replyInstruction === undefined ? readReplyInstruction() : replyInstruction };
}
