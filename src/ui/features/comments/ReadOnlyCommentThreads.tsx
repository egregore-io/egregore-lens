import "./comment-threads.css";
import type {
  CommentEntryView,
  CommentSubjectInput,
  CommentThreadView,
} from "@/ports/comments/CommentsPort";
import { CommentSubjectChip, CommentThreadCard } from "./CommentThreadParts";
import { CommentThreadsBoundary } from "./commentThreadsBoundary";

export type ReadOnlyCommentThread = {
  thread: CommentThreadView;
  entries: readonly CommentEntryView[];
};

/**
 * Threads an adapter supplies, shown with no composer and no actions (for a
 * future adapter over older comment stores). Nothing here reads or writes.
 */
export function ReadOnlyCommentThreads({
  threads,
  subject,
  label = "Comments",
}: {
  threads: readonly ReadOnlyCommentThread[];
  subject?: CommentSubjectInput;
  label?: string;
}) {
  return (
    <CommentThreadsBoundary label={label}>
      <section className="lens-comments" aria-label={label} data-readonly="true">
        <header className="lens-comments-head">
          <h3 className="lens-comments-title">Comments</h3>
        </header>
        {subject ? <CommentSubjectChip subject={subject} /> : null}
        {threads.length ? (
          <ol className="lens-comments-threads">
            {threads.map(({ thread, entries }) => (
              <li key={thread.id} className="lens-comments-thread-item">
                <CommentThreadCard
                  thread={thread}
                  entries={entries}
                  recipients={[]}
                  recipientsError={null}
                  error={null}
                />
              </li>
            ))}
          </ol>
        ) : (
          <p className="lens-comments-empty">No comments.</p>
        )}
      </section>
    </CommentThreadsBoundary>
  );
}
