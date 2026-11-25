// The Board card, in the list's language (Owner approved 2026-11-25, mock-up
// screen 10): ring and number, the state mark at the top right (YOU, or
// Blocked), the title on two lines, the latest update on one, then the same
// marks along the foot (type, priority, subtasks, talk; owner and time in
// status at the end). A click opens the ticket (the rail; Ctrl or middle
// click the pop-up); the card stays as it is, outlined as the open one.
import type { HTMLAttributes } from "react";
import { Ban, Eye, MessageCircle, Play } from "lucide-react";
import { ReferenceText } from "@/ui/extensions/host";
import { PRIORITY_LABEL, actionDisplayTitle, taskType, type ActionItem } from "./actionBoardModel";
import { itemKind } from "./actionBoardColumns";
import { formatAge, isBlocked, nowLine, subtaskProgress, timeInStatusMs, type DiscussionState, type ListSignals } from "./actionBoardListModel";
import { Owner, Pie, Talk } from "./ActionBoardList";
import { PriorityGlyph, StatusRing } from "./ActionBoardShared";
import { TaskTypeGlyph } from "./ActionBoardTaskOpen";
import { descriptionPreviewText } from "./taskDescriptionText";
import { ticketTargetOf, type TicketTarget } from "./actionBoardTicketOpen";
import { ActionItemCardBlockedMark } from "./ActionBoardBlockedMark";

export function BoardTicketCard({
  item, subtasks, signals, discussion, now, selected, dragProps, onOpen,
}: {
  item: ActionItem;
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
  const update = nowLine(item);
  const quiet = update ? null : descriptionPreviewText(item.description).trim() || null;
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
        if ((event.target as Element).closest("button, a, input")) return;
        onOpen(item.id, ticketTargetOf(event), event.currentTarget);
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
        <StatusRing status={item.status} scope={item.egregoreProjectId} />
        <span className="lens-abl-ref">{item.ref ?? ""}</span>
        <span className="lens-abc-rt">
          {reason ? <span className="lens-abl-you" title="Waiting on you">YOU</span>
            : item.blocked ? <ActionItemCardBlockedMark item={item} />
            : blocked ? <span className="lens-abl-mk" data-mark="blocked" title={item.metadata.waiting_on ? `Blocked: waiting on ${String(item.metadata.waiting_on)}` : "Blocked"}><Ban aria-hidden="true" /></span>
            : null}
        </span>
      </div>
      <div className="lens-abc-title" title={title}>{title}</div>
      {update || quiet ? (
        <div className="lens-abc-now" data-quiet={quiet ? "true" : undefined} title={update ?? quiet ?? undefined}>
          {update && kind === "review" ? <Eye aria-hidden="true" className="lens-abl-i lens-abl-km" data-kind="review" /> : null}
          {update && kind === "active" ? <Play aria-hidden="true" className="lens-abl-i lens-abl-km" data-kind="active" /> : null}
          {reason === "question" ? <MessageCircle aria-hidden="true" className="lens-abl-i" /> : null}
          <span className="lens-abl-nt"><ReferenceText text={update ?? quiet ?? ""} /></span>
        </div>
      ) : null}
      <div className="lens-abc-foot">
        {taskType(item) ? <span className="lens-abl-type"><TaskTypeGlyph item={item} /></span> : null}
        {item.priority !== "none" ? (
          <span className="lens-abl-prio" data-dim={item.priority === "medium" || item.priority === "low" || undefined}
            role="img" title={`${PRIORITY_LABEL[item.priority]} priority`} aria-label={`${PRIORITY_LABEL[item.priority]} priority`}>
            <PriorityGlyph priority={item.priority} />
          </span>
        ) : null}
        {progress ? (
          <span className="lens-abl-sub"><span data-full={progress.done === progress.total || undefined} title={`${progress.done} of ${progress.total} subtasks done`}>
            <Pie done={progress.done} total={progress.total} />{progress.done}/{progress.total}
          </span></span>
        ) : null}
        {discussion?.open ? <span className="lens-abl-talk"><Talk taskId={item.id} discussion={discussion} /></span> : null}
        <Owner item={item} reviewing={kind === "review"} />
        <span className="lens-abl-age" data-stale={stale || undefined} title={`In this column for ${formatAge(age)}${stale ? " · stale" : ""}`}>{formatAge(age)}</span>
      </div>
    </div>
  );
}
