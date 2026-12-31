import { lightsEdge } from "@/ui/design/motion/edge";
import { memo, useEffect, useRef, useState, type FormEvent } from "react";
import { Ban, Check } from "lucide-react";
import { TicketPresenter } from "@/ui/design/patterns";
import { RowButton } from "@/ui/design/patterns/settingRows";
import { Input } from "@/ui/design/primitives";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import { MAX_TICKET_CLOSE_NOTE_CHARS } from "@/ui/extensions/host";
import { blockedTitle } from "./ActionBoardBlockedMark";
import { Owner, ParentCrumb, Talk, UncountedTag, ticketRowOpening, type RowProps } from "./ActionBoardList";
import { BoardRowMenu } from "./ActionBoardRowMenu";
import { ActionStatusChip, PriorityGlyph, StatusRing } from "./ActionBoardShared";
import { countsInMetrics, itemKind } from "./actionBoardColumns";
import { boardTags, formatAge, isBlocked, plainUpdate, timeInStatusMs, updateLine, waitsForYes } from "./actionBoardListModel";
import { PRIORITY_LABEL, actionDisplayTitle, taskType, type ActionItem } from "./actionBoardModel";
import { libraryStageLabel } from "./boardLibraryModel";
import { JiraChip } from "./jira/JiraChip";
import type { TicketAnswerState } from "./ticketAnswers";
import { ticketDue } from "./ticketDue";

export type AnswerHandlers = {
  say(answer: TicketAnswerState["answer"], item: ActionItem): void;
  edit(id: string, note: string): void;
  send(id: string, note: string): void;
  drop(id: string): void;
};

/** Yes closes the ticket as Done, Not yet asks what is missing. */
export function AnswerButtons({ item, answer, on }: { item: ActionItem; answer?: TicketAnswerState; on: AnswerHandlers }) {
  const title = actionDisplayTitle(item);
  return (
    <span className="board-answer" role="group" aria-label={`Is ${item.ref || title} done?`}>
      <RowButton disabled={answer?.busy || answer?.refused} aria-label={`Yes, close ${title} as Done`} onClick={(event) => {
        lightsEdge(event.currentTarget.closest("[data-ticket]"));
        on.say("yes", item);
      }}>
        <Check aria-hidden="true" />Yes
      </RowButton>
      <RowButton kind="quiet" disabled={answer?.busy} aria-expanded={answer?.answer === "not-yet"} aria-label={`Not yet, send ${title} back`}
        onClick={() => answer?.answer === "not-yet" ? on.drop(item.id) : on.say("not-yet", item)}>Not yet</RowButton>
    </span>
  );
}

/** What is missing, in the person's words; it goes into the ticket and to its owner. */
export function AnswerNote({ item, answer, on }: { item: ActionItem; answer: TicketAnswerState; on: AnswerHandlers }) {
  const { note } = answer;
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => { field.current?.focus({ preventScroll: true }); }, []);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (note.trim() && !answer.busy) on.send(item.id, note);
  };
  return (
    <form className="board-answer-note" aria-label={`What is missing in ${item.ref || actionDisplayTitle(item)}`} onSubmit={submit}
      onKeyDown={event => { if (event.key === "Escape" && !answer.busy) { event.preventDefault(); event.stopPropagation(); on.drop(item.id); } }}>
      <Input ref={field} aria-label="What is missing" placeholder="What is missing?" autoComplete="off" maxLength={MAX_TICKET_CLOSE_NOTE_CHARS}
        value={note} disabled={answer.busy} onChange={event => on.edit(item.id, event.target.value)} />
      <RowButton type="submit" disabled={!note.trim() || answer.busy}>Send back</RowButton>
      <RowButton kind="quiet" disabled={answer.busy} onClick={() => on.drop(item.id)}>Cancel</RowButton>
    </form>
  );
}

/** One ticket on one line and a small one under it: what it is and what was last said about it. */
export const TicketLine = memo(function TicketLine({
  item, now, signals, discussions, selected, groupedByStatus, parent, projectName, trackName, level = 0, pick,
  onOpen, onMove, onCloseTicket, onReopenTicket, onMoveToIdeas, answer, on,
}: RowProps & { answer?: TicketAnswerState; on?: AnswerHandlers }) {
  // What only comes up under the pointer or the keyboard is drawn from then on: a long list has hundreds of rows.
  // A row that merely scrolls past under a resting pointer is not pointed at.
  const [near, setNear] = useState(false);
  const approach = () => setNear(true);
  const title = actionDisplayTitle(item);
  const kind = itemKind(item);
  const stage = libraryStageLabel(item);
  const needs = signals.needsYou(item);
  const yes = waitsForYes(item, needs);
  const talk = discussions.get(item.id);
  const due = ticketDue(item, now);
  const said = plainUpdate(item);
  const place = [projectName, trackName].filter(Boolean).join(" · ");
  const stays = `${stage} for ${formatAge(timeInStatusMs(item, now))}`;
  const blocked = isBlocked(item);
  const why = blocked ? blockedTitle(item.blockedByRefs, item.egregoreProjectId) : null;
  const more = [title, updateLine(item), place, why, stays, signals.stale(item) ? "no news for long" : "", taskType(item), boardTags(item).join(", ")].filter(Boolean).join("\n");
  return (
    <TicketPresenter variant="row" className="board-line" role="button" tabIndex={0} selected={selected}
      aria-label={`Open ${item.ref ? `${item.ref} ` : ""}${title}`}
      data-ticket={item.id} data-kind={kind} data-level={level || undefined} data-picking={pick ? "" : undefined}
      data-grouped={groupedByStatus || undefined} {...ticketRowOpening(item, onOpen, pick?.onToggle)}
      onPointerMove={approach} onFocus={approach}>
      <span className="board-line-stage">
        {pick ? <input type="checkbox" className="lens-board-pick" aria-label={`Pick ${item.ref ? `${item.ref} ` : ""}${title}`} checked={pick.checked} onChange={pick.onToggle} />
          : groupedByStatus && !near ? null : onMove ? <ActionStatusChip ring cardTitle={title} status={item.status} scope={item.egregoreProjectId} target={item.id}
            onChange={(next, intent) => onMove(item, next, intent)} />
          : <StatusRing status={item.status} scope={item.egregoreProjectId} />}
      </span>
      <span className="board-line-words" title={more}>
        <b>{title}</b>
        <small>
          {answer?.error ? <span role="alert" data-tone="bad">{answer.error}</span> : <>
            <ParentCrumb parent={parent} onOpen={onOpen} />
            <JiraChip sync={item.jira} compact />
            {due ? <span className="board-line-due" data-late={due.late || undefined}>{due.label}</span> : null}
            <span>{said ?? [place, formatRelativeTime(item.updatedAt)].filter(Boolean).join(" · ")}</span>
          </>}
          {!groupedByStatus && !countsInMetrics(item) ? <UncountedTag /> : null}
        </small>
      </span>
      {on && yes && !pick ? <AnswerButtons item={item} answer={answer} on={on} /> : null}
      <span className="board-line-marks">
        {blocked && kind !== "waiting" ? <span className="board-line-blocked" role="img" aria-label={why!} title={why!}><Ban aria-hidden="true" /></span> : null}
        {needs && !yes ? <span className="board-line-you" title={talk?.waitingOnYou ? `${talk.from ?? "An agent"} asked you` : "It is with you"}>You</span> : null}
        {talk?.open ? <Talk taskId={item.id} discussion={talk} /> : null}
      </span>
      <span className="board-line-priority">
        {item.priority === "urgent" ? <em>Urgent</em>
          : item.priority !== "none" ? <span role="img" title={`${PRIORITY_LABEL[item.priority]} priority`} aria-label={`${PRIORITY_LABEL[item.priority]} priority`}><PriorityGlyph priority={item.priority} /></span> : null}
      </span>
      <span className="board-line-faces"><Owner item={item} reviewing={kind === "review"} /></span>
      <span className="board-line-ref">{item.ref ?? ""}</span>
      {near && onCloseTicket && onReopenTicket ? <BoardRowMenu item={item} onCloseTicket={onCloseTicket} onReopenTicket={onReopenTicket} onMoveToIdeas={onMoveToIdeas} /> : null}
      {on && answer?.answer === "not-yet" ? <AnswerNote item={item} answer={answer} on={on} /> : null}
    </TicketPresenter>
  );
});
