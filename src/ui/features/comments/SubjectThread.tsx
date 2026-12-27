import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { MessageCircle } from "lucide-react";
import { Button } from "@/ui/design/primitives";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import type { TaskDiscussionSummary } from "@/ports/comments/CommentsPort";
import { CommentAuthorAvatar } from "./CommentThreadParts";
import { replyDoorAuthorText, UNKNOWN_AUTHOR_NAME } from "./commentFormat";
import "./subjectThread.css";

/**
 * The discussion of one ticket or decision, wherever that is shown: a button
 * with the number of comments, and a place to read and answer it without
 * leaving. The host puts the two where they belong. `glimpse` keeps the last
 * comment in sight while the thread is closed; `panel` is the real thread.
 * It reads nothing itself: the summary comes from the list it stands in.
 */
export function SubjectThread({ summary, name, glimpse = false, panel, children }: {
  summary?: Pick<TaskDiscussionSummary, "count" | "latest">;
  /** What the discussion is about, for the accessible names. */
  name: string;
  glimpse?: boolean;
  panel: ReactNode;
  children(button: ReactNode, thread: ReactNode): ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const box = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  // The answer field comes with the thread's first read.
  useEffect(() => {
    const node = box.current;
    if (!open || !node) return;
    const enter = () => {
      const field = node.querySelector<HTMLElement>("textarea, input");
      if (!field) return;
      waiting.disconnect();
      field.focus({ preventScroll: true });
      field.scrollIntoView?.({ block: "nearest" });
    };
    const waiting = new MutationObserver(enter);
    waiting.observe(node, { childList: true, subtree: true });
    enter();
    return () => waiting.disconnect();
  }, [open]);
  const count = summary?.count ?? 0;
  const last = glimpse && !open ? summary?.latest : null;
  const label = count ? `Thread, ${count} ${count === 1 ? "comment" : "comments"}: ${name}` : `Discuss: ${name}`;
  return children(
    <Button ref={button} variant="ghost" size="sm" className="lens-subject-thread-button" aria-expanded={open}
      aria-controls={open ? panelId : undefined} aria-label={label} title={open ? "Close the thread" : "Open the thread"}
      onClick={() => setOpen(!open)}>
      <MessageCircle aria-hidden="true" />{count || "Discuss"}
    </Button>,
    open ? (
      <div ref={box} id={panelId} className="lens-subject-thread" role="region" aria-label={`Thread: ${name}`}
        onKeyDown={event => {
          if (event.key !== "Escape" || event.defaultPrevented) return;
          event.preventDefault();
          setOpen(false);
          button.current?.focus();
        }}>{panel}</div>
    ) : last ? (
      <button type="button" className="lens-subject-thread lens-subject-thread-last" title="Open the thread" onClick={() => setOpen(true)}>
        <CommentAuthorAvatar author={last.author} />
        <span><b>{last.author.kind === "user" ? "You" : last.author.kind === "unrecognised" ? UNKNOWN_AUTHOR_NAME
          : last.author.kind === "reply_door" ? replyDoorAuthorText(last.author.label) : last.author.label}</b>{last.preview}</span>
        <time dateTime={new Date(last.createdAt).toISOString()}>{formatRelativeTime(last.createdAt)}</time>
      </button>
    ) : null,
  );
}
