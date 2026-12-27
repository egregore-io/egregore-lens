import type { CommentDelivery } from "@/ports/comments/CommentDeliveryPort";
import type { CommentsPort } from "@/ports/comments/CommentsPort";
import type { CommentEntry } from "@/runtime/types/comments";
import type { ReviewFile } from "@/runtime/types/reviews";
import { resolveCommentRecipients, sendComments, type CommentAddressing } from "@/ui/features/comments/sendComment";
import { isOnItsWay } from "@/threads/unsent";
import type { ReviewSnapshotItem } from "./sendReviewSnapshot";
import { reviewOwnerLabel, typedReviewText } from "./reviewMentions";
import type { ReviewSendReport } from "./reviewTypes";

/** One comment to send: the note it is on, and which of the note's comments. Without `entryId` the note's newest. */
export type WaitingReviewNote = { threadId: string; number: number; entryId?: string };

export const emptyReviewSendReport = (): ReviewSendReport => ({ sent: [], failed: [], notices: [] });

/**
 * The Send island's send on every review surface (Files HTML, PDF, mock-ups), (Operator
 * 12-10): "a parser: check how many are mentioned, send them all in nexus". For EACH waiting
 * comment, in order:
 *   1. `entryFor` picks the note's saved entry (`review_send_entry`, which records the version);
 *   2. its recipients come from `delivery`, the host's at the click (while this runs the page can
 *      come to show another file with another owner): the owner by its exact id, then each agent the note's own
 *      text @mentions (`resolveCommentRecipients`);
 *   3. `sendComments` hands them to Nexus: one message per recipient, with all of the comments that are for it.
 * The report says, per recipient, what Nexus answered. Nothing is retried. What did not go out stays saved and
 * waits, and the others go all the same.
 */
export async function sendWaitingReviewNotes({
  port,
  notes,
  delivery,
  entryFor,
}: {
  port: CommentsPort;
  notes: readonly WaitingReviewNote[];
  /** As shown at the click. */
  delivery: CommentDelivery | null | undefined;
  entryFor: (note: WaitingReviewNote) => Promise<CommentEntry>;
}): Promise<ReviewSendReport> {
  const report = emptyReviewSendReport();
  const notice = (text: string) => {
    if (!report.notices.includes(text)) report.notices.push(text);
  };
  const untaken: string[] = [];
  let kept = 0;
  const keep = (entryId: string | undefined, waits = true) => {
    if (entryId) untaken.push(entryId);
    if (waits) kept += 1;
  };
  const ready: { entryId: string; addressing: CommentAddressing }[] = [];
  for (const note of notes) {
    let entry: CommentEntry;
    try {
      entry = await entryFor(note);
    } catch (error) {
      notice(`Note ${note.number} was not sent: ${error instanceof Error ? error.message : String(error)}`);
      keep(note.entryId);
      continue;
    }
    // Sent from somewhere else since the page was drawn.
    if (note.entryId && entry.recipients?.length && isOnItsWay(entry.recipients.map((row) => row.delivery?.state ?? null))) continue;
    if (!delivery) {
      keep(entry.id);
      notice(`Note ${note.number} was not sent: agent delivery is unavailable.`);
      continue;
    }
    const addressing = resolveCommentRecipients(delivery, typedReviewText(entry.body, reviewOwnerLabel(delivery)), undefined, "required");
    if (!addressing.recipients.length && !addressing.unreachable.length) {
      notice(`Note ${note.number} has no owner and mentions no agent, so it was not sent.`);
      keep(entry.id);
      continue;
    }
    ready.push({ entryId: entry.id, addressing });
  }
  const answers = delivery ? await sendComments({ port, delivery, items: ready }) : [];
  for (const [index, { entryId, addressing }] of ready.entries()) {
    const outcomes = answers[index]!;
    if (!outcomes.some(({ ok }) => ok)) keep(entryId, !outcomes.some(({ pending }) => pending));
    for (const outcome of outcomes) {
      if (outcome.ok) {
        if (!report.sent.includes(outcome.label)) report.sent.push(outcome.label);
        continue;
      }
      const error = outcome.error ?? "";
      if (addressing.unreachable.some(({ name, reason }) => name === outcome.label && reason === error)) {
        notice(error);
      } else if (!report.failed.some((known) => known.label === outcome.label && known.error === error)) {
        report.failed.push({ label: outcome.label, error });
      }
    }
  }
  if (untaken.length) report.untaken = untaken;
  if (kept && notes.length > 1) {
    notice(kept === notes.length ? `None of the ${kept} comments was sent. They are still here.`
      : `${kept} of ${notes.length} comments ${kept === 1 ? "was not sent and is" : "were not sent and are"} still here.`);
  }
  return report;
}

/** The note and the comment of each item, as the send takes them. */
export const reviewNotesOf = (items: readonly ReviewSnapshotItem[]): WaitingReviewNote[] =>
  items.map(({ mark, entry }) => ({ threadId: mark.thread.id, number: mark.number, entryId: entry.id }));

/** Sends comments of a page or picture against its newest version. */
export async function sendReviewItems({ api, port, path, items, delivery }: {
  api: { open(path: string): Promise<ReviewFile>; sendEntry(path: string, threadId: string, version?: number, entryId?: string): Promise<CommentEntry> };
  port: CommentsPort;
  path: string;
  items: readonly ReviewSnapshotItem[];
  /** As shown at the click. */
  delivery: CommentDelivery | null | undefined;
}): Promise<ReviewSendReport> {
  const version = (await api.open(path)).versions.at(-1)?.number;
  if (version === undefined) throw new Error("This page has no version to send against.");
  return sendWaitingReviewNotes({ port, notes: reviewNotesOf(items), delivery,
    entryFor: ({ threadId, entryId }) => api.sendEntry(path, threadId, version, entryId) });
}

/**
 * Sends a note that went out before once more, with the newest version of the file. "Keep" says
 * that it still applies there, so the store asks the same words as a new comment. If Nexus takes
 * it from nobody, that comment waits for Send like any other.
 */
export async function sendReviewNoteAgain({
  api,
  port,
  path,
  note,
  delivery,
}: {
  api: {
    open(path: string): Promise<ReviewFile>;
    keep(path: string, threadId: string, version: number): Promise<ReviewFile>;
    sendEntry(path: string, threadId: string, version?: number): Promise<CommentEntry>;
  };
  port: CommentsPort;
  path: string;
  note: WaitingReviewNote;
  /** As shown at the click. */
  delivery: CommentDelivery | null | undefined;
}): Promise<void> {
  const newest = (await api.open(path)).versions.at(-1);
  if (!newest) throw new Error("This file has no version to send.");
  await api.keep(path, note.threadId, newest.number);
  const { problems } = reviewSendReportLines(await sendWaitingReviewNotes({
    port,
    notes: [note],
    delivery,
    entryFor: () => api.sendEntry(path, note.threadId, newest.number),
  }));
  if (problems.length) throw new Error(problems.join("\n"));
}

/** The report as the lines the island shows: "Sent to @a @b", "Not sent to @c: <Nexus's error>". */
export function reviewSendReportLines(report: ReviewSendReport): { sent: string | null; problems: string[] } {
  return {
    sent: report.sent.length ? `Sent to ${report.sent.map((label) => `@${label}`).join(" ")}` : null,
    problems: [
      ...report.failed.map(({ label, error }) => `Not sent to @${label}: ${error}`),
      ...report.notices,
    ],
  };
}
