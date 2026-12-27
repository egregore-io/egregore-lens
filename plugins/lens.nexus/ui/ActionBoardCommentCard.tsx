// a comment on a board item or a file, relayed as a DM, drawn as a comment card in
// every DM view (the chat DM lane and the Agent Brief's DM preview) instead
// of its raw `message-thread` JSON. The reply/history CLI commands in the
// envelope are for agents and are never shown here.
import type { ReactNode } from "react";
import { useLensRuntimeOptional } from "@/runtime";
import { useLayoutPortOptional } from "@/stores/workbench/layout";
import { AssistantMarkdown } from "@/ui/features/chat/rendering/xmlRenderers";
import { openDiscussionReference } from "@/ui/features/references/openDiscussionReference";
import { ReferenceText } from "@/ui/features/references/ReferenceLink";
import { openChatFileInRail } from "@/ui/workbench/routing/openChatFile";
import { discussionOfComment, type RelayedComment } from "./actionBoardRelay";
import { useUnplacedAnswer } from "@/stores/threads/unplacedAnswers";
import { AnswerNotPlaced, CommentMore, useDiscussionPlace } from "./CommentMore";
import { elementOpener, isElementDiscussion } from "./elementDiscussion";
import { discussionPlaceName, discussionReferenceOf, formatFileDiscussionBadge, isDecisionDiscussion, isFileDiscussion } from "./messageThread";
import { CommentedLine } from "./CommentedLine";
import "./actionBoardCommentCard.css";

type CardProps = {
  comment: RelayedComment;
  /** The resolved name of the person whose comment this is. */
  author: string;
  layoutWidth?: number;
  /** When it was sent, where the row around the card does not say so. */
  time?: ReactNode;
  /** The Brief's preview: a shorter body. */
  compact?: boolean;
  /** Where there is no workbench layout: the host's own way to open the thread. */
  onOpenThread?: () => void;
  /** The message that carried it, to say when an answer could not be placed. */
  messageId?: string | null;
};

export function ActionBoardCommentCard(props: CardProps) {
  const written = discussionOfComment(props.comment);
  return written.quiet ? <CommentedLine author={props.author} message={written} onOpen={props.onOpenThread} /> : <AnswerCard {...props} />;
}

function AnswerCard({
  comment,
  author,
  layoutWidth,
  time,
  compact = false,
  onOpenThread,
  messageId,
}: CardProps) {
  const layout = useLayoutPortOptional();
  const runtime = useLensRuntimeOptional();
  const { message, title } = useDiscussionPlace(discussionOfComment(comment));
  // The shared open-discussion path (the T-/D- discussion chip's), which
  // resolves the thread again before opening it.
  const openReference = layout ? () => void openDiscussionReference(discussionReferenceOf(message), layout, undefined, runtime) : undefined;
  const discussionGone = useUnplacedAnswer(message.answer ? messageId : null)?.discussionGone;
  let open = onOpenThread;
  let source = "Action Board";
  let subject: ReactNode;
  let openLabel: string;
  if (isFileDiscussion(message)) {
    const { filePath, threadRef } = message;
    const badge = formatFileDiscussionBadge(message);
    source = "Files";
    subject = <span title={badge.title}>{badge.label}</span>;
    openLabel = badge.openLabel;
    if (isElementDiscussion(message)) source = "Lens";
    open = isElementDiscussion(message) ? elementOpener(message) : filePath ? () => openChatFileInRail(filePath, { commentThreadRef: threadRef }) : openReference;
  } else {
    const subjectRef = discussionPlaceName(message);
    subject = <><ReferenceText text={subjectRef} />{title ? <span className="nx-abc-name"> {title}</span> : null}</>;
    openLabel = `Open ${isDecisionDiscussion(message) ? "decision" : "task"} ${subjectRef}`;
    if (openReference) open = openReference;
  }
  // A press that can lead nowhere is not offered.
  if (discussionGone && open === openReference) open = undefined;
  return (
    <div
      className="nx-abc"
      data-testid="action-board-comment"
      data-compact={compact ? "true" : undefined}
    >
      <div className="nx-abc-head">
        <span className="nx-abc-glyph" aria-hidden="true">⬡</span>
        <span className="nx-abc-title">
          <span className="nx-abc-source">{source}</span>
          {message.answer ? " · answer by " : " · comment by "}
          <b className="nx-abc-author">{author}</b>
          {" on "}<span className="nx-abc-ref">{subject}</span>
        </span>
        {time}
      </div>
      <div className="nx-abc-body markdown-body u-min-w-0">
        <AssistantMarkdown content={message.content} layoutWidth={layoutWidth} />
      </div>
      {compact ? null : <CommentMore message={message} layoutWidth={layoutWidth} />}
      {message.answer ? <AnswerNotPlaced messageId={messageId} /> : null}
      {open ? (
        <div className="nx-abc-foot">
          <button
            type="button"
            className="nx-abc-open"
            aria-label={openLabel}
            onClick={(event) => {
              event.stopPropagation();
              open();
            }}
          >
            Open the comment
          </button>
        </div>
      ) : null}
    </div>
  );
}
