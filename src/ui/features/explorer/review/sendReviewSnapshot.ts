import type { CommentEntry } from "@/runtime/types/comments";
import type { ReviewMark } from "@/runtime/types/reviews";

/** One waiting review note: its mark and the saved entry Send hands to Nexus. */
export type ReviewSnapshotItem = {
  mark: ReviewMark;
  entry: CommentEntry;
};

/**
 * The notes waiting for Send (Save only stores): each open mark's newest saved user note or ask
 * that no agent has accepted yet, in visual order. T-981 (Operator 12-10): Send sends each one as an
 * ordinary Nexus message (`sendWaitingReviewNotes`); there is no batch, Retry or replay.
 */
export function reviewSnapshotItems(marks: readonly ReviewMark[]): ReviewSnapshotItem[] {
  return marks.flatMap((mark) => {
    if (mark.thread.state !== "open") return [];
    const entry = [...mark.entries].reverse().find(({ author, kind }) =>
      author.type === "user" && (kind === "note" || kind === "ask"));
    return entry && !entry.recipients.some((row) => row.delivery?.state === "accepted_by_bus")
      ? [{ mark, entry }] : [];
  }).sort((a, b) => a.mark.number - b.mark.number);
}
