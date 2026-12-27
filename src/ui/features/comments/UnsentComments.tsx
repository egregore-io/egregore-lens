// What a discussion says about its saved comments that nobody has yet, and what it asks before it
// is resolved with one of them in it. The same for every surface.
import "./unsent-comments.css";
import { useEffect, useRef } from "react";
import type { CommentEntryView } from "@/ports/comments/CommentsPort";
import { isOnItsWay } from "@/threads/unsent";

/** Under one comment: that nobody has it yet. */
export function UnsentNote({ entry, unsent }: { entry: CommentEntryView; unsent: readonly string[] | undefined }) {
  if (unsent?.includes(entry.id)) return <p className="unsent-note">Not sent yet</p>;
  const answers = entry.delivery.map(({ state }) => state);
  return isOnItsWay(answers) && !answers.some((state) => state === "accepted_by_bus" || state === "delivered")
    ? <p className="unsent-note">Lens is finding out whether this arrived.</p> : null;
}

/** Asked in place: the comment is not lost without a word. */
export function ResolveChoice({ count, blocked, busy, problem, onSendAndResolve, onResolve, onCancel }: {
  count: number;
  blocked?: string;
  busy?: boolean;
  /** Why the last try did not work. */
  problem?: string | null;
  onSendAndResolve: () => void;
  onResolve: () => void;
  onCancel: () => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => { box.current?.focus({ preventScroll: true }); box.current?.scrollIntoView?.({ block: "nearest" }); }, []);
  const words = count === 1 ? "One comment here was not sent." : `${count} comments here were not sent.`;
  return (
    <div ref={box} className="resolve-choice" role="group" aria-label={words} tabIndex={-1} onKeyDown={(event) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      onCancel();
    }}>
      <p>{words}{blocked ? ` ${blocked}.` : ""}</p>
      {problem ? <p role="alert">{problem}</p> : null}
      <div>
        <button type="button" disabled={busy || Boolean(blocked)} title={blocked} onClick={onSendAndResolve}>{busy ? "Sending…" : "Send and resolve"}</button>
        <button type="button" disabled={busy} onClick={onResolve}>Resolve without sending</button>
      </div>
    </div>
  );
}
