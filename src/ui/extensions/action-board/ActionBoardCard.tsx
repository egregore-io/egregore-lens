import type { ButtonHTMLAttributes, HTMLAttributes } from "react";
import { Clock } from "lucide-react";
import { Identicon, identiconMark } from "@/ui/design/primitives";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import { PeekFor, ReferenceText, TaskDiscussionMark } from "@/ui/extensions/host";
import {
  PRIORITY_LABEL, actionDisplayTitle, storyProgress,
  type ActionItem, type ActionStatus,
} from "./actionBoardModel";
import { ActionStatusChip, CopyAlias, PriorityGlyph, StatusRing } from "./ActionBoardShared";
import { ActionItemAssociationMeta, ActionItemCardBlockedMark } from "./ActionBoardBlockedMark";
import { TaskTypeGlyph } from "./ActionBoardTaskOpen";
import { ActionItemLatestUpdateMark } from "./ActionBoardLatestUpdateMark";
import type { BoardIntent } from "./actionBoardColumns";
import { descriptionPreviewText } from "./taskDescriptionText";
import { useTicketOwnerDisplay } from "./ticketOwnerNames";
import { BoardMarks, BoardProgress, LinkedReviewer } from "./BoardProgress";

type TaskMetaProps = {
  item: ActionItem;
  /** A story's subtasks: shown as one small done/total mark (the closed row of the task card mock-up). */
  subtasks?: readonly ActionItem[];
  ownerLabelId?: string;
  ageLabelId?: string;
  /** Row (compact icon) or Board card (red pill with ref). */
  variant?: "row" | "card";
};

export function ActionItemMeta({ item, ownerLabelId, ageLabelId, subtasks, variant = "row" }: TaskMetaProps) {
  const assignee = item.assignee.id;
  const reviewer = item.activeReview?.reviewerId?.trim();
  // T-981 r2.1: the owner reads by name; an unknown agent shows its id only on hover.
  const owner = useTicketOwnerDisplay()(item.egregoreProjectId, assignee);
  const progress = subtasks ? storyProgress(subtasks) : null;
  return (
    <>
      <TaskTypeGlyph item={item} />
      {progress && !progress.allDropped ? (
        <span className="lens-task-submark" role="img" aria-label={`${progress.done} of ${progress.total} subtasks done`}
          title={`${progress.done} of ${progress.total} subtasks done`}>
          <StatusRing status={progress.done === progress.total ? "done" : "todo"} />
          <span aria-hidden="true">{progress.done}/{progress.total}</span>
        </span>
      ) : null}
      <ActionItemAssociationMeta item={item} variant={variant} />
      {assignee && (
        <PeekFor openOnClick person={{ name: owner.unknown ? assignee : owner.name, role: "Owner of this task", projectId: item.egregoreProjectId || null }}>
          <span className="lens-project-action-avatar" title={owner.title}
            style={variant === "card" ? { "--board-owner": identiconMark(assignee).color } as React.CSSProperties : undefined}>
            <Identicon seed={assignee} className="lens-project-action-avatar-mark" />
            <span id={ownerLabelId} className={variant === "card" ? "lens-board-card-owner" : "lens-project-action-sr"}>{owner.name}</span>
          </span>
        </PeekFor>
      )}
      {variant === "card" && reviewer && reviewer !== assignee && <LinkedReviewer reviewer={reviewer} />}
      {item.priority !== "medium" && item.priority !== "none" && (
        <span role="img" title={PRIORITY_LABEL[item.priority]} aria-label={`${PRIORITY_LABEL[item.priority]} priority`}>
          <PriorityGlyph priority={item.priority} />
        </span>
      )}
      <ActionItemLatestUpdateMark item={item} />
      <TaskDiscussionMark taskId={item.id} />
      {variant === "card" && item.project && <span className="lens-board-card-project">· {item.project}</span>}
      <span className="lens-project-action-age">
        <Clock aria-hidden="true" className="lens-project-action-glyph" />
        <span id={ageLabelId}>{formatRelativeTime(item.updatedAt)}</span>
      </span>
    </>
  );
}

export function ActionCardFace({
  item, onMove, toggleProps, ownerLabelId, ageLabelId, titleId, dragProps, subtasks,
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
    <div className="lens-project-action-card-head" data-blocked={item.blocked ? "true" : undefined} {...dragProps}>
      <button type="button" {...toggleProps} title={title} className="lens-board-kanban-card-disclosure">
        <span id={titleId} title={title} className="lens-board-kanban-card-title">{title}</span>
      </button>
      <div className="lens-board-kanban-card-top">
        <ActionStatusChip status={item.status} scope={item.egregoreProjectId} target={item.id} cardTitle={title} onChange={onMove} />
        {item.ref && <CopyAlias alias={item.ref} what="task" />}
        <BoardMarks item={item} withProgress />
        <ActionItemCardBlockedMark item={item} />
      </div>
      {!item.latestUpdate && preview && <div className="lens-board-kanban-card-desc"><ReferenceText text={preview} /></div>}
      <BoardProgress item={item} subtasks={subtasks} card />
      <div className="lens-project-action-card-meta">
        <ActionItemMeta item={item} ownerLabelId={ownerLabelId} ageLabelId={ageLabelId} subtasks={subtasks} variant="card" />
      </div>
    </div>
  );
}
