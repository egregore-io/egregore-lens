import type { ButtonHTMLAttributes, HTMLAttributes } from "react";
import { Clock } from "lucide-react";
import { Identicon } from "@/ui/design/primitives";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import { ReferenceText, TaskDiscussionMark } from "@/ui/extensions/host";
import {
  PRIORITY_LABEL, actionDisplayTitle,
  type ActionItem, type ActionStatus,
} from "./actionBoardModel";
import { ActionStatusChip, CopyAlias, PriorityGlyph } from "./ActionBoardShared";
import { TaskTypeGlyph } from "./ActionBoardTaskOpen";
import type { BoardIntent } from "./actionBoardColumns";
import { descriptionPreviewText } from "./taskDescriptionText";

type TaskMetaProps = {
  item: ActionItem;
  ownerLabelId?: string;
  ageLabelId?: string;
};

export function ActionItemMeta({ item, ownerLabelId, ageLabelId }: TaskMetaProps) {
  const assignee = item.assignee.id;
  return (
    <>
      <TaskTypeGlyph item={item} />
      {assignee && (
        <span className="lens-project-action-avatar" title={assignee}>
          <Identicon seed={assignee} className="lens-project-action-avatar-mark" />
          <span id={ownerLabelId} className="lens-project-action-sr">{assignee}</span>
        </span>
      )}
      {item.priority !== "medium" && item.priority !== "none" && (
        <span role="img" title={PRIORITY_LABEL[item.priority]} aria-label={`${PRIORITY_LABEL[item.priority]} priority`}>
          <PriorityGlyph priority={item.priority} />
        </span>
      )}
      <TaskDiscussionMark taskId={item.id} />
      <span className="lens-project-action-age">
        <Clock aria-hidden="true" className="lens-project-action-glyph" />
        <span id={ageLabelId}>{formatRelativeTime(item.updatedAt)}</span>
      </span>
    </>
  );
}

export function ActionCardFace({
  item, onMove, toggleProps, ownerLabelId, ageLabelId, titleId, dragProps,
}: TaskMetaProps & {
  /** A pick from the card's status menu, with the intent taken when that menu opened. */
  onMove: (status: ActionStatus, opened: BoardIntent) => void;
  toggleProps: ButtonHTMLAttributes<HTMLButtonElement>;
  titleId?: string;
  dragProps: HTMLAttributes<HTMLDivElement>;
}) {
  const title = actionDisplayTitle(item);
  // Folded, the description is one line of clean text: no Markdown marks.
  const preview = descriptionPreviewText(item.description);
  return (
    <div className="lens-project-action-card-head" {...dragProps}>
      <button type="button" {...toggleProps} title={title} className="lens-board-kanban-card-disclosure">
        <span id={titleId} title={title} className="lens-board-kanban-card-title">{title}</span>
      </button>
      <div className="lens-board-kanban-card-top">
        <ActionStatusChip status={item.status} scope={item.egregoreProjectId} target={item.id} cardTitle={title} onChange={onMove} />
        {item.ref && <CopyAlias alias={item.ref} what="task" />}
      </div>
      {preview && <div className="lens-board-kanban-card-desc"><ReferenceText text={preview} /></div>}
      <div className="lens-project-action-card-meta">
        <ActionItemMeta item={item} ownerLabelId={ownerLabelId} ageLabelId={ageLabelId} />
      </div>
    </div>
  );
}
