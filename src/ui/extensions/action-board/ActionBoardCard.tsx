import type { ButtonHTMLAttributes, HTMLAttributes } from "react";
import { Clock } from "lucide-react";
import { Identicon } from "@/ui/design/primitives";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import { TaskDiscussionMark } from "@/ui/extensions/host";
import {
  STATUS_LABEL, PRIORITY_LABEL, actionDisplayTitle, statusLabel,
  type ActionItem, type ActionStatus,
} from "./actionBoardModel";
import { CopyAlias, PriorityGlyph, statusTone } from "./ActionBoardShared";

type TaskMetaProps = {
  item: ActionItem;
  ownerLabelId?: string;
  ageLabelId?: string;
};

export function ActionItemMeta({ item, ownerLabelId, ageLabelId }: TaskMetaProps) {
  const assignee = item.assignee.id;
  return (
    <>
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
  onMove: (status: ActionStatus) => void;
  toggleProps: ButtonHTMLAttributes<HTMLButtonElement>;
  titleId?: string;
  dragProps: HTMLAttributes<HTMLDivElement>;
}) {
  const title = actionDisplayTitle(item);
  return (
    <div className="lens-project-action-card-head" {...dragProps}>
      <button type="button" {...toggleProps} title={title} className="lens-board-kanban-card-disclosure">
        <span id={titleId} title={title} className="lens-board-kanban-card-title">{title}</span>
      </button>
      <div className="lens-board-kanban-card-top">
        <span className="lens-project-action-dot" data-stage={item.status} aria-hidden="true" />
        {item.ref && <CopyAlias alias={item.ref} what="task" />}
        <select
          className="lens-board-pill lens-board-card-status"
          data-tone={statusTone(item.status)}
          aria-label={`Move ${title}`}
          title={`Change status · ${statusLabel(item.status)}`}
          value={item.status}
          onChange={(event) => onMove(event.target.value as ActionStatus)}
        >
          {(Object.keys(STATUS_LABEL) as ActionStatus[]).map((status) => <option key={status} value={status}>{statusLabel(status)}</option>)}
        </select>
      </div>
      {item.description && <div className="lens-board-kanban-card-desc">{item.description}</div>}
      <div className="lens-project-action-card-meta">
        <ActionItemMeta item={item} ownerLabelId={ownerLabelId} ageLabelId={ageLabelId} />
      </div>
    </div>
  );
}
