import type { CommentEntry } from "@/runtime/types/comments";
import type { ReviewMark } from "@/runtime/types/reviews";
import { isRequest } from "@/reviews/marks";
import { unsentComments } from "@/threads/unsent";

/** One waiting comment: its mark and the saved entry Send hands to Nexus. */
export type ReviewSnapshotItem = {
  mark: ReviewMark;
  entry: CommentEntry;
};

/** The saved comments of a note that nobody has yet. */
export function unsentReviewEntries(entries: readonly CommentEntry[]): CommentEntry[] {
  return unsentComments(entries, (entry) => isRequest(entry) ? {
    number: entry.number, body: entry.body, answers: (entry.recipients ?? []).map(({ delivery }) => delivery?.state ?? null),
  } : null);
}
/** The same as the IDs of the entries, for a view. */
export const unsentReviewIds = (entries: readonly CommentEntry[]) => unsentReviewEntries(entries).map(({ id }) => id);

/**
 * The comments waiting for Send (Save only stores): every saved one of each open mark that no agent
 * has, by mark and then in the order written.
 */
export function reviewSnapshotItems(marks: readonly ReviewMark[]): ReviewSnapshotItem[] {
  return [...marks].sort((a, b) => a.number - b.number).flatMap((mark) =>
    mark.thread.state === "open" ? unsentReviewEntries(mark.entries).map((entry) => ({ mark, entry })) : []);
}
