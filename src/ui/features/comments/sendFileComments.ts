// Sending a file's waiting comments (the file reader's "Send N" bar).
//
// File comments are saved first (drafts). The bar's Send hands every waiting comment to the
// one send path (`sendComments`). Using the delivery the host holds now, the parent of a reply
// and any mentions are resolved just as in the composer. An agent gets all that is for it as one
// message. Nothing is queued, retried or retargeted in Lens; each recipient's result is Nexus's own answer.
import type { CommentDelivery } from "@/ports/comments/CommentDeliveryPort";
import type { CommentEntryView, CommentThreadView, CommentsPort } from "@/ports/comments/CommentsPort";
import { parseEntryAddress } from "@/threads/entryAddress";
import type { OwnerPolicy } from "@/threads/recipients";
import { isOnItsWay } from "@/threads/unsent";
import type { FileCommentMark } from "./useFileComments";
import { resolveCommentRecipients, sendComments } from "./sendComment";

export type UnsentFileComment = {
  thread: CommentThreadView;
  entry: CommentEntryView;
  answered?: CommentEntryView | null;
};

/** What one waiting comment's Send did: per recipient, Nexus's answer or why it was not sent. */
export type FileCommentSendResult = {
  threadId: string;
  threadAlias: string;
  entryId: string;
  /** Labels of the recipients Nexus accepted, owner first. */
  sent: string[];
  pending?: string[];
  /** Recipients Nexus did not accept, with Nexus's error text. */
  failed: { label: string; error: string }[];
  /** Who it did not go to and why ("@ghost isn't a live agent.", the owner not reachable). */
  unreachable: string[];
};

/** Waiting: an open comment of the person that nobody has, tried before or not. One that may have arrived is not among them. */
export function isWaitingFileComment({ thread, entry }: UnsentFileComment): boolean {
  return thread.state === "open" && entry.provenance === "local" && !isOnItsWay(entry.delivery.map(({ state }) => state));
}

/** A comment that is meant for somebody and has not arrived: whom it can be sent to now, or why it cannot. */
export type NotSentComment = { to: readonly string[]; why: string | null; send: (() => void) | null };

export function parentAddress(entry: CommentEntryView) {
  if (!entry.address) return null;
  const { parts, parent } = parseEntryAddress(entry.address);
  return parts.length > 1 ? parent : null;
}

/** The waiting list excludes delivered parents. Read only threads with replies, once per page. */
export async function withReplyParents(port: CommentsPort, items: readonly UnsentFileComment[]) {
  const pending = new Map<string, Map<string, UnsentFileComment[]>>();
  const waiting = items.map(item => {
    const parent = parentAddress(item.entry);
    if (!parent || item.answered !== undefined) return item;
    const reply: UnsentFileComment = { ...item, answered: null };
    const parents = pending.get(item.thread.id) ?? new Map<string, UnsentFileComment[]>();
    parents.set(parent, [...(parents.get(parent) ?? []), reply]);
    pending.set(item.thread.id, parents);
    return reply;
  });
  for (const [threadId, parents] of pending) {
    let olderThan: number | undefined;
    while (parents.size) {
      const page = await port.listEntries(threadId, { olderThan, limit: 50 });
      if (page.threadId !== threadId) break;
      for (const entry of page.entries) {
        if (!entry.address || entry.threadId !== threadId) continue;
        const replies = parents.get(entry.address);
        if (!replies) continue;
        for (const reply of replies) reply.answered = entry;
        parents.delete(entry.address);
      }
      if (page.olderEntries === null || page.olderEntries >= (olderThan ?? Infinity)) break;
      olderThan = page.olderEntries;
    }
  }
  return waiting;
}

function fileAddressing(
  { entry, answered }: UnsentFileComment, delivery: CommentDelivery | null, ownerLabels: readonly (string | null | undefined)[],
  ownerPolicy?: OwnerPolicy,
) {
  if (parentAddress(entry)) return resolveCommentRecipients(delivery, entry.body, answered ?? null);
  // Keep an explicit “@owner @peer” intact. A legacy lead without an owner link
  // must never turn into a mention of a different agent with that name.
  const typed = delivery?.ownerLinkId ? entry.body : typedFileComment(entry.body, ownerLabels);
  return resolveCommentRecipients(delivery, typed, undefined, ownerPolicy);
}

export function notSentComment(
  item: UnsentFileComment, delivery: CommentDelivery | null, ownerLabels: readonly (string | null | undefined)[],
  ownerPolicy?: OwnerPolicy,
): Omit<NotSentComment, "send"> | null {
  const { recipients, unreachable } = fileAddressing(item, delivery, ownerLabels, ownerPolicy);
  if (recipients.length) return { to: recipients.map(({ target }) => target.label.replace(/^@/, "")), why: null };
  if (unreachable.length) return { to: [], why: unreachable.map(({ reason }) => reason).join(" ") };
  return item.entry.delivery.length ? { to: [], why: "Its agent cannot be reached now." } : null;
}

/** Waiting comments from the margin marks, when the store cannot list them (`listFileUnsent`). */
export function unsentFileComments(marks: readonly FileCommentMark[], which = isWaitingFileComment): UnsentFileComment[] {
  return marks
    .flatMap((mark) => (mark.latest ? [{ thread: mark.thread, entry: mark.latest }] : []))
    .filter(which)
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
 * Send the waiting comments through `sendComments`, to whom `delivery` named at the click.
 * It refuses an agent that cannot be reached any more; nobody else gets the comment.
 */
export async function sendFileComments({
  port,
  delivery,
  items,
  ownerLabels = [],
  ownerPolicy,
}: {
  port: CommentsPort;
  /** As shown at the click. */
  delivery: CommentDelivery | null;
  items: readonly UnsentFileComment[];
  /** The owner's names its lead mention may carry (stored and live), stripped before parsing. */
  ownerLabels?: readonly (string | null | undefined)[];
  /** Whether the owner gets it also when it starts with somebody else's name. */
  ownerPolicy?: OwnerPolicy;
}): Promise<FileCommentSendResult[]> {
  const waiting = delivery ? await withReplyParents(port, items) : items;
  const base = ({ thread, entry }: UnsentFileComment) => ({ threadId: thread.id, threadAlias: thread.alias, entryId: entry.id });
  if (!delivery) return waiting.map((item) => ({ ...base(item), sent: [], failed: [], unreachable: ["Not sent: no agent delivery is available."] }));
  const addressed = waiting.map((item) => ({ entryId: item.entry.id, addressing: fileAddressing(item, delivery, ownerLabels, ownerPolicy) }));
  const outcomes = await sendComments({ port, delivery, items: addressed });
  return waiting.map((item, index) => {
    const { addressing } = addressed[index]!;
    const reached = outcomes[index]!.slice(0, addressing.recipients.length);
    return {
      ...base(item),
      sent: reached.filter((outcome) => outcome.ok).map((outcome) => outcome.label),
      pending: reached.filter(outcome => outcome.pending).map(outcome => outcome.label),
      failed: reached.flatMap((outcome) => (outcome.ok || outcome.pending ? [] : [{ label: outcome.label, error: outcome.error ?? "" }])),
      unreachable: addressing.unreachable.map(({ reason }) => reason),
    };
  });
}
