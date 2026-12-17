// T-1732: an Action Board comment relayed as a DM, drawn as a comment card in
// every DM view (the chat DM lane and the Agent Brief's DM preview) instead
// of its raw `message-thread` JSON. The reply/history CLI commands in the
// envelope are for agents and are never shown here.
import { useLensRuntimeOptional } from "@/runtime";
import { useLayoutPortOptional } from "@/stores/workbench/layout";
import { AssistantMarkdown } from "@/ui/features/chat/rendering/xmlRenderers";
import { openDiscussionReference } from "@/ui/features/references/openDiscussionReference";
import { ReferenceText } from "@/ui/features/references/ReferenceLink";
import type { ActionBoardComment } from "./actionBoardRelay";
import "./actionBoardCommentCard.css";

export function ActionBoardCommentCard({
  comment,
  author,
  layoutWidth,
  compact = false,
  onOpenThread,
}: {
  comment: ActionBoardComment;
  /** The resolved name of the person whose comment this is. */
  author: string;
  layoutWidth?: number;
  /** The Brief's preview: a shorter body. */
  compact?: boolean;
  /** Where there is no workbench layout: the host's own way to open the thread. */
  onOpenThread?: () => void;
}) {
  const layout = useLayoutPortOptional();
  const runtime = useLensRuntimeOptional();
  // The shared open-discussion path (the T-/D- discussion chip's), which
  // resolves the thread again before opening it.
  const open = layout
    ? () => void openDiscussionReference(comment.discussionRef, layout, undefined, runtime)
    : onOpenThread;
  const kind = comment.subjectKind === "decision" ? "decision" : "task";
  return (
    <div
      className="nx-abc"
      data-testid="action-board-comment"
      data-compact={compact ? "true" : undefined}
    >
      <div className="nx-abc-head">
        <span className="nx-abc-glyph" aria-hidden="true">⬡</span>
        <span className="nx-abc-title">
          <span className="nx-abc-source">Action Board</span>
          {" · comment by "}
          <b className="nx-abc-author">{author}</b>
          {" on "}
          <span className="nx-abc-ref">
            <ReferenceText text={comment.subjectRef} />
          </span>
        </span>
        <span className="nx-abc-thread">{comment.threadRef}</span>
      </div>
      <div className="nx-abc-body markdown-body u-min-w-0">
        <AssistantMarkdown content={comment.content} layoutWidth={layoutWidth} />
      </div>
      {open ? (
        <div className="nx-abc-foot">
          <button
            type="button"
            className="nx-abc-open"
            aria-label={`Open ${kind} ${comment.subjectRef}, comment thread ${comment.threadRef}`}
            onClick={(event) => {
              event.stopPropagation();
              open();
            }}
          >
            Open thread
          </button>
        </div>
      ) : null}
    </div>
  );
}
