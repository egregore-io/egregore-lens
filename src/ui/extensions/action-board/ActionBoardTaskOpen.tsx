// The read view of an open task: the one presentation every surface that
// opens a task draws (the Overview panel's rows and cards, the project tab's
// List rows and Board cards, the detail companion and a task's own tab).
// Top to bottom: the path to its parents (only when it stands on its own),
// one meta line (status, type, priority, owner, age, Edit), the description,
// acceptance criteria and subtasks when present. The discussion follows it
// in `ActionDetail`. A subtask is a ticket like any other: it opens in place
// as the same card, and its own subtasks open in turn.
import { BarFill } from "@/ui/design/motion/Rolls";
import { isImeComposing } from "@/ui/design/utils/composerKeys";
import { useShownHere } from "@/ui/workbench/frame/shownHere";
import { agentFaceSeed } from "@/lib/ticketOwnerDisplay";
import { useContext, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import {
  ArrowUpRight, Bug, Check, ChevronDown, ChevronRight, Clock, CornerLeftUp, Pencil, Plus, Sparkles, Tag, TrendingUp, Wrench,
  type LucideIcon,
} from "lucide-react";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, IconButton, Identicon, Input,
} from "@/ui/design/primitives";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import { AuthoredMarkdown, loadAuthoredMarkdown, MentionField, PeekFor, type CommentMentionControl, type MentionFieldHandle } from "@/ui/extensions/host";
import {
  PRIORITY_LABEL, actionDisplayTitle, criteriaLines, storyProgress, taskType,
  type ActionItem, type ActionStatus,
} from "./actionBoardModel";
import { boardIntentCurrent, captureBoardIntent, isDone, itemKind, type BoardIntent } from "./actionBoardColumns";
import { ActionStatusChip, type TicketLifecycleChoice, Pill, PriorityGlyph, StatusRing } from "./ActionBoardShared";
import { usePhoneBoard } from "./usePhoneBoard";
import { ActionItemBlockedChip } from "./ActionBoardBlockedMark";
import { useSurfaceHeader } from "@/ui/workbench/frame/surfaceHeader";
import { TicketFrameControls, shownTicket, ticketHeaderDeclaration } from "./actionBoardTicketHeader";
import { linkActivation } from "@/ui/design/utils/linkActivation";
import { openLinkedTicketPopup } from "./actionBoardTicketOpen";
import "./action-board.css";
import "./action-board-mobile.css";
import "./ticketPage.css";
import "./TicketStoryStrip.css";
import "./ticketConversation.css";
import { authoredLineBreaks } from "./taskDescriptionText";
import { TicketOwnerNamesSource, useTicketOwnerDisplay } from "./ticketOwnerNames";
import { backendRefusalText } from "./actionBoardStore";
import { said } from "@/lib/boardWord";

/** Subtasks shown before "Show more". */
export const SUBTASKS_SHOWN = 6;
/** Subtasks shown before "Show more" in a Board card (the mock-up's pick: four). */
export const CARD_SUBTASKS_SHOWN = 4;
/** The deepest card that opens in place when a task can open in a tab of its own instead. */
export const NESTED_DEPTH_CAP = 2;

const TYPE_MARK: Record<string, { Icon: LucideIcon; label: string }> = {
  bug: { Icon: Bug, label: "Bug" },
  feature: { Icon: Sparkles, label: "Feature" },
  improvement: { Icon: TrendingUp, label: "Improvement" },
  chore: { Icon: Wrench, label: "Chore" },
};

function typeMark(item: Pick<ActionItem, "labels">) {
  const type = taskType(item);
  if (!type) return null;
  return TYPE_MARK[type] ?? { Icon: Tag, label: type.charAt(0).toUpperCase() + type.slice(1) };
}

/** A ticket's type as a glyph; its word is the hover text (closed rows, cards, subtask rows). */
export function TaskTypeGlyph({ item }: { item: Pick<ActionItem, "labels"> }) {
  const mark = typeMark(item);
  if (!mark) return null;
  return (
    <span className="lens-task-type" role="img" title={mark.label} aria-label={mark.label}>
      <mark.Icon aria-hidden="true" className="lens-project-action-glyph" />
    </span>
  );
}

/** A ticket's owner as its avatar, or a dashed ring when nobody owns it. */
export function TaskOwnerMark({
  id,
  name: explicitName,
  projectId = null,
}: {
  id: string;
  name?: string;
  projectId?: string | null;
}) {
  const { name: resolvedName } = useTicketOwnerDisplay()(projectId, id);
  const name = explicitName || resolvedName;
  return id
    ? <Identicon seed={agentFaceSeed(name, id)} className="lens-task-owner-mark" />
    : <span className="lens-task-owner-mark lens-task-owner-none" aria-hidden="true" />;
}

/**
 * A task's owner as its avatar that peeks at the owner (subtask rows, related tickets): the
 * name through the owner resolver; an unknown agent's id only on hover.
 */
export function TaskOwnerPeek({ id, projectId, role }: { id: string; projectId: string | null; role: string }) {
  const owner = useTicketOwnerDisplay()(projectId, id);
  return (
    <PeekFor openOnClick person={{ name: owner.unknown ? id : owner.name, role, projectId }}>
      <span className="lens-task-owner-peek" title={owner.title}><TaskOwnerMark id={id} name={owner.name} projectId={projectId} /></span>
    </PeekFor>
  );
}

export type TaskOwnerPersonChoice = {
  id: string;
  label: string;
  jiraLinked?: boolean;
  avatarUrl?: string;
};

export type TaskOwnerControl = {
  /** Who the task can be given to (the project's linked agents): the exact id stored, the name shown. */
  candidates: readonly { id: string; label: string }[];
  /** Local operator entry for the "You" section. */
  you?: TaskOwnerPersonChoice;
  /** People stored with the project for the "People" section. */
  people?: readonly TaskOwnerPersonChoice[];
  /** True when the project is wired to a Jira project (so unlinked people show "not in Jira"). */
  jiraConnected?: boolean;
  busy: boolean;
  /** "" removes the owner. */
  assign(id: string): void;
};

/** Status, type, priority, owner, age and Edit, on one line that wraps as a whole. */
export function TaskMetaLine({
  item, status, busy, editBusy, dirty, owner, showStatus = true, onStatusChange, onMoveToIdeas, onEdit, onOpenOwn, editActions, lifecycleAction, lifecycle, metadata,
}: {
  item: ActionItem;
  /** The status shown (the stored one). */
  status: ActionStatus;
  busy: boolean;
  /** Edit waits only for a status change in flight. */
  editBusy: boolean;
  dirty: boolean;
  /** A Board card's face already carries its status control, in its status's column. */
  showStatus?: boolean;
  /** Absent: the owner is shown and cannot be changed here. */
  owner?: TaskOwnerControl | null;
  onStatusChange: (status: ActionStatus, opened: BoardIntent) => void;
  /** Move to Ideas from the status menu, with that menu's opening intent. Absent: not offered. */
  onMoveToIdeas?: ((opened: BoardIntent) => void) | null;
  onEdit: () => void;
  /** A nested card: open it in a tab of its own. */
  onOpenOwn?: (() => void) | null;
  /** Editing in place: Save, Cancel and More fields stand where Edit was. */
  editActions?: ReactNode;
  /** Operator-only Close / Reopen control. */
  lifecycleAction?: ReactNode;
  lifecycle?: TicketLifecycleChoice;
  metadata?: ReactNode;
}) {
  const type = typeMark(item);
  const ownerId = item.assignee.id;
  const phoneDetail = usePhoneBoard() && metadata != null;
  // r2.1: an agent owner is stored by its exact id and shown by its name, through
  // the one owner resolver; an unknown agent's id only on hover.
  const shownOwner = useTicketOwnerDisplay()(item.egregoreProjectId, ownerId);
  const ownerName = shownOwner.name;
  const ownerFace = (
    <>
      <TaskOwnerMark id={ownerId} name={ownerName} projectId={item.egregoreProjectId} />
      <span className={ownerId ? "lens-task-chip-name" : "lens-task-chip-name lens-task-quiet"}>{ownerName || "No owner"}</span>
    </>
  );
  const ownerTitle = ownerId ? `Owner: ${shownOwner.title}` : "No owner";
  const hasOwnerChoices = Boolean(owner && (owner.candidates.length > 0 || (owner.people?.length ?? 0) > 0 || Boolean(ownerId)));
  const ownerChoices = owner && !owner.busy && !busy && hasOwnerChoices ? (
    <>
      {(owner.people ?? []).map((person) => {
        const selected = person.id === ownerId;
        return (
          <DropdownMenuItem
            key={person.id}
            onSelect={() => { if (!selected) owner.assign(person.id); }}
            className="lens-owner-menu-item"
            data-selected={selected ? "" : undefined}
          >
            <Identicon seed={person.label} className="lens-task-owner-mark" />
            <span className="lens-owner-menu-label">{person.label}</span>
            {selected && <Check aria-hidden="true" size={14} className="lens-owner-menu-check" />}
          </DropdownMenuItem>
        );
      })}
      {owner.candidates.map((choice) => {
        const selected = choice.id === ownerId;
        return (
          <DropdownMenuItem
            key={choice.id}
            onSelect={() => { if (!selected) owner.assign(choice.id); }}
            className="lens-owner-menu-item"
            data-selected={selected ? "" : undefined}
          >
            <Identicon seed={agentFaceSeed(choice.label, choice.id)} className="lens-task-owner-mark" />
            <span className="lens-owner-menu-label">{choice.label}</span>
            {selected && <Check aria-hidden="true" size={14} className="lens-owner-menu-check" />}
          </DropdownMenuItem>
        );
      })}
      {ownerId ? <DropdownMenuItem onSelect={() => owner.assign("")}>No owner</DropdownMenuItem> : null}
    </>
  ) : undefined;
  const ownerPicker = owner && hasOwnerChoices ? (
    <DropdownMenu>
      {/* The owner menu keeps its click; hovering it peeks at the owner (Operator: every chip peeks). */}
      <PeekFor anchor="inline" {...(ownerId ? { person: { name: shownOwner.unknown ? ownerId : ownerName, role: said(item.egregoreProjectId, "Owner of this ticket"), projectId: item.egregoreProjectId || null } } : {})}>
        <DropdownMenuTrigger asChild>
          <button type="button" className="lens-task-chip lens-task-chip-action" disabled={owner.busy || busy}
            title={ownerTitle} aria-label={`Change owner: ${ownerName || "none"}`}>
            {ownerFace}
            <ChevronDown aria-hidden="true" className="lens-project-action-glyph lens-task-quiet" />
          </button>
        </DropdownMenuTrigger>
      </PeekFor>
      <DropdownMenuContent align="start">
        <div className="lens-task-menu-head" role="presentation">Assign to</div>
        {ownerChoices}
      </DropdownMenuContent>
    </DropdownMenu>
  ) : (
    <PeekFor openOnClick {...(ownerId ? { person: { name: shownOwner.unknown ? ownerId : ownerName, role: said(item.egregoreProjectId, "Owner of this ticket"), projectId: item.egregoreProjectId || null } } : {})}>
      <span className="lens-task-chip" title={ownerTitle}>{ownerFace}</span>
    </PeekFor>
  );
  const frame = useContext(TicketFrameControls);
  const age = formatRelativeTime(item.updatedAt);
  const ageTitle = `Updated ${age} · created ${formatRelativeTime(item.createdAt)}`;
  useShownHere(frame?.taskId === item.id ? shownTicket(item) : null);
  const framed = useSurfaceHeader(frame?.taskId === item.id ? ticketHeaderDeclaration({
    task: item,
    popOut: frame.popOut,
    keepOpen: frame.keepOpen,
    goToActionBoard: frame.goToActionBoard,
    dock: frame.dock,
    onEdit,
    editDisabled: editBusy || editActions ? "Editing unavailable" : undefined,
    ownerPicker,
    ownerChoices,
    ownerLabel: ownerName,
    age: { label: age, title: ageTitle },
  }) : null);
  const field = (label: string, value: ReactNode) => phoneDetail
    ? <div className="lens-board-mobile-field"><span>{label}</span>{value}</div>
    : value;
  return (
    <div className="lens-task-meta" role="group" aria-label={said(item.egregoreProjectId, "Ticket details")}>
      <TicketOwnerNamesSource projectIds={[item.egregoreProjectId]} />
      {showStatus ? field("Status",
        <ActionStatusChip lifecycle={lifecycle} status={status} scope={item.egregoreProjectId} target={item.id} disabled={busy} onChange={onStatusChange} onMoveToIdeas={onMoveToIdeas} ring />
      ) : null}
      <ActionItemBlockedChip item={item} />
      {type && !metadata ? (
        <span className="lens-task-chip" title={`Type: ${type.label}`}>
          <type.Icon aria-hidden="true" className="lens-project-action-glyph" />
          <span className="lens-task-chip-word">{type.label}</span>
        </span>
      ) : null}
      {!framed && phoneDetail && field("Assignee", ownerPicker)}
      {!framed && field("Priority", <span className="lens-task-chip" title={`${PRIORITY_LABEL[item.priority]} priority`}>
        <PriorityGlyph priority={item.priority} />
        <span className="lens-task-chip-word">{PRIORITY_LABEL[item.priority]}</span>
      </span>)}
      {!framed && !phoneDetail && ownerPicker}
      {metadata}
      <span className="lens-task-meta-tail">
        {!framed && <span className="lens-task-chip" title={ageTitle}>
          <Clock aria-hidden="true" className="lens-project-action-glyph" />
          {age}
        </span>}
        {metadata && lifecycleAction ? <details className="ticket-more">
          <summary aria-label={said(item.egregoreProjectId, "More ticket actions")}>•••</summary>{lifecycleAction}
        </details> : lifecycleAction}
        {dirty ? <Pill tone="amber">Unsaved</Pill> : null}
        {onOpenOwn ? (
          <IconButton className="lens-task-icon" title="Open in its own tab" aria-label="Open in its own tab" size="icon-xs" variant="ghost" onClick={onOpenOwn}>
            <ArrowUpRight className="lens-board-rail-heading-glyph" />
          </IconButton>
        ) : null}
        {!framed && (editActions ?? (
          <IconButton className="lens-task-icon lens-board-detail-edit" title="Edit" aria-label="Edit" size="icon-xs" variant="ghost" disabled={editBusy} onClick={onEdit}>
            <Pencil className="lens-board-rail-heading-glyph" />
          </IconButton>
        ))}
      </span>
    </div>
  );
}

/** What draws a ticket's text is fetched with the ticket, so the text is not drawn twice. */
export const ticketTextReady: Promise<unknown> = loadAuthoredMarkdown().catch(() => undefined);

/**
 * The description as written, in the chat's Markdown renderer: labels in
 * bold, lists, paragraphs, code, short headings, quotes and links, with its
 * references (T-n, D-n, paths, addresses) as links. Raw HTML shows as text
 * and no image loads. Every authored line is its own paragraph, so a
 * description with no Markdown reads as it always did.
 */
export function TaskDescription({ text }: { text: string }) {
  if (!text.trim()) return null;
  return (
    <div className="lens-board-detail-description lens-task-text">
      <AuthoredMarkdown content={authoredLineBreaks(text)} relativeLinksAsText />
    </div>
  );
}

function SectionHead({ label, children }: { label: string; children?: ReactNode }) {
  return (
    <div className="lens-task-section-head">
      <span className="lens-task-section-label">{label}</span>
      {children}
    </div>
  );
}

/** The card's own acceptance criteria field, as a checklist. Read-only: the field is edited in the form. */
export function TaskCriteria({ text, label = "Acceptance" }: { text: string; label?: string }) {
  const lines = criteriaLines(text);
  if (!lines.length) return null;
  const met = lines.filter((line) => line.done).length;
  return (
    <section className="lens-task-section">
      <SectionHead label={label}>
        {met ? <span className="lens-task-count">{met}/{lines.length}</span> : null}
      </SectionHead>
      <ul className="lens-task-criteria" aria-label="Acceptance criteria">
        {lines.map((line, index) => (
          <li key={index} data-done={line.done ? "true" : "false"}>{line.text}</li>
        ))}
      </ul>
    </section>
  );
}

/** The tickets above a task that stands on its own, root first: each opens. */
export function TaskPath({ path, onOpen, progress = null, position = null }: {
  path: readonly ActionItem[];
  onOpen: (item: ActionItem) => void;
  /** The story's own subtasks done out of total, at the end of the line (the mock-up, screen 10). */
  progress?: { done: number; total: number } | null;
  /**
   * This ticket's place among its story's subtasks ('s story strip, C-120):
   * the line reads "Subtask of <story>" and ends with "2 of 5".
   */
  position?: { index: number; total: number } | null;
}) {
  if (!path.length) return null;
  const story = path.at(-1)!;
  return (
    <nav className="lens-task-path" aria-label="Parent tasks" data-strip={position ? "story" : undefined}>
      <CornerLeftUp aria-hidden="true" className="lens-project-action-glyph" />
      {position ? <span className="lens-task-path-lead">Subtask of</span> : null}
      {path.map((item) => {
        const title = actionDisplayTitle(item);
        const step = (
          <button key={item.id} type="button" className="lens-task-path-step" title={item.ref ? undefined : title}
            aria-label={`Open ${item.ref ? `${item.ref} ` : ""}${title}`} {...linkActivation((alternate, from) => {
              if (alternate && openLinkedTicketPopup(item, from)) return;
              onOpen(item);
            })}>
            {item.ref ? <span className="lens-task-ref">{item.ref}</span> : null}
            <span className="lens-task-path-title">{title}</span>
          </button>
        );
        // The parent story peeks on hover (its click still opens it here).
        return item.ref ? <PeekFor key={item.id} ticket={item.ref}>{step}</PeekFor> : step;
      })}
      {progress ? (
        <span className="lens-task-path-progress" title={`${progress.done} of ${progress.total} subtasks done`}>
          <StatusRing status={progress.done === progress.total ? "done" : "todo"} />
          {progress.done}/{progress.total}
        </span>
      ) : null}
      {position ? (
        <span className="lens-task-path-position"
          title={`Subtask ${position.index} of ${position.total} of ${story.ref ?? actionDisplayTitle(story)}`}>
          {position.index} of {position.total}
        </span>
      ) : null}
    </nav>
  );
}

/**
 * A task's subtasks, shown with the card: status, number, title, type and
 * owner, under their progress. Work in hand comes first; finished ones fold
 * into one line; past `SUBTASKS_SHOWN` the rest is one click away. A row
 * opens its ticket in place as a full card (`renderOpen`), one at a time,
 * unless the card is already `NESTED_DEPTH_CAP` deep and the ticket can open
 * in a tab of its own (`onOpenOwn`).
 */
export function TaskSubtasks({
  story, subtasks, depth, renderOpen, onOpenOwn, shownCount = SUBTASKS_SHOWN, onAdd, compact,
}: {
  story: ActionItem;
  subtasks: readonly ActionItem[];
  depth: number;
  renderOpen: (item: ActionItem) => ReactNode;
  /** Open a ticket on its own, when the workbench has task tabs; else null. */
  onOpenOwn: ((item: ActionItem) => void) | null;
  /** How many show before "Show N more" (four in a Board card). */
  shownCount?: number;
  /** Full ticket pages start with a progress disclosure. Cards stay expanded. */
  compact?: boolean;
  /**
   * Add a subtask (the quiet + at the end of the head), with the intent taken
   * when + was pressed (its visit, project and story); absent where the board
   * cannot add one (a subtask of a subtask).
   */
  onAdd?: ((title: string, intent: BoardIntent) => Promise<void>) | null;
}) {
  const [openId, setOpenId] = useState<string | null>(null);
  // The field carries the intent taken when it OPENED; shown only while that visit stands.
  const [addingWith, setAddingWith] = useState<BoardIntent | null>(null);
  const [addError, setAddError] = useState<string | null>(null);
  const adding = Boolean(addingWith && boardIntentCurrent(addingWith) && addingWith.scope === (story.egregoreProjectId || ""));
  const addBtnRef = useRef<HTMLButtonElement>(null);
  const submit = (event: KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(event)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setAddingWith(null);
      window.setTimeout(() => addBtnRef.current?.focus(), 0);
      return;
    }
    if (event.key !== "Enter" || !onAdd || !addingWith) return;
    const field = event.currentTarget;
    const title = field.value.trim();
    if (!title) return;
    setAddError(null);
    onAdd(title, addingWith).then(
      () => setAddingWith(null),
      (error: unknown) => setAddError(`Not added: ${backendRefusalText(error)}`),
    );
  };
  const [all, setAll] = useState(false);
  const [finished, setFinished] = useState(false);
  const progress = storyProgress(subtasks) ?? (compact && onAdd ? { done: 0, total: 0, allDropped: false } : null);
  if (!progress) return compact ? <div className="ticket-subtasks">Subtasks · 0</div> : null;
  const live = subtasks.filter((item) => !isDone(item) && itemKind(item) !== "dropped");
  const closed = subtasks.filter((item) => !live.includes(item));
  // The open ticket stays listed whatever is folded.
  const keep = (item: ActionItem) => item.id === openId;
  const shownLive = all ? live : live.filter((item, index) => index < shownCount || keep(item));
  const shown = [...shownLive, ...(finished ? closed : closed.filter(keep))];
  const hidden = live.length - shownLive.length;
  const name = story.ref || actionDisplayTitle(story);
  const content = (
    <section className="lens-task-section">
      <TicketOwnerNamesSource projectIds={shown.map((item) => item.egregoreProjectId)} />
      <SectionHead label="Subtasks">
        <span
          className="lens-board-story-bar lens-task-progress"
          role="progressbar"
          aria-label={`Subtasks of ${name} done`}
          aria-valuemin={0}
          aria-valuemax={progress.total}
          aria-valuenow={progress.done}
        >
          <BarFill percent={progress.total ? (progress.done / progress.total) * 100 : 0} />
        </span>
        <span className="lens-task-count">{progress.allDropped ? "All dropped" : `${progress.done}/${progress.total}`}</span>
        {onAdd ? (
          <IconButton ref={addBtnRef} className="lens-task-icon lens-task-section-add" title="Add subtask" aria-label={`Add subtask to ${name}`}
            size="icon-xs" variant="ghost"
            onClick={() => {
              setAddError(null);
              setAddingWith(captureBoardIntent(story.egregoreProjectId || "", story.id));
            }}>
            <Plus className="lens-board-rail-heading-glyph" />
          </IconButton>
        ) : null}
      </SectionHead>
      {adding ? (
        <Input autoFocus aria-label="Subtask title" placeholder="Subtask title" className="lens-task-subtask-field"
          onKeyDown={submit} onBlur={() => { if (!addError) setAddingWith(null); }} />
      ) : null}
      {addError ? <p className="lens-board-detail-error" role="alert">{addError}</p> : null}
      {shown.length > 0 ? (
        <ul className="lens-task-subtasks" aria-label={`Subtasks of ${name}`}>
          {shown.map((item) => {
            const title = actionDisplayTitle(item);
            const open = item.id === openId;
            const own = !open && depth >= NESTED_DEPTH_CAP && onOpenOwn && item.ref ? onOpenOwn : null;
            return (
              <li key={item.id} className="lens-task-subtask" data-open={open ? "true" : undefined}>
                <button
                  type="button"
                  className="lens-task-subtask-row"
                  title={title}
                  aria-label={`${open ? "Close" : "Open"} ${title}`}
                  aria-expanded={own ? undefined : open}
                  {...linkActivation((alternate, from) => {
                    if (alternate && openLinkedTicketPopup(item, from)) return;
                    if (own) own(item);
                    else setOpenId(open ? null : item.id);
                  })}
                >
                  <StatusRing status={item.status} scope={item.egregoreProjectId} />
                  {item.ref ? <PeekFor ticket={item.ref}><span className="lens-task-ref">{item.ref}</span></PeekFor> : null}
                  <span className="lens-task-subtask-title">{title}</span>
                  {open ? null : (
                    <>
                      <TaskTypeGlyph item={item} />
                      {!item.assignee.id && <TaskOwnerMark id="" />}
                    </>
                  )}
                </button>
                {!open && item.assignee.id ? (
                  <TaskOwnerPeek id={item.assignee.id} projectId={item.egregoreProjectId || null} role="Owner of this subtask" />
                ) : null}
                {open ? renderOpen(item) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
      {hidden > 0 ? (
        <button type="button" className="lens-task-more" aria-label={`Show ${hidden} more ${hidden === 1 ? "subtask" : "subtasks"}`} onClick={() => setAll(true)}>
          <ChevronDown aria-hidden="true" className="lens-project-action-glyph" />
          Show {hidden} more
        </button>
      ) : null}
      {closed.length && !finished ? (
        <button type="button" className="lens-task-more" aria-label={`Show ${closed.length} finished ${closed.length === 1 ? "subtask" : "subtasks"}`} onClick={() => setFinished(true)}>
          <StatusRing status="done" />
          {closed.length} done
          <ChevronRight aria-hidden="true" className="lens-project-action-glyph" />
        </button>
      ) : null}
    </section>
  );
  if (!compact) return content;
  return <details key={story.id} className="ticket-subtasks">
    <summary>Subtasks · {!subtasks.length ? "0" : progress.allDropped ? "All dropped" : `${progress.done}/${progress.total}`}
      <ChevronRight aria-hidden="true" className="lens-project-action-glyph" />
    </summary>
    {content}
  </details>;
}

/**
 * Long text in a tight place (a Board card, a nested subtask), cut after six
 * lines with "Show all" (the task card mock-up, notes.md "Narrow and wide").
 * It wraps what it cuts and never changes how that is drawn.
 */
export function TaskCut({ cut, children }: { cut: boolean; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const [long, setLong] = useState(false);
  const [all, setAll] = useState(false);
  const clamped = cut && !all;
  useEffect(() => {
    const node = box.current;
    if (!node || !clamped) return;
    const measure = () => setLong(node.scrollHeight > node.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [clamped, children]);
  if (!cut) return <>{children}</>;
  return (
    <div className="lens-task-cut-wrap">
      <div ref={box} className="lens-task-cut" data-cut={clamped ? "true" : undefined} data-long={clamped && long ? "true" : undefined}>
        {children}
      </div>
      {clamped && long ? (
        <button type="button" className="lens-task-show-all" onClick={() => setAll(true)}>Show all</button>
      ) : null}
    </div>
  );
}

/** Editing in place: Enter in a line, Ctrl+Enter or Ctrl+S saves; Escape cancels. */
function editKeys(onSave: () => void, onCancel: () => void, line: boolean) {
  return (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onCancel();
      return;
    }
    const mod = event.ctrlKey || event.metaKey;
    if ((mod && (event.key === "s" || event.key === "S" || event.key === "Enter")) || (line && event.key === "Enter")) {
      event.preventDefault();
      onSave();
    }
  };
}

/** The title, editable where it stands while the card is edited in place. */
export function TaskTitleField({ value, onChange, onSave, onCancel, autoFocus }: {
  value: string;
  onChange: (value: string) => void;
  onSave: () => void;
  onCancel: () => void;
  autoFocus?: boolean;
}) {
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (autoFocus) field.current?.focus({ preventScroll: true });
  }, [autoFocus]);
  return (
    <Input
      ref={field}
      className="lens-task-title-field"
      aria-label="Title"
      placeholder="Title"
      value={value}
      onChange={(event) => onChange(event.target.value)}
      onKeyDown={editKeys(onSave, onCancel, true)}
    />
  );
}

/** A text field of the card (description, acceptance criteria), edited where it is drawn, as raw text. */
export function TaskTextField({ label, placeholder, value, line = false, autoFocus, className = "lens-task-text-field", control, onChange, onSave, onCancel }: {
  /** One line of text that wraps: Enter ends it. */
  line?: boolean;
  autoFocus?: boolean;
  className?: string;
  label: string;
  placeholder: string;
  value: string;
  control?: CommentMentionControl | null;
  onChange: (value: string) => void;
  onSave: () => void;
  onCancel: () => void;
}) {
  const field = useRef<MentionFieldHandle>(null);
  useEffect(() => {
    if (autoFocus) field.current?.element?.focus({ preventScroll: true });
  }, [autoFocus]);
  return (
    <MentionField
      ref={field}
      className={className}
      label={label}
      placeholder={placeholder}
      value={value}
      control={control}
      rows={line ? 1 : 2}
      autoGrow={false}
      showStatus={false}
      onChange={(next) => onChange(line ? next.replace(/\s*\n\s*/g, " ") : next)}
      onKeyDown={editKeys(onSave, onCancel, line)}
    />
  );
}
