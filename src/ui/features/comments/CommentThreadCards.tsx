import { MovingList } from "@/ui/design/motion/MovingList";
import "./comment-cards.css";
import { useState, type ReactNode } from "react";
import { MoreHorizontal } from "lucide-react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/ui/design/primitives";
import { dayClock } from "@/ui/design/utils/dayClock";
import type { CommentEntryView, CommentThreadView } from "@/ports/comments/CommentsPort";
import { CommentCardEntry, CommentThreadScope } from "./CommentThreadParts";

/** One discussion on a plate of its own: what was said, then Reply and Resolve. */
export function CommentThreadPlate({
  thread, entries, chosen, canReply, busy, blocked, reference, menu, earlier, error, delivery, onReply, onClose, onReopen,
}: {
  thread: CommentThreadView;
  entries: readonly CommentEntryView[];
  /** What is written now goes here. */
  chosen: boolean;
  /** Absent rights: the discussion is only read. */
  canReply: boolean;
  busy: boolean;
  /** Why a closed discussion stays closed. */
  blocked: string | null;
  /** What names this discussion elsewhere; pasted, it reads as a marker. */
  reference: string | null;
  menu?: ReactNode;
  earlier?: ReactNode;
  error?: ReactNode;
  delivery?: (entry: CommentEntryView) => ReactNode;
  onReply: () => void;
  onClose: () => void;
  onReopen: () => void;
}) {
  const closed = thread.state === "closed";
  const [copied, setCopied] = useState(false);
  return (
    <article className="lens-comments-plate" data-state={thread.state} data-chosen={chosen || undefined}
      aria-label={`Comment thread ${thread.alias}`}>
      {earlier}
      <CommentThreadScope thread={thread}>
        <MovingList as="ol" className="lens-comments-card-entries" keys={entries.map(({ id }) => id)} news="last">
          {entries.map((entry) => (
            <CommentCardEntry key={entry.id} entry={entry} when={dayClock(entry.createdAt)}
              delivery={delivery && entry.provenance === "local" ? delivery(entry) : undefined} />
          ))}
        </MovingList>
      </CommentThreadScope>
      {error}
      <footer className="lens-comments-plate-foot">
        {closed ? <span title={blocked ?? undefined}>Resolved</span> : null}
        {canReply && !(closed && blocked) ? <>
          <button type="button" aria-pressed={chosen} disabled={busy} onClick={onReply}>{chosen ? "Replying here" : "Reply"}</button>
          <button type="button" disabled={busy} onClick={closed ? onReopen : onClose}>{closed ? "Reopen" : "Resolve"}</button>
        </> : null}
        {reference || menu ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button type="button" className="lens-comments-plate-more" aria-label="More for this comment" title="More">
                <MoreHorizontal aria-hidden="true" className="lens-comments-mark-icon" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {reference ? (
                <DropdownMenuItem onSelect={() => {
                  void navigator.clipboard?.writeText(reference).then(() => setCopied(true), () => setCopied(false));
                }}>Copy a link to it</DropdownMenuItem>
              ) : null}
              {menu}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
        <span className="lens-comments-sr-only" role="status">{copied ? "Link copied" : ""}</span>
      </footer>
    </article>
  );
}
