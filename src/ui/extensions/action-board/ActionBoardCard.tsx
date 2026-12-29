import { agentFaceSeed } from "@/lib/ticketOwnerDisplay";
import { memo, type ButtonHTMLAttributes, type HTMLAttributes } from "react";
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
import { readExternalAssignee } from "./jira/readJiraLink";
import { TaskTypeGlyph } from "./ActionBoardTaskOpen";
import { ActionItemLatestUpdateMark } from "./ActionBoardLatestUpdateMark";
import { formatAge } from "./actionBoardListModel";
import type { BoardIntent } from "./actionBoardColumns";
import { descriptionPreviewText } from "./taskDescriptionText";
import { useTicketOwnerDisplay } from "./ticketOwnerNames";
import { BoardMarks, BoardProgress, LinkedReviewer } from "./BoardProgress";
import { JiraChip } from "./jira/JiraChip";
import { TicketCardSeats } from "./ticketSeats";
import { wordOf, said } from "@/lib/boardWord";

type TaskMetaProps = {
  item: ActionItem;
  /** A story's subtasks: shown as one small done/total mark (the closed row of the task card mock-up). */
  subtasks?: readonly ActionItem[];
  ownerLabelId?: string;
  ageLabelId?: string;
  /** Row (compact icon) or Board card (red pill with ref). */
  variant?: "row" | "card";
  library?: boolean;
  projectName?: string;
};

export function ActionItemSignals({ item }: { item: ActionItem }) {
  return <>
    <TaskTypeGlyph item={item} />
    <ActionItemAssociationMeta item={item} variant="row" />
    <ActionItemLatestUpdateMark item={item} />
    <TaskDiscussionMark taskId={item.id} />
  </>;
}

export function ActionItemMeta({ item, ownerLabelId, ageLabelId, subtasks, library, variant = "row" }: TaskMetaProps) {
  const table = library && variant === "row";
  const assignee = item.assignee.id;
  const externalAssignee = !assignee ? readExternalAssignee(item) : null;
  const reviewer = item.activeReview?.reviewerId?.trim();
  // the owner reads by name; an unknown agent shows its id only on hover.
  const owner = useTicketOwnerDisplay()(item.egregoreProjectId, assignee);
  const face = agentFaceSeed(owner.name, assignee);
  const progress = subtasks ? storyProgress(subtasks) : null;
  const updated = Date.now() - item.updatedAt;
  const people = (
    <>
      {assignee && (
        <PeekFor openOnClick person={{ name: owner.unknown ? assignee : owner.name, role: said(item.egregoreProjectId, "Owner of this ticket"), projectId: item.egregoreProjectId || null }}>
          <span className="lens-project-action-avatar" title={owner.title}
            style={variant === "card" || table ? { "--board-owner": identiconMark(face).color } as React.CSSProperties : undefined}>
            <Identicon seed={face} className="lens-project-action-avatar-mark" />
            <span id={ownerLabelId} className={variant === "card" || table ? "lens-board-card-owner" : "lens-project-action-sr"}>{owner.name}</span>
          </span>
        </PeekFor>
      )}
      {!assignee && externalAssignee && (
        <span className="lens-project-action-avatar" title={`${externalAssignee.displayName} (from Jira)`}
          style={variant === "card" || table ? { "--board-owner": identiconMark(externalAssignee.displayName).color } as React.CSSProperties : undefined}>
          {externalAssignee.avatarUrl ? (
            <img src={externalAssignee.avatarUrl} alt="" className="lens-project-action-avatar-mark" referrerPolicy="no-referrer" />
          ) : (
            <Identicon seed={externalAssignee.displayName} className="lens-project-action-avatar-mark" />
          )}
          <span id={ownerLabelId} className={variant === "card" || table ? "lens-board-card-owner" : "lens-project-action-sr"}>{externalAssignee.displayName}</span>
        </span>
      )}
      {variant === "card" && reviewer && reviewer !== assignee && <LinkedReviewer reviewer={reviewer} />}
      {library && !assignee && !externalAssignee && <span className="ab-unassigned">Unassigned</span>}
    </>
  );
  return (
    <>
      {!table && <TaskTypeGlyph item={item} />}
      {progress && !progress.allDropped ? (
        <span className="lens-task-submark" role="img" aria-label={`${progress.done} of ${progress.total} subtasks done`}
          title={`${progress.done} of ${progress.total} subtasks done`}>
          <StatusRing status={progress.done === progress.total ? "done" : "todo"} />
          <span aria-hidden="true">{progress.done}/{progress.total}</span>
        </span>
      ) : null}
      {!table && <ActionItemAssociationMeta item={item} variant={variant} />}
      {table ? <span className="abl-owners">{people}</span> : people}
      {(library || item.priority !== "medium") && item.priority !== "none" && (
        <span className={table ? "lens-abl-prio" : library ? "ab-card-rank" : undefined} role="img" title={PRIORITY_LABEL[item.priority]} aria-label={`${PRIORITY_LABEL[item.priority]} priority`}>
          <PriorityGlyph priority={item.priority} />
          {library && PRIORITY_LABEL[item.priority]}
        </span>
      )}
      {!table && <ActionItemLatestUpdateMark item={item} />}
      {!table && <TaskDiscussionMark taskId={item.id} />}
      {variant === "card" && !library && item.project && <span className="lens-board-card-project">· {item.project}</span>}
      <span className={table ? "abl-updated" : "lens-project-action-age"}>
        {!table && <Clock aria-hidden="true" className="lens-project-action-glyph" />}
        <span id={ageLabelId}>{table ? (updated < 60_000 ? "Just now" : `${formatAge(updated)} ago`) : formatRelativeTime(item.updatedAt)}</span>
      </span>
    </>
  );
}

export const ActionCardFace = memo(function ActionCardFace({
  item, onMove, toggleProps, ownerLabelId, ageLabelId, titleId, dragProps, subtasks, library, projectName,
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
        {item.ref && <CopyAlias alias={item.ref} what={wordOf(item.egregoreProjectId)} />}
        <JiraChip sync={item.jira} compact />
        {library && (projectName || item.project) && <span className="lens-board-card-project">· {projectName || item.project}</span>}
        <BoardMarks item={item} withProgress />
        <ActionItemCardBlockedMark item={item} />
      </div>
      {!item.latestUpdate && preview && <div className="lens-board-kanban-card-desc"><ReferenceText text={preview} projectId={item.egregoreProjectId || null} /></div>}
      <BoardProgress item={item} subtasks={subtasks} card />
      <div className="lens-project-action-card-meta">
        <ActionItemMeta item={item} ownerLabelId={ownerLabelId} ageLabelId={ageLabelId} subtasks={subtasks} library={library} variant="card" />
        <TicketCardSeats item={item} />
      </div>
    </div>
  );
});
