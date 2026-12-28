import { agentFaceSeed } from "@/lib/ticketOwnerDisplay";
import { useRef, useState, type ReactNode } from "react";
import { ChevronDown, ChevronUp, X } from "lucide-react";
import {
  Button, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger, Identicon, OperatorFace,
} from "@/ui/design/primitives";
import { useOperatorProfile } from "@/ui/extensions/host";
import { PRIORITY_LABEL, statusLabel, type ActionItem, type ActionPriority, type ActionStatus } from "./actionBoardModel";
import { boardIntentCurrent, captureBoardIntent, columnsFor, useActionColumnsRevision, type BoardIntent } from "./actionBoardColumns";
import { isPersonAssignee } from "./actionBoardListModel";
import { PriorityGlyph, StatusRing } from "./ActionBoardShared";
import { TaskOwnerMark, type TaskOwnerControl } from "./ActionBoardTaskOpen";
import { canPlan } from "./manualMove";
import { useTicketLifecycle, useTodoPlace } from "./TicketLifecycle";

export type TicketClosing = {
  closed: boolean;
  busy: boolean;
  /** Opens the words that go with closing it one way or the other. */
  close: (outcome: "done" | "abandoned") => void;
  reopen: () => void;
};

type Lifecycle = NonNullable<ReturnType<typeof useTicketLifecycle>>;

function TodoPlace({ item, move, busy }: { item: ActionItem; move: NonNullable<Lifecycle["move"]>; busy: boolean }) {
  const place = useTodoPlace(item, move);
  return place && <>
    <DropdownMenuItem disabled={busy || !place.earlier} onSelect={() => place.earlier?.()}><ChevronUp aria-hidden="true" size={14} />Earlier in To do</DropdownMenuItem>
    <DropdownMenuItem disabled={busy || !place.later} onSelect={() => place.later?.()}><ChevronDown aria-hidden="true" size={14} />Later in To do</DropdownMenuItem>
  </>;
}

/** The status as a word; pressed, it offers what can be done with the ticket now. */
export function TicketStatusMenu({ item, busy, lifecycle, closing, onStatus, onPromote, held = false }: {
  item: ActionItem;
  /** Something stands in its way. */
  held?: boolean;
  busy: boolean;
  lifecycle: Lifecycle | null;
  closing: TicketClosing | null;
  onStatus: (status: ActionStatus, opened: BoardIntent) => void;
  /** Takes an idea onto the board. */
  onPromote?: () => void;
}) {
  useActionColumnsRevision();
  const scope = item.egregoreProjectId || "";
  // Taken when the menu opens and held: a choice made after the board moved on is refused, not sent elsewhere.
  const [opened, setOpened] = useState<(BoardIntent & { status: ActionStatus }) | null>(null);
  // Closing opens a panel with a field of its own: only once the menu has let go of the focus.
  const toPanel = useRef<(() => void) | null>(null);
  const current = opened !== null && opened.status === item.status && opened.target === item.id && boardIntentCurrent(opened, scope);
  const word = item.idea ? "Idea" : statusLabel(item.status, item);
  const plans = item.idea ? [] : columnsFor(scope).columns.filter((column) => canPlan(item.status, column.id, scope));
  return <DropdownMenu onOpenChange={(open) => setOpened(open ? { ...captureBoardIntent(scope, item.id), status: item.status } : null)}>
    <DropdownMenuTrigger asChild>
      <button type="button" className="ticket-standing-word" data-strong="" disabled={busy} aria-label={`Change status: ${word}`}>
        <StatusRing status={held ? "blocked" : item.idea ? "todo" : item.status} scope={scope} />{word}
      </button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="start" className="ticket-menu" onCloseAutoFocus={(event) => {
      const run = toPanel.current;
      if (!run) return;
      event.preventDefault();
      toPanel.current = null;
      run();
    }}>
      {plans.map((column) => <DropdownMenuItem key={column.id} onSelect={() => { if (opened) onStatus(column.id, opened); }}>
        <StatusRing status={column.id} scope={scope} />{column.name}
      </DropdownMenuItem>)}
      {item.idea && onPromote ? <DropdownMenuItem disabled={!current} onSelect={onPromote}><StatusRing status="todo" scope={scope} />Move to To do</DropdownMenuItem> : null}
      {lifecycle?.move ? <TodoPlace item={item} move={lifecycle.move} busy={lifecycle.busy} /> : null}
      {lifecycle?.run ? <DropdownMenuItem disabled={lifecycle.busy || !current} onSelect={() => { if (!lifecycle.blocked) lifecycle.run?.(); }}
        data-disabled={lifecycle.blocked ? "" : undefined} title={lifecycle.blocked ?? undefined}>
        <StatusRing status="in_progress" />{lifecycle.word}{lifecycle.blocked ? <small>{lifecycle.blocked}</small> : null}
      </DropdownMenuItem> : null}
      {closing && (plans.length || lifecycle) ? <DropdownMenuSeparator /> : null}
      {closing ? closing.closed
        ? <DropdownMenuItem disabled={closing.busy || !current} onSelect={closing.reopen}><StatusRing status="in_progress" />Reopen</DropdownMenuItem>
        : <>
          <DropdownMenuItem disabled={closing.busy || !current} onSelect={() => { toPanel.current = () => closing.close("done"); }}><StatusRing status="done" />Close as done…</DropdownMenuItem>
          <DropdownMenuItem disabled={closing.busy || !current} onSelect={() => { toPanel.current = () => closing.close("abandoned"); }}><X aria-hidden="true" size={14} />Give it up…</DropdownMenuItem>
        </> : null}
      <DropdownMenuLabel className="ticket-menu-note">In progress and In review follow the work itself.</DropdownMenuLabel>
    </DropdownMenuContent>
  </DropdownMenu>;
}

export function TicketOwnerMenu({ item, name, owner, onOther }: {
  item: ActionItem;
  /** Whose it is, in words; empty for nobody. */
  name: string;
  owner: TaskOwnerControl | null;
  /** Asks for a name that is not on the list. */
  onOther?: () => void;
}) {
  const face = <>{name ? <TaskOwnerMark id={item.assignee.id} /> : null}{name || "Nobody"}</>;
  if (!owner && !onOther) return <span className="ticket-standing-word" data-none={name ? undefined : ""}>{face}</span>;
  return <DropdownMenu>
    <DropdownMenuTrigger asChild>
      <button type="button" className="ticket-standing-word" data-none={name ? undefined : ""} disabled={owner?.busy} aria-label={`Change owner: ${name || "nobody"}`}>{face}</button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="start">
      {owner?.candidates.map((choice) => <DropdownMenuItem key={choice.id} onSelect={() => owner.assign(choice.id)}>
        <Identicon seed={agentFaceSeed(choice.label, choice.id)} className="lens-task-owner-mark" />{choice.label}
      </DropdownMenuItem>)}
      {onOther ? <DropdownMenuItem onSelect={onOther}>Someone else…</DropdownMenuItem> : null}
      {owner && item.assignee.id ? <><DropdownMenuSeparator /><DropdownMenuItem onSelect={() => owner.assign("")}><X aria-hidden="true" size={14} />Nobody</DropdownMenuItem></> : null}
    </DropdownMenuContent>
  </DropdownMenu>;
}

/** Who is asked to review the ticket: an agent of its project, or the person. */
export function TicketReviewerMenu({ item, name, candidates, onAsk }: {
  item: ActionItem;
  name: string;
  candidates: TaskOwnerControl["candidates"];
  /** Absent: it is only read. "" asks nobody. */
  onAsk?: (id: string) => void;
}) {
  const asked = item.activeReview?.reviewerId ?? "";
  const { snapshot: operatorProfileSnap } = useOperatorProfile();
  const operatorProfile = operatorProfileSnap.connected ? operatorProfileSnap.profile : null;
  const personName = operatorProfile?.name || "You";
  const shownName = isPersonAssignee(asked) && operatorProfile?.name ? operatorProfile.name : name;
  const face = <>{isPersonAssignee(asked) ? (operatorProfile ? <OperatorFace avatar={operatorProfile.avatar} identityId={operatorProfile.id} name={operatorProfile.name} size={16} className="lens-task-owner-mark" /> : <Identicon seed="You" className="lens-task-owner-mark" />) : asked ? <TaskOwnerMark id={asked} /> : null}{shownName || "Nobody is asked yet"}</>;
  if (!onAsk) return <span className="ticket-standing-word" data-none={asked ? undefined : ""}>{face}</span>;
  const choices = [{ id: "you", label: personName }, ...candidates.filter(({ id }) => id !== item.assignee.id && !isPersonAssignee(id))];
  return <DropdownMenu>
    <DropdownMenuTrigger asChild>
      <button type="button" className="ticket-standing-word" data-none={asked ? undefined : ""} aria-label={`Change who reviews it: ${shownName || "nobody is asked yet"}`}>{face}</button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="start">
      {choices.map((choice) => <DropdownMenuItem key={choice.id} onSelect={() => onAsk(choice.id)}>
        <Identicon seed={agentFaceSeed(choice.label, choice.id)} className="lens-task-owner-mark" />{choice.label}
      </DropdownMenuItem>)}
      {asked ? <><DropdownMenuSeparator /><DropdownMenuItem onSelect={() => onAsk("")}><X aria-hidden="true" size={14} />Nobody</DropdownMenuItem></> : null}
    </DropdownMenuContent>
  </DropdownMenu>;
}

export function TicketPriorityMenu({ item, onChange }: { item: ActionItem; onChange?: (priority: ActionPriority) => void }) {
  const face = <><PriorityGlyph priority={item.priority} />{PRIORITY_LABEL[item.priority]}</>;
  if (!onChange) return <span className="ticket-standing-word">{face}</span>;
  return <DropdownMenu>
    <DropdownMenuTrigger asChild>
      <button type="button" className="ticket-standing-word" aria-label={`Change priority: ${PRIORITY_LABEL[item.priority]}`}>{face}</button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="start">
      {(Object.keys(PRIORITY_LABEL) as ActionPriority[]).map((priority) => <DropdownMenuItem key={priority} onSelect={() => onChange(priority)}>
        <PriorityGlyph priority={priority} />{PRIORITY_LABEL[priority]}
      </DropdownMenuItem>)}
    </DropdownMenuContent>
  </DropdownMenu>;
}

/** Start or go on with a ticket that waits. Pressed when it cannot be, it says why. */
export function TicketStart({ item, lifecycle, onRefused }: { item: ActionItem; lifecycle: Lifecycle | null; onRefused: (why: string) => void }) {
  if (!lifecycle?.run || item.status === "in_progress" || lifecycle.other) return null;
  const { run, blocked, busy, word } = lifecycle;
  return <Button size="sm" variant="primary" className="ticket-key" disabled={busy} data-blocked={blocked ? "" : undefined} title={blocked ?? undefined}
    onClick={() => { if (blocked) onRefused(blocked); else run(); }}>{word}</Button>;
}

export function TicketStrip({ tone = "calm", role = "status", face, children, actions }: {
  tone?: "calm" | "stop"; role?: "status" | "alert"; face?: ReactNode; children: ReactNode; actions?: ReactNode;
}) {
  return <div className="ticket-strip" data-tone={tone} role={role}>{face}<span>{children}</span>{actions}</div>;
}
