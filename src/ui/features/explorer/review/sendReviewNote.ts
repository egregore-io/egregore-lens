import type { CommentDelivery } from "@/ports/comments/CommentDeliveryPort";
import type { CommentsPort } from "@/ports/comments/CommentsPort";
import type { CommentEntry } from "@/runtime/types/comments";
import { resolveCommentRecipients, sendComment } from "@/ui/features/comments/sendComment";
import { reviewOwnerLabel, typedReviewText } from "./reviewMentions";
import type { ReviewSendReport } from "./reviewTypes";

/** One waiting note the Send island sends. */
export type WaitingReviewNote = { threadId: string; number: number };

export const emptyReviewSendReport = (): ReviewSendReport => ({ sent: [], failed: [], notices: [] });

/**
 * The Send island's send on every review surface (Files HTML, PDF, mock-ups), T-981 (Owner
 * 12-10): "a parser: check how many are mentioned, send them all in nexus". For EACH waiting
 * note, in order:
 *   1. `entryFor` picks the note's saved entry (`review_send_entry`, which records the version);
 *   2. its recipients are resolved NOW from `deliveryNow()` (the host's current delivery, read
 *      through a ref at this moment): the owner by its exact id, then each agent the note's own
 *      text @mentions (`resolveCommentRecipients`);
 *   3. `sendComment` makes one ordinary Nexus send per recipient, carrying the note's text.
 * The report says, per recipient, what Nexus answered. Nothing is retried, attached or batched.
 */
export async function sendWaitingReviewNotes({
  port,
  notes,
  deliveryNow,
  entryFor,
}: {
  port: CommentsPort;
  notes: readonly WaitingReviewNote[];
  deliveryNow: (note: WaitingReviewNote) => CommentDelivery | null | undefined;
  entryFor: (note: WaitingReviewNote) => Promise<CommentEntry>;
}): Promise<ReviewSendReport> {
  const report = emptyReviewSendReport();
  const notice = (text: string) => {
    if (!report.notices.includes(text)) report.notices.push(text);
  };
  for (const note of notes) {
    let entry: CommentEntry;
    try {
      entry = await entryFor(note);
    } catch (error) {
      notice(`Note ${note.number} was not sent: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    const delivery = deliveryNow(note);
    if (!delivery) {
      notice(`Note ${note.number} was not sent: agent delivery is unavailable.`);
      continue;
    }
    const addressing = resolveCommentRecipients(delivery, typedReviewText(entry.body, reviewOwnerLabel(delivery)));
    if (!addressing.recipients.length && !addressing.unreachable.length) {
      notice(`Note ${note.number} has no owner and mentions no agent, so it was not sent.`);
      continue;
    }
    const outcomes = await sendComment({ port, delivery, entryId: entry.id, addressing });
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
  return report;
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
