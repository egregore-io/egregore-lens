// Sending a file's waiting comments (the file reader's "Send N" bar; T-981, Owner 12-10).
//
// File comments are saved first (drafts). The bar's Send hands EACH waiting comment to the
// one send path (`sendComment`): at that moment, from the delivery the host holds now, the
// file's owner (its stored exact id) and every agent that comment @mentions, one ordinary
// Nexus send each, the comment's own text. Nothing is batched, queued, retried or retargeted
// in Lens; each recipient's result is Nexus's own answer.
import type { CommentDelivery } from "@/ports/comments/CommentDeliveryPort";
import type { CommentEntryView, CommentThreadView, CommentsPort } from "@/ports/comments/CommentsPort";
import type { FileCommentMark } from "./useFileComments";
import { resolveCommentRecipients, sendComment } from "./sendComment";

export type UnsentFileComment = {
  thread: CommentThreadView;
  entry: CommentEntryView;
};

/** What one waiting comment's Send did: per recipient, Nexus's answer or why it was not sent. */
export type FileCommentSendResult = {
  threadId: string;
  threadAlias: string;
  entryId: string;
  /** Labels of the recipients Nexus accepted, owner first. */
  sent: string[];
  /** Recipients Nexus did not accept, with Nexus's error text. */
  failed: { label: string; error: string }[];
  /** Who it did not go to and why ("@ghost isn't a live agent.", the owner not reachable). */
  unreachable: string[];
};

/**
 * Waiting: an open local user comment that was never sent (no recipient recorded for it). A
 * comment already sent keeps its recorded result (data in its thread); it is not offered again.
 */
export function isWaitingFileComment(item: UnsentFileComment): boolean {
  return item.thread.state === "open" && item.entry.provenance === "local" && item.entry.delivery.length === 0;
}

/** Waiting comments from the margin marks, when the store cannot list them (`listFileUnsent`). */
export function unsentFileComments(marks: readonly FileCommentMark[]): UnsentFileComment[] {
  return marks
    .flatMap((mark) => (mark.latest ? [{ thread: mark.thread, entry: mark.latest }] : []))
    .filter(isWaitingFileComment)
    .sort(
      (left, right) =>
        left.entry.createdAt - right.entry.createdAt || left.thread.alias.localeCompare(right.thread.alias),
    );
}

/**
 * What the person typed: the saved text without the owner's lead mention (`withOwnerLead`),
 * so the owner is reached only by its stored id, never by the name written in front.
 */
export function typedFileComment(body: string, ownerLabels: readonly (string | null | undefined)[]): string {
  for (const label of ownerLabels) {
    const clean = label?.replace(/^@/, "").trim();
    if (!clean) continue;
    const lead = `@${clean} `;
    if (body.slice(0, lead.length).toLowerCase() === lead.toLowerCase()) return body.slice(lead.length);
  }
  return body;
}

/**
 * Send each waiting comment, one after another, through `sendComment`. `delivery` is read for
 * EACH comment at its send (the host's latest, never a copy taken earlier).
 */
export async function sendFileComments({
  port,
  delivery,
  items,
  ownerLabels = [],
}: {
  port: CommentsPort;
  delivery: () => CommentDelivery | null;
  items: readonly UnsentFileComment[];
  /** The owner's names its lead mention may carry (stored and live), stripped before parsing. */
  ownerLabels?: readonly (string | null | undefined)[];
}): Promise<FileCommentSendResult[]> {
  const results: FileCommentSendResult[] = [];
  for (const { thread, entry } of items) {
    const now = delivery();
    const base = { threadId: thread.id, threadAlias: thread.alias, entryId: entry.id };
    if (!now) {
      results.push({ ...base, sent: [], failed: [], unreachable: ["Not sent: no agent delivery is available."] });
      continue;
    }
    const addressing = resolveCommentRecipients(now, typedFileComment(entry.body, ownerLabels));
    const outcomes = await sendComment({ port, delivery: now, entryId: entry.id, addressing });
    const reached = outcomes.slice(0, addressing.recipients.length);
    results.push({
      ...base,
      sent: reached.filter((outcome) => outcome.ok).map((outcome) => outcome.label),
      failed: reached.flatMap((outcome) => (outcome.ok ? [] : [{ label: outcome.label, error: outcome.error ?? "" }])),
      unreachable: addressing.unreachable.map(({ reason }) => reason),
    });
  }
  return results;
}
