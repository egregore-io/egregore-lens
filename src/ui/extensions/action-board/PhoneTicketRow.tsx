import { useEffect, useState } from "react";
import { usePhonePreview } from "@/lib/phoneHistory";
import { lensRuntimeVisit } from "@/runtime";
import { ArrowRight, CheckCircle2, ClipboardList, Lightbulb, RotateCcw } from "lucide-react";
import { PhoneRow } from "@/ui/design/patterns/phone";
import { PhoneSheet } from "@/ui/design/primitives/PhoneSheet";
import { usePhonePeekGesture } from "@/ui/design/utils/phonePeek";
import { isTicketClosed, useWholeTicket } from "@/ui/extensions/host";
import { actionDisplayTitle, addDays, normalizeActionItem, statusLabel, toDateKey, type ActionItem, type ActionStatus } from "./actionBoardModel";
import { captureBoardIntent, columnsFor, isDone, useActionColumnsRevision, type BoardIntent } from "./actionBoardColumns";
import { hasHold, isBlocked, possiblyStuck, subtaskProgress } from "./actionBoardListModel";
import { libraryStageLabel, stageWords } from "./boardLibraryModel";
import { Owner } from "./ActionBoardList";
import { StatusRing } from "./ActionBoardShared";
import { readExternalAssignee } from "./jira/readJiraLink";
import { canPlan } from "./manualMove";
import { descriptionPreviewText } from "./taskDescriptionText";
import { TicketLifecycle } from "./TicketLifecycle";
import "./action-board-mobile.css";
import { said } from "@/lib/boardWord";

/** A stage within a sentence. A name somebody gave with capitals of its own keeps them. */
function stageInline(stage: string) {
  return stage.slice(1) === stage.slice(1).toLowerCase() ? stage.charAt(0).toLowerCase() + stage.slice(1) : stage;
}

function dueInline(item: ActionItem) {
  if (!item.dueDate || isDone(item)) return "";
  const today = new Date();
  if (item.dueDate < toDateKey(today)) return "overdue";
  if (item.dueDate === toDateKey(today)) return "due today";
  return item.dueDate === toDateKey(addDays(today, 1)) ? "due tomorrow" : "";
}

/** The line under a ticket's name: its number and stage, and only then what somebody has to know. */
function ticketLine(item: ActionItem, more: readonly (string | false | null | undefined)[] = []) {
  return [item.ref, stageInline(libraryStageLabel(item)), hasHold(item) && "held", possiblyStuck(item) && "possibly stuck", dueInline(item), ...more]
    .filter(Boolean).join(", ");
}

function TicketText({ item }: { item: ActionItem }) {
  const { state, ticket } = useWholeTicket(item, normalizeActionItem);
  const text = state === "loading" ? "Loading the text…" : state === "failed" ? "The text could not be loaded."
    : ticket?.description?.trim() ? descriptionPreviewText(ticket.description.slice(0, 800)).slice(0, 400) : "";
  return text ? <p className="lens-phone-ticket-text">{text}</p> : null;
}

/** One ticket on the phone. A tap shows it, a second one opens it, a hold says what can be done with it. */
export function PhoneTicketRow({ item, subtasks, waiting, place, selected, pick, onOpen, onMove, onCloseTicket, onReopenTicket, onMoveToIdeas }: {
  item: ActionItem;
  subtasks?: readonly ActionItem[];
  /** It waits for the person who looks. */
  waiting?: boolean;
  /** The project, where a list holds more than one. */
  place?: string;
  selected?: boolean;
  /** While tickets are picked, a tap picks. */
  pick?: { checked: boolean; onToggle(): void };
  onOpen(from: HTMLElement): void;
  onMove?(item: ActionItem, status: ActionStatus, intent: BoardIntent): void;
  onCloseTicket?(item: ActionItem, invoker?: HTMLElement | null): void;
  onReopenTicket?(item: ActionItem): void;
  onMoveToIdeas?(item: ActionItem): void;
}) {
  useActionColumnsRevision();
  const [visit, setVisit] = useState<{ menu: boolean; from: HTMLElement; intent: BoardIntent } | null>(null);
  const scope = item.egregoreProjectId || "";
  const target = JSON.stringify(["ticket-row", lensRuntimeVisit(), scope, item.id]);
  useEffect(() => { setVisit(null); }, [target]);
  const close = () => setVisit(null);
  const show = (menu: boolean) => (from: HTMLElement) => setVisit({ menu, from, intent: captureBoardIntent(scope, item.id) });
  const { gesture, sheetGesture } = usePhonePeekGesture({
    enabled: !pick, open: visit?.menu === false, dismiss: close, peek: show(false), go: onOpen, menu: show(true),
  });
  usePhonePreview(!!visit, close);

  const title = actionDisplayTitle(item);
  const ring = <StatusRing status={isBlocked(item) ? "blocked" : item.status} scope={scope} />;
  const done = subtasks && subtaskProgress(subtasks);
  const act = (run: () => void) => () => { close(); run(); };
  const menu = visit?.menu && <>
    {item.status === "in_progress" && <TicketLifecycle item={item} />}
    <button type="button" className="lens-phone-sheet-action" onClick={act(() => onOpen(visit.from))}>
      <ClipboardList aria-hidden="true" size={20} /> Open
    </button>
    {onMove && columnsFor(scope).columns.filter(column => canPlan(item.status, column.id, scope)).map(column => (
      <button key={column.id} type="button" className="lens-phone-sheet-action" onClick={act(() => onMove(item, column.id, visit.intent))}>
        <ArrowRight aria-hidden="true" size={20} /> Move to {stageWords(column.name)}
      </button>
    ))}
    {onMoveToIdeas && (
      <button type="button" className="lens-phone-sheet-action" onClick={act(() => onMoveToIdeas(item))}>
        <Lightbulb aria-hidden="true" size={20} /> Move to Ideas
      </button>
    )}
    {onCloseTicket && onReopenTicket && (isTicketClosed(item) ? (
      <button type="button" className="lens-phone-sheet-action" onClick={act(() => onReopenTicket(item))}>
        <RotateCcw aria-hidden="true" size={20} /> Reopen
      </button>
    ) : (
      <button type="button" className="lens-phone-sheet-action" onClick={act(() => onCloseTicket(item, visit.from))}>
        <CheckCircle2 aria-hidden="true" size={20} /> Close…
      </button>
    ))}
  </>;
  return <>
    <PhoneRow
      {...gesture}
      className="lens-phone-ticket"
      lines={2}
      data-ticket={item.id}
      data-selected={selected || undefined}
      data-waiting={waiting || undefined}
      lead={pick
        ? <input type="checkbox" aria-label={`Pick ${title}`} checked={pick.checked} onChange={pick.onToggle} />
        : ring}
      title={title}
      line={ticketLine(item, [waiting && "waits for you", done && `${done.done} of ${done.total} done`])}
      end={(item.assignee.id || item.activeReview?.reviewerId || readExternalAssignee(item)) && <Owner item={item} reviewing={item.status === "in_review"} />}
      onPress={({ currentTarget }) => pick ? pick.onToggle() : onOpen(currentTarget)}
    />
    {visit && (
      <PhoneSheet
        sheetGesture={sheetGesture}
        label={title}
        subtitle={[item.ref, menu ? null : stageInline(stageWords(statusLabel(item.status, item))), menu ? null : place].filter(Boolean).join(", ") || said(scope, "Ticket")}
        mark={ring}
        onClose={close}
        foot={menu ? undefined : (
          <button type="button" className="lens-phone-sheet-primary" onClick={act(() => onOpen(visit.from))}>Open</button>
        )}
      >
        {menu || <TicketText item={item} />}
      </PhoneSheet>
    )}
  </>;
}
