// A project Kanban card uses the same parent link, tags and owner as its list row.
import { memo, type HTMLAttributes } from "react";
import { Ban } from "lucide-react";
import { PRIORITY_LABEL, actionDisplayTitle, taskType, type ActionItem } from "./actionBoardModel";
import { itemKind } from "./actionBoardColumns";
import { formatAge, isBlocked, subtaskProgress, timeInStatusMs, type DiscussionState, type ListSignals } from "./actionBoardListModel";
import { Owner, ParentCrumb, Talk } from "./ActionBoardList";
import { PriorityGlyph, TicketTags } from "./ActionBoardShared";
import { TaskTypeGlyph } from "./ActionBoardTaskOpen";
import { isRepeatTicketClick, openTicketOnDoubleClick, ticketTargetOf, type TicketTarget } from "./actionBoardTicketOpen";
import { ActionItemCardBlockedMark } from "./ActionBoardBlockedMark";
import { BoardMarks, BoardProgress } from "./BoardProgress";
import { JiraChip } from "./jira/JiraChip";
import { TicketCardSeats } from "./ticketSeats";

export const BoardTicketCard = memo(function BoardTicketCard({
  item, library, parent, subtasks, signals, discussion, now, selected, dragProps, onOpen,
}: {
  item: ActionItem;
  library?: boolean;
  parent?: ActionItem;
  subtasks: readonly ActionItem[];
  signals: ListSignals;
  discussion: DiscussionState | null;
  now: number;
  selected: boolean;
  dragProps: HTMLAttributes<HTMLDivElement>;
  onOpen(id: string, target: TicketTarget, from: Element | null): void;
}) {
  const title = actionDisplayTitle(item);
  const kind = itemKind(item);
  const reason = signals.needsYou(item);
  const stale = signals.stale(item);
  const blocked = isBlocked(item);
  const progress = subtaskProgress(subtasks);
  const age = timeInStatusMs(item, now);
  return (
    <div
      {...dragProps}
      className="lens-abc"
      role="button"
      tabIndex={0}
      aria-label={`Open ${item.ref ? `${item.ref} ` : ""}${title}`}
      data-ticket={item.id}
      data-selected={selected || undefined}
      data-you={reason ? "true" : undefined}
      data-blocked={blocked || undefined}
      onClick={(event) => {
        if ((event.target as Element).closest("button, a, input") || isRepeatTicketClick(event)) return;
        onOpen(item.id, ticketTargetOf(event), event.currentTarget);
      }}
      // Click: the right rail; double-click: the dialog, returning to that rail tab (C-118).
      onDoubleClick={(event) => {
        if ((event.target as Element).closest("button, a, input")) return;
        openTicketOnDoubleClick(item.id, onOpen, event.currentTarget);
      }}
      onAuxClick={(event) => { if (event.button === 1) onOpen(item.id, "popup", event.currentTarget); }}
      onMouseDown={(event) => {
        if (event.button === 1) event.preventDefault();
        dragProps.onMouseDown?.(event);
      }}
      onKeyDown={(event) => {
        dragProps.onKeyDown?.(event);
        if (event.defaultPrevented || event.target !== event.currentTarget || (event.key !== "Enter" && event.key !== " ")) return;
        event.preventDefault();
        onOpen(item.id, event.ctrlKey || event.metaKey ? "popup" : "rail", event.currentTarget);
      }}
    >
      <div className="lens-abc-top">
        <span className="lens-abl-ref" data-phase={kind}>{item.ref ?? ""}</span>
        <JiraChip sync={item.jira} compact />
        <BoardMarks item={item} withProgress />
        <ParentCrumb parent={parent} onOpen={onOpen} />
        <span className="lens-abc-rt">
          <span className="lens-abl-age" data-stale={stale || undefined} title={`In this column for ${formatAge(age)}${stale ? " · stale" : ""}`}>{formatAge(age).replace(/m$/, " min")}</span>
          {item.blocked ? <ActionItemCardBlockedMark item={item} />
            : blocked ? <span className="lens-abl-block" title="Blocked"><Ban aria-hidden="true" /></span> : null}
          {reason ? <span className="lens-abl-you" title="Waiting on you">YOU</span> : null}
        </span>
      </div>
      <div className="lens-abc-title" title={title}>{title}</div>
      <BoardProgress item={item} card />
      <div className="lens-abc-foot">
        {taskType(item) ? <span className="lens-abl-type"><TaskTypeGlyph item={item} /></span> : null}
        {item.priority !== "none" ? (
          <span className="lens-abl-prio" data-dim={item.priority === "medium" || item.priority === "low" || undefined}
            role="img" title={`${PRIORITY_LABEL[item.priority]} priority`} aria-label={`${PRIORITY_LABEL[item.priority]} priority`}>
            <PriorityGlyph priority={item.priority} />
            {library && PRIORITY_LABEL[item.priority]}
          </span>
        ) : null}
        <TicketTags item={item} />
        {progress ? (
          <span className="lens-abl-sub"><span data-full={progress.done === progress.total || undefined} title={`${progress.done} of ${progress.total} subtasks done`}>
            {progress.done} of {progress.total} subtasks
          </span></span>
        ) : null}
        {discussion?.open ? <span className="lens-abl-talk"><Talk taskId={item.id} discussion={discussion} /></span> : null}
        <Owner item={item} reviewing={kind === "review"} library={library} />
        {!library && item.project && <span className="lens-board-card-project">· {item.project}</span>}
        <TicketCardSeats item={item} />
      </div>
    </div>
  );
});
