import { agentFaceSeed } from "@/lib/ticketOwnerDisplay";
import { useMemo, useRef, useState, type ReactNode } from "react";
import { Check, ChevronDown, ChevronUp, Search, X } from "lucide-react";
import {
  Input, Button, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger, Identicon, OperatorFace,
} from "@/ui/design/primitives";
import { useOperatorProfile } from "@/ui/extensions/host";
import { PRIORITY_LABEL, statusLabel, type ActionItem, type ActionPriority, type ActionStatus } from "./actionBoardModel";
import { boardIntentCurrent, captureBoardIntent, columnsFor, useActionColumnsRevision, type BoardIntent } from "./actionBoardColumns";
import { isPersonAssignee } from "./actionBoardListModel";
import { PriorityGlyph, StatusRing } from "./ActionBoardShared";
import { TaskOwnerMark, type TaskOwnerControl } from "./ActionBoardTaskOpen";
import { jiraCall, resolveJiraDoor, type JiraBoardDoor } from "./jira/jiraBoard";
import { readExternalAssignee } from "./jira/readJiraLink";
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

export function TicketOwnerMenu({ item, name, owner, onOther, jiraDoor }: {
  item: ActionItem;
  /** Whose it is, in words; empty for nobody. */
  name: string;
  owner: TaskOwnerControl | null;
  /** Asks for a name that is not on the list. */
  onOther?: () => void;
  /** Optional explicit Jira door (for linking an unknown Jira assignee in tests/mockups). */
  jiraDoor?: JiraBoardDoor;
}) {
  const { snapshot: operatorProfileSnap } = useOperatorProfile();
  const operatorProfile = operatorProfileSnap.connected ? operatorProfileSnap.profile : null;
  const personName = operatorProfile?.name?.trim() || "You";
  const [search, setSearch] = useState("");
  const [linkBusy, setLinkBusy] = useState(false);
  const [linkError, setLinkError] = useState<string | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  const externalAssignee = !item.assignee.id ? readExternalAssignee(item) : null;
  const isYouAssigned = isPersonAssignee(item.assignee.id);
  const shownName = isYouAssigned && operatorProfile?.name ? operatorProfile.name : name;
  const jiraConnected = owner?.jiraConnected === true;

  const youChoice = useMemo(() => {
    const base = owner?.you ?? { id: "you", label: personName, jiraLinked: false };
    return { ...base, id: "you", label: personName };
  }, [owner?.you, personName]);

  const needle = search.trim().toLowerCase();
  const showYou = !needle || youChoice.label.toLowerCase().includes(needle) || "you".includes(needle);
  const peopleChoices = useMemo(
    () =>
      (owner?.people ?? [])
        .filter((p) => !isPersonAssignee(p.id))
        .filter((p) => !needle || p.label.toLowerCase().includes(needle)),
    [owner?.people, needle],
  );
  const agentChoices = useMemo(
    () =>
      (owner?.candidates ?? [])
        .filter((a) => !isPersonAssignee(a.id))
        .filter((a) => !needle || a.label.toLowerCase().includes(needle)),
    [owner?.candidates, needle],
  );
  const assignedPerson = useMemo(
    () => (owner?.people ?? []).find((p) => p.id === item.assignee.id) ?? null,
    [owner?.people, item.assignee.id],
  );

  const hasMatches = showYou || peopleChoices.length > 0 || agentChoices.length > 0;
  const showSearch = Boolean(owner && (owner.candidates.length + (owner.people?.length ?? 0) + 1 >= 1));

  const resolvedDoor = resolveJiraDoor(jiraDoor);
  const projectId = item.egregoreProjectId || "";
  const unlinkedPeople = (owner?.people ?? []).filter((p) => !p.jiraLinked);
  const canLinkYou = owner?.you ? !owner.you.jiraLinked : true;

  async function linkExternal(target: { personId?: string; personName?: string }) {
    if (!externalAssignee || !projectId || !resolvedDoor?.jiraLinkPerson || linkBusy) return;
    setLinkBusy(true);
    setLinkError(null);
    const answer = await jiraCall(
      () =>
        resolvedDoor.jiraLinkPerson!({
          projectId,
          ...(target.personId ? { personId: target.personId } : {}),
          ...(target.personName ? { personName: target.personName } : {}),
          jiraAccountId: externalAssignee.accountId,
          jiraDisplayName: externalAssignee.displayName,
          ...(externalAssignee.avatarUrl ? { jiraAvatarUrl: externalAssignee.avatarUrl } : {}),
        }),
      () => true,
      "Jira can't be reached right now.",
    );
    setLinkBusy(false);
    if (!answer.ok) {
      setLinkError(/already linked/i.test(answer.error) ? answer.error : "Jira can't be reached right now.");
    }
  }

  const face = isYouAssigned ? (
    <>
      {operatorProfile ? (
        <OperatorFace avatar={operatorProfile.avatar} identityId={operatorProfile.id} name={personName} size={16} className="lens-task-owner-mark" />
      ) : (
        <Identicon seed={personName} className="lens-task-owner-mark" />
      )}
      {shownName}
    </>
  ) : externalAssignee ? (
    <>
      {externalAssignee.avatarUrl ? (
        <img src={externalAssignee.avatarUrl} alt="" className="lens-task-owner-mark" referrerPolicy="no-referrer" />
      ) : (
        <Identicon seed={externalAssignee.displayName} className="lens-task-owner-mark" />
      )}
      <span>{externalAssignee.displayName}</span>
      <span className="lens-owner-from-jira">from Jira</span>
    </>
  ) : (
    <>
      {shownName ? (
        assignedPerson?.avatarUrl ? (
          <img src={assignedPerson.avatarUrl} alt="" className="lens-task-owner-mark" referrerPolicy="no-referrer" />
        ) : (
          <TaskOwnerMark id={item.assignee.id} name={assignedPerson?.label || shownName} projectId={item.egregoreProjectId} />
        )
      ) : null}
      {shownName || "Nobody"}
    </>
  );

  const externalLinkControl = externalAssignee && projectId && resolvedDoor?.jiraLinkPerson ? (
    <DropdownMenu onOpenChange={(open) => { if (open) setLinkError(null); }}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className="lens-owner-link-btn"
          disabled={linkBusy}
          aria-label={`Link ${externalAssignee.displayName} from Jira`}
        >
          Link
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="lens-owner-menu">
        <DropdownMenuLabel className="lens-owner-menu-heading">Link {externalAssignee.displayName}</DropdownMenuLabel>
        <DropdownMenuItem
          disabled={linkBusy}
          onSelect={() => void linkExternal({ personName: externalAssignee.displayName })}
        >
          <Identicon seed={externalAssignee.displayName} className="lens-task-owner-mark" />
          Add {externalAssignee.displayName} to project
        </DropdownMenuItem>
        {canLinkYou && (
          <DropdownMenuItem
            disabled={linkBusy}
            onSelect={() => void linkExternal({ personId: "you" })}
          >
            {operatorProfile ? (
              <OperatorFace avatar={operatorProfile.avatar} identityId={operatorProfile.id} name={personName} size={16} className="lens-task-owner-mark" />
            ) : (
              <Identicon seed={personName} className="lens-task-owner-mark" />
            )}
            Link to {personName} (You)
          </DropdownMenuItem>
        )}
        {unlinkedPeople.map((person) => (
          <DropdownMenuItem
            key={person.id}
            disabled={linkBusy}
            onSelect={() => void linkExternal({ personId: person.id })}
          >
            <Identicon seed={person.label} className="lens-task-owner-mark" />
            Link to {person.label}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  ) : null;

  const externalLinkError = linkError ? (
    <span className="lens-owner-link-error" role="alert">{linkError}</span>
  ) : null;

  if (!owner && !onOther) {
    return (
      <span className="lens-owner-word-wrap">
        <span className="ticket-standing-word" data-none={shownName || externalAssignee ? undefined : ""}>{face}</span>
        {externalLinkControl}
        {externalLinkError}
      </span>
    );
  }

  return (
    <span className="lens-owner-word-wrap">
      <DropdownMenu onOpenChange={(open) => { if (!open) setSearch(""); }}>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            className="ticket-standing-word"
            data-none={shownName || externalAssignee ? undefined : ""}
            disabled={owner?.busy}
            aria-label={`Change owner: ${shownName || externalAssignee?.displayName || "nobody"}`}
          >
            {face}
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="lens-owner-menu">
          {showSearch && (
            <div className="lens-owner-menu-search" onKeyDown={(e) => e.stopPropagation()}>
              <Search aria-hidden="true" size={13} className="lens-owner-menu-search-icon" />
              <Input bare
                ref={searchRef}
                type="search"
                aria-label="Search owner"
                placeholder="Search people and agents…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                onClick={(e) => e.stopPropagation()}
                onKeyDown={(e) => e.stopPropagation()}
              />
            </div>
          )}
          {showYou && (
            <>
              <DropdownMenuLabel className="lens-owner-menu-heading">You</DropdownMenuLabel>
              <DropdownMenuItem
                onSelect={() => { if (!isYouAssigned) owner?.assign("you"); }}
                className="lens-owner-menu-item"
                data-selected={isYouAssigned ? "" : undefined}
              >
                {operatorProfile ? (
                  <OperatorFace avatar={operatorProfile.avatar} identityId={operatorProfile.id} name={personName} size={16} className="lens-task-owner-mark" />
                ) : (
                  <Identicon seed={personName} className="lens-task-owner-mark" />
                )}
                <span className="lens-owner-menu-label">{youChoice.label}</span>
                {jiraConnected && !youChoice.jiraLinked && <span className="lens-owner-menu-note">not in Jira</span>}
                {isYouAssigned && <Check aria-hidden="true" size={14} className="lens-owner-menu-check" />}
              </DropdownMenuItem>
            </>
          )}
          {peopleChoices.length > 0 && (
            <>
              {showYou && <DropdownMenuSeparator />}
              <DropdownMenuLabel className="lens-owner-menu-heading">People</DropdownMenuLabel>
              {peopleChoices.map((person) => {
                const selected = person.id === item.assignee.id;
                return (
                  <DropdownMenuItem
                    key={person.id}
                    onSelect={() => { if (!selected) owner?.assign(person.id); }}
                    className="lens-owner-menu-item"
                    data-selected={selected ? "" : undefined}
                  >
                    {person.avatarUrl ? (
                      <img src={person.avatarUrl} alt="" className="lens-task-owner-mark" referrerPolicy="no-referrer" />
                    ) : (
                      <Identicon seed={person.label} className="lens-task-owner-mark" />
                    )}
                    <span className="lens-owner-menu-label">{person.label}</span>
                    {jiraConnected && !person.jiraLinked && <span className="lens-owner-menu-note">not in Jira</span>}
                    {selected && <Check aria-hidden="true" size={14} className="lens-owner-menu-check" />}
                  </DropdownMenuItem>
                );
              })}
            </>
          )}
          {agentChoices.length > 0 && (
            <>
              {(showYou || peopleChoices.length > 0) && <DropdownMenuSeparator />}
              <DropdownMenuLabel className="lens-owner-menu-heading">Agents</DropdownMenuLabel>
              {agentChoices.map((choice) => {
                const selected = choice.id === item.assignee.id;
                return (
                  <DropdownMenuItem
                    key={choice.id}
                    onSelect={() => { if (!selected) owner?.assign(choice.id); }}
                    className="lens-owner-menu-item"
                    data-selected={selected ? "" : undefined}
                  >
                    <Identicon seed={agentFaceSeed(choice.label, choice.id)} className="lens-task-owner-mark" />
                    <span className="lens-owner-menu-label">{choice.label}</span>
                    {selected && <Check aria-hidden="true" size={14} className="lens-owner-menu-check" />}
                  </DropdownMenuItem>
                );
              })}
            </>
          )}
          {!hasMatches && needle && (
            <div className="lens-owner-menu-empty">No matches</div>
          )}
          {onOther ? (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={onOther}>Someone else…</DropdownMenuItem>
            </>
          ) : null}
          {owner && item.assignee.id ? (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => owner.assign("")}>
                <X aria-hidden="true" size={14} />Nobody
              </DropdownMenuItem>
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
      {externalLinkControl}
      {externalLinkError}
    </span>
  );
}

/** Who is asked to review the ticket (or will review it before review): an agent of its project, or the person. */
export function TicketReviewerMenu({ item, name, candidates, onAsk, planned = false }: {
  item: ActionItem;
  name: string;
  candidates: TaskOwnerControl["candidates"];
  /** Absent: it is only read. "" asks nobody (or clears the ticket's override when planned). */
  onAsk?: (id: string) => void;
  /** True before review: renders "<Name> will review it". */
  planned?: boolean;
}) {
  const asked = (planned ? item.plannedReviewerId : item.activeReview?.reviewerId) ?? "";
  const canClear = Boolean(asked) && (!planned || item.plannedReviewerSource === "ticket");
  const { snapshot: operatorProfileSnap } = useOperatorProfile();
  const operatorProfile = operatorProfileSnap.connected ? operatorProfileSnap.profile : null;
  const personName = operatorProfile?.name || "You";
  const shownName = isPersonAssignee(asked) && operatorProfile?.name ? operatorProfile.name : name;
  const face = <>{isPersonAssignee(asked) ? (operatorProfile ? <OperatorFace avatar={operatorProfile.avatar} identityId={operatorProfile.id} name={operatorProfile.name} size={16} className="lens-task-owner-mark" /> : <Identicon seed="You" className="lens-task-owner-mark" />) : asked ? <TaskOwnerMark id={asked} /> : null}{planned ? (shownName ? shownName + " will review it" : "No reviewer") : shownName || "Nobody is asked yet"}</>;
  if (!onAsk) return <span className="ticket-standing-word" data-none={asked ? undefined : ""}>{face}</span>;
  const choices = [{ id: "you", label: personName }, ...candidates.filter(({ id }) => id !== item.assignee.id && !isPersonAssignee(id))];
  return <DropdownMenu>
    <DropdownMenuTrigger asChild>
      <button type="button" className="ticket-standing-word" data-none={asked ? undefined : ""} aria-label={planned ? `Change who will review it: ${shownName || "nobody"}` : `Change who reviews it: ${shownName || "nobody is asked yet"}`}>{face}</button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="start">
      {choices.map((choice) => <DropdownMenuItem key={choice.id} onSelect={() => onAsk(choice.id)}>
        <Identicon seed={agentFaceSeed(choice.label, choice.id)} className="lens-task-owner-mark" />{choice.label}
      </DropdownMenuItem>)}
      {canClear ? <><DropdownMenuSeparator /><DropdownMenuItem onSelect={() => onAsk("")}><X aria-hidden="true" size={14} />{planned ? "Project default" : "Nobody"}</DropdownMenuItem></> : null}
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
