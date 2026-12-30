import { libraryStageLabel } from "./boardLibraryModel";
import { QuickAddButton, QuickAddForm, type QuickCreate } from "./ActionBoardCreation";
import { BoardColumnsViewport, globalDropTarget, isTerminalColumn, statusColumns } from "./BoardColumnsViewport";
import { AddColumn, ColumnMenu, ColumnRename, DeleteColumnPanel, RekindColumnPanel, useColumnAdminState } from "./BoardColumnAdmin";
import { StorySubtasks } from "./BoardStoryParts";
import { backendRefusalText } from "./actionBoardStore";
import { BoardGestureRefused, NO_DONE_COLUMN, captureBoardIntent, columnsFor, doneColumnOf, itemKind, isDone, itemScope, reportBoardGesture, useActionColumns, useActionColumnScopes, useActionColumnsRevision, type BoardIntent } from "./actionBoardColumns";
import { Fragment, memo, useCallback, useMemo, useRef, useState, type DragEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import {
  ChevronDown,
  ChevronRight,
  CalendarDays,
  Circle,
  ClipboardList,
  Link2,
  Plus,
} from "lucide-react";
import {
  Button,
} from "@/ui/design/primitives";
import { ClickableRow, SectionHeaderCount } from "@/ui/design/patterns";
import { cn } from "@/lib/utils";
import { isGenericLocalActor, isOpaqueSessionId } from "@/lib/humanLabels";
import { useTicketOwnerDisplay } from "./ticketOwnerNames";
import {
  SOURCE_LABEL,
  PRIORITY_LABEL,
  statusLabel,
  actionDisplayTitle,
  addDays,
  storyCards,
  taskType,
  subtasksByStory,
  toDateKey,
  waitingOnLabel,
  type ActionItem,
  type ActionStatus,
} from "./actionBoardModel";
import { ProjectReferenceScope, flushExtensionStorage, TaskDiscussionMark, useOpenTaskTabOptional, type ProjectMeta } from "@/ui/extensions/host";
import {
  CopyAlias,
  StatusRing,
  statusDotClass,
  statusStage,
} from "./ActionBoardShared";

import { useActionCardDrag } from "./useActionCardDrag";
import { ActionCardFace, ActionItemMeta, ActionItemSignals } from "./ActionBoardCard";
import { BoardMarks, BoardProgress } from "./BoardProgress";
import { LibraryColumns, Owner } from "./ActionBoardList";
import { TicketOwnerNamesSource } from "./ticketOwnerNames";
import { BoardTicketCard } from "./ActionBoardTicketCard";
import { JiraChip } from "./jira/JiraChip";
import { UncountedTag, useListContext } from "./ActionBoardList";
import { listComparator, listSignals, subtaskProgress, type ListSort } from "./actionBoardListModel";
import { BoardRowMenu, useBoardRowCloseHost } from "./ActionBoardRowMenu";
import type { TicketTarget } from "./actionBoardTicketOpen";
import { useActionBoardVirtualList } from "./useActionBoardVirtualList";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { usePhoneTicketRow } from "./PhoneTicketRow";
import { countedActionItems } from "./actionBoardColumns";
import "./action-board-mobile.css";
import "./boardLibraryKanban.css";
import { said, wordOf } from "@/lib/boardWord";

export function EmptyActionBoard({
  projectId,
  onCreate,
  onCreateLinear,
}: {
  projectId: string | null;
  onCreate: () => void;
  onCreateLinear: () => void;
}) {
  return (
    <div className="lens-board-empty">
      <div className="lens-board-empty-inner">
        <div className="lens-board-empty-icon-wrap">
          <ClipboardList className="lens-board-rail-heading-glyph" style={{ width: 24, height: 24 }} />
        </div>
        <h2 className="lens-board-empty-heading">{said(projectId, "No tickets yet")}</h2>
        <p className="lens-board-empty-body">
          Start with a manual item or link a Linear issue. This board is local
          and persisted, so it is ready for dogfooding now.
        </p>
        <div className="lens-board-empty-actions">
          <Button size="sm" onClick={onCreate}>
            <Plus className="lens-board-rail-heading-glyph" />
            {said(projectId, "New ticket")}
          </Button>
          <Button variant="outline" size="sm" onClick={onCreateLinear}>
            <Link2 className="lens-board-rail-heading-glyph" />
            Linear item
          </Button>
        </div>
      </div>
    </div>
  );
}

/** Only project-tab projections have an inline task disclosure. */
export type InlineTask = {
  regionId: string;
  openId: string | null;
  content: ReactNode;
};

function disclosure(item: ActionItem, inline?: InlineTask) {
  if (!inline) return undefined;
  const open = inline.openId === item.id;
  return {
    id: `${inline.regionId}-row-${item.id}`,
    "aria-label": `${open ? "Close" : "Open"} ${actionDisplayTitle(item)}`,
    "aria-expanded": open,
    "aria-controls": open ? inline.regionId : undefined,
  };
}

/**
 * A write the board starts that the store may refuse (a move to a column,
 * a subtask): the refusal is shown on the board, never swallowed, and
 * nothing is shown as done before the store answered (board split (a)).
 */
function boardAttempt(setError: (message: string | null) => void) {
  // Shown only while the gesture's intent is current: never on another visit.
  return (intent: BoardIntent, pending: void | Promise<void>) => {
    setError(null);
    reportBoardGesture(intent, Promise.resolve(pending), setError, backendRefusalText);
  };
}

/**
 * Where a row's SEMANTIC gesture goes, resolved at the click (the dispatch)
 * from the board's columns as they are NOW, never from the render (board
 * successor 6): Mark done goes to the done-kind column, Reopen
 * to the fallback column, each as it is now. A gesture whose meaning changed
 * since the row was drawn (its column became done-kind, or stopped being so)
 * is refused with its reason. `null`: no done-kind column (refused).
 * Explicit destinations (a drag, a status menu) are the person's own choice
 * of column and are not resolved here.
 */
export function semanticDestination(item: ActionItem, shownDone: boolean): ActionStatus | null | BoardGestureRefused {
  const scope = item.egregoreProjectId || "";
  if (isDone(item) !== shownDone) {
    return new BoardGestureRefused(
      shownDone
        ? said(scope, "This ticket is no longer in a done column of its board: nothing was changed.")
        : said(scope, "This ticket is already in a done column of its board: nothing was changed."),
      false,
    );
  }
  return shownDone ? columnsFor(scope).fallback_id : doneColumnOf(scope);
}

/** A move a row offers, or why there is none ("done" is the scope's done kind; none: refused). */
function moveOrRefuse(
  attempt: ReturnType<typeof boardAttempt>,
  onMove: (id: string, status: ActionStatus, intent: BoardIntent) => void | Promise<void>,
) {
  return (id: string, status: ActionStatus | null | BoardGestureRefused, intent: BoardIntent) =>
    attempt(intent, status instanceof BoardGestureRefused
      ? Promise.reject(status)
      : status === null
        ? Promise.reject(new BoardGestureRefused(NO_DONE_COLUMN, false))
        : onMove(id, status, intent));
}

// Linear-style triage list: grouped by STATUS (workflow position), one line
// per action, icon-coded priority and status, full-row hover. Date pressure
// shows as the due cell, not as the grouping axis.
// Folded List sections and Board columns, per board, in this browser only:
// a convenience, never needed for the view to draw (storage may be absent).
const FOLDED_GROUPS_KEY = "lens.action-board.list-folded.v1";
const FOLDED_COLUMNS_KEY = "lens.action-board.board-folded.v1";

/** Every board's folds as stored under `key`, or an empty record when the value is missing, corrupt or not a plain object. */
function readAllFolded(key: string): Record<string, unknown> {
  try {
    const all: unknown = JSON.parse(window.localStorage.getItem(key) ?? "{}");
    if (typeof all !== "object" || all === null || Array.isArray(all)) return Object.create(null);
    return Object.assign(Object.create(null), all) as Record<string, unknown>;
  } catch {
    return Object.create(null);
  }
}

/**
 * The person's own fold choices for a board: section or column -> folded or
 * not. One with no choice takes its default. An older stored list of folded
 * sections reads as "folded" for each.
 */
function readFoldChoices(key: string, scope: string | null): ReadonlyMap<string, boolean> {
  const all = readAllFolded(key);
  const board = scope ?? "";
  const mine = Object.hasOwn(all, board) ? all[board] : null;
  const choices = new Map<string, boolean>();
  if (Array.isArray(mine)) {
    for (const entry of mine) if (typeof entry === "string") choices.set(entry, true);
  } else if (typeof mine === "object" && mine !== null) {
    for (const [status, folded] of Object.entries(mine)) if (typeof folded === "boolean") choices.set(status, folded);
  }
  return choices;
}

/** A corrupt stored value is replaced by the first write, so the fold heals. */
function writeFoldChoices(key: string, scope: string | null, choices: ReadonlyMap<string, boolean>): void {
  const all = readAllFolded(key);
  const board = scope ?? "";
  if (choices.size === 0) delete all[board];
  else all[board] = Object.fromEntries(choices);
  try {
    window.localStorage.setItem(key, JSON.stringify(all));
  } catch {
    // Not remembered; the fold still works for this view.
    return;
  }
  // On disk at once, so a quick restart keeps it.
  flushExtensionStorage();
}

/**
 * Which sections or columns are folded on a board: the person's choice when
 * they made one (remembered per board in this browser), else the default.
 * The choices are held with the board they belong to: another board never
 * shows them, not even for the render in which the board changes.
 */
export function useFoldChoices(key: string, scope: string | null, foldedByDefault: (status: string) => boolean) {
  const [state, setState] = useState<{ scope: string | null; choices: ReadonlyMap<string, boolean> }>(() => ({
    scope,
    choices: readFoldChoices(key, scope),
  }));
  const choices = state.scope === scope ? state.choices : readFoldChoices(key, scope);
  const isFolded = (status: string) => choices.get(status) ?? foldedByDefault(status);
  // `folded`: what the person sees changes to (by default the opposite of the stored fold).
  const toggleFold = (status: string, folded = !isFolded(status)) => {
    const next = new Map(choices);
    next.set(status, folded);
    setState({ scope, choices: next });
    writeFoldChoices(key, scope, next);
  };
  return { isFolded, toggleFold };
}

export function TickTickActionList({
  flat = false,
  sort = "triage",
  singleStatus = false,
  phoneToolbar,
  inline,
  compact = false,
  items,
  projects = [],
  projectNames,
  selectedId,
  onMove,
  onSelect,
  scope = null,
  allItems,
  onCreateSubtask,
}: {
  phoneToolbar?: {
    searching: boolean;
    render: (statuses: ReactNode) => ReactNode;
    results?: (filtered: ActionItem[]) => ReactNode;
  };
  flat?: boolean;
  sort?: ListSort;
  singleStatus?: boolean;
  inline?: InlineTask;
  compact?: boolean;
  items: ActionItem[];
  projects?: ProjectMeta[];
  projectNames?: ReadonlyMap<string, string>;
  selectedId: string | null;
  /** A refusal rejects: the board says why (board split (a)). */
  onMove: (id: string, status: ActionStatus, intent: BoardIntent) => void | Promise<void>;
  onSelect: (id: string) => void;
  /** A project board's scope (its own columns), or null for the global list (built-in groups, by kind). */
  scope?: string | null;
  /** The whole board (a filtered view still hides a subtask whose story is on it). */
  allItems?: ActionItem[];
  /** Add a subtask under a top-level row. */
  onCreateSubtask?: (story: ActionItem, title: string, intent: BoardIntent) => void | Promise<void>;
}) {
  const projectColors = useMemo(
    () => new Map(projects.map((project) => [project.name, project.color || null])),
    [projects],
  );
  const whole = allItems ?? items;
  // Stories and standalone rows; a story whose subtask alone matched shows with it revealed.
  const { cards, revealed } = useMemo(
    () => (singleStatus ? { cards: items, revealed: new Set<string>() } : storyCards(items, whole)),
    [items, singleStatus, whole],
  );
  // A subtask opens in a task tab of its own when it has a ref (it has no row to open under).
  const openTask = useOpenTaskTabOptional();
  const stories = useMemo(() => subtasksByStory(whole), [whole]);
  useActionColumnScopes(scope === null ? whole.map(itemScope) : [scope]);
  const columnsRevision = useActionColumnsRevision();
  const [error, setError] = useState<string | null>(null);
  const onMoveRef = useRef(onMove);
  onMoveRef.current = onMove;
  const move = useCallback(
    (id: string, status: ActionStatus | null | BoardGestureRefused, intent: BoardIntent) =>
      moveOrRefuse(boardAttempt(setError), (targetId, nextStatus, nextIntent) =>
        onMoveRef.current(targetId, nextStatus, nextIntent),
      )(id, status, intent),
    [],
  );
  const attempt = useMemo(() => boardAttempt(setError), []);
  const rowClose = useBoardRowCloseHost({ items: whole, onError: setError });
  const ungrouped = flat && !singleStatus;
  const groups = useMemo(
    () =>
      statusColumns(cards, scope)
        // Phone Kanban is the same ranked column as desktop. Only List has a separate sort picker.
        .map((group) =>
          singleStatus || ungrouped ? group : { ...group, items: [...group.items].sort(listComparator(sort)) },
        )
        .filter((group) => group.items.length > 0),
    [cards, scope, singleStatus, ungrouped, sort, columnsRevision],
  );
  // Done sections start folded: finished work is reference, not the list to work from.
  const doneSections = useMemo(
    () => new Set(groups.filter((group) => group.items.every(isDone)).map((group) => group.status)),
    [groups],
  );
  const { isFolded, toggleFold } = useFoldChoices(FOLDED_GROUPS_KEY, scope, (status) => doneSections.has(status));
  const phone = usePhoneLayout() && !compact && !inline;
  const [phoneFilter, setPhoneFilter] = useState<{ scope: string | null; status: string } | null>(null);
  const active = (!ungrouped && phone && phoneFilter?.scope === scope
    ? groups.find(group => group.status === phoneFilter.status) : undefined) ??
    (singleStatus ? groups[0] : undefined);
  const missingPhoneFilter = !ungrouped && phone && phoneToolbar?.searching && phoneFilter?.scope === scope;
  const visibleGroups = useMemo(
    () =>
      active
        ? [active]
        : missingPhoneFilter
          ? []
          : ungrouped && groups.length
            ? [{ ...groups[0], items: [...cards].sort(listComparator(sort)) }]
            : groups,
    [active, missingPhoneFilter, ungrouped, groups, cards, sort],
  );

  type TriageGroup = (typeof groups)[number];
  type TriageVirtualEntry =
    | { kind: "group-head"; key: string; estimatePx: number; group: TriageGroup }
    | { kind: "item"; key: string; estimatePx: number; group: TriageGroup; item: ActionItem };

  const foldKey = visibleGroups.map((group) => `${group.status}:${isFolded(group.status) ? 1 : 0}`).join("|");
  const virtualEntries = useMemo<TriageVirtualEntry[]>(() => {
    const next: TriageVirtualEntry[] = [];
    for (const group of visibleGroups) {
      if (!phone && !ungrouped) next.push({ kind: "group-head", key: `head:${group.status}`, estimatePx: 34, group });
      if (phone || ungrouped || !isFolded(group.status)) {
        for (const item of group.items) {
          next.push({ kind: "item", key: `item:${item.id}`, estimatePx: phone ? 124 : projectNames ? 68 : 38, group, item });
        }
      }
    }
    return next;
  }, [visibleGroups, phone, ungrouped, projectNames, foldKey]);

  const renderGroupHead = (group: TriageGroup) => (
    <SectionHeaderCount
      as="header"
      className="lens-board-triage-head"
      leading={<StatusRing status={group.status} scope={scope ?? ""} />}
      title={group.column?.name ?? group.label ?? statusLabel(group.status)}
      titleClassName="lens-board-triage-head-label"
      count={group.items.length}
      countClassName="lens-board-triage-head-count"
      data-folded={isFolded(group.status) || undefined}
      onClick={() => toggleFold(group.status)}
    >
      <button
        type="button"
        className="lens-board-triage-fold"
        aria-expanded={!isFolded(group.status)}
        aria-label={`${isFolded(group.status) ? "Unfold" : "Fold"} ${group.column?.name ?? group.label ?? statusLabel(group.status)}`}
        onClick={(event) => {
          event.stopPropagation();
          toggleFold(group.status);
        }}
      >
        <ChevronDown aria-hidden="true" className="lens-board-triage-fold-icon" />
      </button>
    </SectionHeaderCount>
  );

  const renderItem = (item: ActionItem) => (
    <div className="lens-board-triage-item" data-open={inline?.openId === item.id ? "true" : undefined}>
      <TriageRow
        library={!!projectNames && !phone}
        disclosureProps={disclosure(item, inline)}
        item={item}
        compact={compact}
        phone={phone}
        phoneList={phone && !singleStatus}
        subtasks={stories.get(item.id)}
        projectName={projectNames?.get(item.egregoreProjectId || item.project || "")}
        projectColor={
          item.project ? (projectColors.get(item.project) ?? null) : null
        }
        selected={selectedId === item.id}
        onMove={move}
        onSelect={onSelect}
        onCloseTicket={rowClose.openClose}
        onReopenTicket={rowClose.openReopen}
        onMoveToIdeas={rowClose.moveToIdeas}
      />
      {/* The open task stays right under its row; then the story's subtasks (reveal, open, add) here in the list. */}
      {inline?.openId === item.id && inline.content}
      {/* An open task lists its own subtasks: the folded line steps aside. */}
      {singleStatus || inline?.openId === item.id ? null : <StorySubtasks
        story={item}
        subtasks={stories.get(item.id) ?? []}
        defaultOpen={revealed.has(item.id)}
        onOpen={(id) => {
          const subtask = stories.get(item.id)?.find((entry) => entry.id === id);
          if (subtask?.ref && openTask) openTask(subtask.ref);
          else onSelect(id);
        }}
        onCreate={onCreateSubtask && item.metadata?.workShape !== "general" ? (title, intent) => attempt(intent, onCreateSubtask(item, title, intent)) : undefined}
      />}
    </div>
  );

  const statuses = phone && !ungrouped && (
      <div role="group" aria-label={said(scope, "Filter tickets by status")} className="lens-board-mobile-filters">
        {!singleStatus && <button type="button" aria-pressed={!active} onClick={() => setPhoneFilter(null)}>
          All {countedActionItems(cards).length}
        </button>}
        {groups.map(group => (
          <button key={group.status} type="button" aria-pressed={active === group}
            onClick={() => setPhoneFilter({ scope, status: group.status })}>
            {group.column?.name ?? group.label ?? statusLabel(group.status)} {countedActionItems(group.items).length}
          </button>
        ))}
      </div>
    );
  if (phone && phoneToolbar?.results) {
    // Filter tickets directly, before story roll-up can hide matching children.
    const narrowed = singleStatus || phoneFilter?.scope === scope
      ? statusColumns(items, scope).find(group => group.status === active?.status)?.items ?? []
      : items;
    return <>{phoneToolbar.render(statuses)}{phoneToolbar.results(narrowed)}</>;
  }
  return (
    <>
    {phone && phoneToolbar ? phoneToolbar.render(statuses) : statuses}
    {projectNames && !phone && <LibraryColumns projectId={scope} />}
    <VirtualizedTriageRows
      virtualEntries={virtualEntries}
      visibleGroups={visibleGroups}
      phone={phone}
      ungrouped={ungrouped}
      isFolded={isFolded}
      renderGroupHead={renderGroupHead}
      renderItem={renderItem}
      headerContent={
        <>
          {phone && phoneToolbar && !visibleGroups.length && (
            <p role="status">{said(scope, phoneToolbar.searching ? "No matching tickets" : "No tickets yet")}</p>
          )}
          <TicketOwnerNamesSource projectIds={scope === null ? items.map((item) => item.egregoreProjectId) : [scope]} />
          {error ? <p className="lens-board-columns-error" role="alert">{error}</p> : null}
          {rowClose.noticeBanner}
        </>
      }
      footerContent={rowClose.dialog}
    />
    </>
  );
}

const VirtualizedTriageRows = memo(function VirtualizedTriageRows<
  TGroup extends { status: ActionStatus; items: ActionItem[] },
  TEntry extends
    | { kind: "group-head"; key: string; estimatePx: number; group: TGroup }
    | { kind: "item"; key: string; estimatePx: number; group: TGroup; item: ActionItem },
>({
  virtualEntries,
  visibleGroups,
  phone,
  ungrouped,
  isFolded,
  renderGroupHead,
  renderItem,
  headerContent,
  footerContent,
}: {
  virtualEntries: readonly TEntry[];
  visibleGroups: readonly TGroup[];
  phone: boolean;
  ungrouped: boolean;
  isFolded: (status: string) => boolean;
  renderGroupHead: (group: TGroup) => ReactNode;
  renderItem: (item: ActionItem) => ReactNode;
  headerContent: ReactNode;
  footerContent: ReactNode;
}) {
  const { containerRef, pendingProbe, virtualize, virtualizer, scrollMargin } =
    useActionBoardVirtualList(virtualEntries);
  return (
    <div ref={containerRef} data-lens-opening-pending={pendingProbe ? "" : undefined} className="lens-board-triage" data-phone-list={phone || undefined}>
      {headerContent}
      {pendingProbe ? null : virtualize ? (
        <div
          className="lens-board-triage-virtual"
          style={{
            blockSize: virtualizer.getTotalSize(),
            position: "relative",
            inlineSize: "100%",
          }}
        >
          {virtualizer.getVirtualItems().map((vRow) => {
            const entry = virtualEntries[vRow.index];
            if (!entry) return null;
            return (
              <div
                key={entry.key}
                data-index={vRow.index}
                ref={virtualizer.measureElement}
                className="lens-board-triage-group"
                data-status={entry.group.status}
                style={{
                  position: "absolute",
                  insetBlockStart: 0,
                  insetInlineStart: 0,
                  inlineSize: "100%",
                  transform: `translateY(${vRow.start - scrollMargin}px)`,
                }}
              >
                {entry.kind === "group-head" ? renderGroupHead(entry.group) : renderItem(entry.item)}
              </div>
            );
          })}
        </div>
      ) : visibleGroups.map((group) => (
        <section
          key={group.status}
          className="lens-board-triage-group"
          data-status={group.status}
        >
          {!phone && !ungrouped && renderGroupHead(group)}
          {!phone && !ungrouped && isFolded(group.status) ? null : group.items.map((item) => (
            <Fragment key={item.id}>
              {renderItem(item)}
            </Fragment>
          ))}
        </section>
      ))}
      {footerContent}
    </div>
  );
}) as <
  TGroup extends { status: ActionStatus; items: ActionItem[] },
  TEntry extends
    | { kind: "group-head"; key: string; estimatePx: number; group: TGroup }
    | { kind: "item"; key: string; estimatePx: number; group: TGroup; item: ActionItem },
>(props: {
  virtualEntries: readonly TEntry[];
  visibleGroups: readonly TGroup[];
  phone: boolean;
  ungrouped: boolean;
  isFolded: (status: string) => boolean;
  renderGroupHead: (group: TGroup) => ReactNode;
  renderItem: (item: ActionItem) => ReactNode;
  headerContent: ReactNode;
  footerContent: ReactNode;
}) => ReactNode;

/** One list row; the Projects view renders the same row. */
export const TriageRow = memo(function TriageRow({
  library = false,
  subtasks,
  disclosureProps,
  compact = false,
  phone = false,
  phoneList = false,
  item,
  onMove,
  onSelect,
  onCloseTicket,
  onReopenTicket,
  onMoveToIdeas,
  projectColor,
  projectName,
  selected,
}: {
  library?: boolean;
  disclosureProps?: ReturnType<typeof disclosure>;
  compact?: boolean;
  phone?: boolean;
  phoneList?: boolean;
  subtasks?: readonly ActionItem[];
  item: ActionItem;
  /** A refusal rejects: the board says why. A null status: no done-kind destination (refused). */
  onMove: (id: string, status: ActionStatus | null | BoardGestureRefused, intent: BoardIntent) => void | Promise<void>;
  onSelect: (id: string) => void;
  onCloseTicket?: (item: ActionItem, invoker?: HTMLElement | null) => void;
  onReopenTicket?: (item: ActionItem) => void;
  onMoveToIdeas?: (item: ActionItem) => void;
  projectColor: string | null;
  projectName?: string;
  selected: boolean;
}) {
  const ownerDisplay = useTicketOwnerDisplay();
  const rawWaitingOn = waitingOnLabel(item);
  const waitingOn = rawWaitingOn
    ? isGenericLocalActor(rawWaitingOn)
      ? "you"
      : isOpaqueSessionId(rawWaitingOn)
        ? "agent"
        : ownerDisplay(item.egregoreProjectId, rawWaitingOn).name || rawWaitingOn
    : "";
  const progress = phone && !phoneList && subtasks && subtaskProgress(subtasks);
  const done = isDone(item);
  // Follows its board's columns (a memoised row too: the outline), so "done" is current.
  useActionColumnsRevision();
  // The intent of the row as DISPLAYED (its visit, scope and ticket).
  const intent = captureBoardIntent(item.egregoreProjectId || "", item.id);
  // Its own board's columns, for the hover words only: where Reopen goes as
  // drawn. The click resolves its destination again from the columns as
  // they are then (semanticDestination), never from this render.
  const reopenTo = columnsFor(item.egregoreProjectId || "").fallback_id;
  const overdue =
    !done && Boolean(item.dueDate) && item.dueDate < toDateKey(new Date());
  const title = actionDisplayTitle(item);
  const { gesture, sheet } = usePhoneTicketRow({
    item, onCloseTicket, onReopenTicket, onMoveToIdeas,
    onOpen: () => onSelect(item.id),
  });
  const statusButton = (
    <button
      type="button"
      className="lens-board-triage-status"
      onKeyDown={(event) => event.stopPropagation()}
      title={done ? `Reopen (move to ${statusLabel(reopenTo, item)})` : "Close…"}
      disabled={!done && !onCloseTicket}
      aria-label={done ? `Reopen ${title}` : `Close ${title}…`}
      onClick={(event) => {
        event.stopPropagation();
        if (!done) onCloseTicket?.(item, event.currentTarget);
        else if (onReopenTicket) onReopenTicket(item);
        else void onMove(item.id, semanticDestination(item, true), intent);
      }}
    >
      <StatusRing status={item.status} scope={item.egregoreProjectId} />
    </button>
  );
  return (
    <>
    <ClickableRow
      {...gesture}
      {...disclosureProps}
      className={cn("lens-board-triage-row", library && "lens-abl-row")}
      data-kind={library ? itemKind(item) : undefined}
      data-status={library ? item.status : undefined}
      data-has-menu={library && onCloseTicket && onReopenTicket ? "true" : undefined}
      data-stage={statusStage(item.status, item.egregoreProjectId || "")}
      data-board-type={phone ? taskType(item)?.toLowerCase() || "ticket" : undefined}
      data-selected={selected ? "true" : "false"}
      data-done={done ? "true" : "false"}
      onPress={() => onSelect(item.id)}
    >
      {library ? <span className="lens-abl-st">
        {statusButton}<span className="abl-stage">{libraryStageLabel(item)}</span>
      </span> : statusButton}
      <span className={cn("lens-board-ref-column", library && "lens-abl-ref")}>
        {item.ref && <CopyAlias alias={item.ref} what={wordOf(item.egregoreProjectId)} />}
      </span>
      {library ? <span className="lens-abl-title">
        <span className="lens-board-triage-title lens-abl-tt" title={title}>{title}</span>
        <span className="abl-context">
          <span>{projectName || item.project || "Inbox"}</span>
          {item.linearKey && <span>{item.linearKey}</span>}
          {item.jira && <span className="lens-jira-cell"><JiraChip sync={item.jira} compact /></span>}
          {waitingOn && <span>waiting on {waitingOn}</span>}
          {item.source !== "lens" && <span>{SOURCE_LABEL[item.source]}</span>}
          {item.dueDate && <span data-overdue={overdue || undefined}>{dueLabel(item.dueDate)}</span>}
          <ActionItemSignals item={item} />
        </span>
      </span> : <span className="lens-board-triage-title" title={title}>{title}</span>}
      {phone && <>
        <span className="lens-board-mobile-head">
          <JiraChip sync={item.jira} compact />
          <span className="ab-triage-stage">{libraryStageLabel(item)}</span>
          <BoardMarks item={item} />
          {["urgent", "high"].includes(item.priority) && <span className="lens-board-mobile-priority">{PRIORITY_LABEL[item.priority]}</span>}
        </span>
        <BoardProgress item={item} compact list={phoneList} />
        <span className="lens-board-mobile-owner">
          {progress && <span>{progress.done}/{progress.total} subtasks</span>}
          <Owner item={item} reviewing={item.status === "in_review"} library={!!projectName} />
          {(projectName || item.project) && <span className="lens-board-card-project">· {projectName || item.project}</span>}
        </span>
      </>}
      {!library && !phone && !compact && (
        <>
          {item.linearKey ? (
            <span className="lens-board-triage-key">{item.linearKey}</span>
          ) : null}
          {item.jira ? <span className="lens-jira-cell"><JiraChip sync={item.jira} compact /></span> : null}
          {waitingOn ? (
            <span className="lens-board-triage-waiting">waiting on {waitingOn}</span>
          ) : null}
          {item.source !== "lens" ? (
            <span className="lens-board-triage-source">{SOURCE_LABEL[item.source]}</span>
          ) : null}
          <span className="lens-board-triage-project" title={projectName || item.project || "Inbox"}>
            <span
              className="lens-board-project-dot"
              style={{
                background: item.project
                  ? (projectColor ?? "var(--lens-accent)")
                  : "var(--lens-text-faint)",
              }}
            />
            {projectName || item.project || "Inbox"}
          </span>
          {item.dueDate && <span className="lens-board-triage-due" data-overdue={overdue ? "true" : "false"}>
            {dueLabel(item.dueDate)}
          </span>}
        </>
      )}
      {!phone && <ActionItemMeta library={library} item={item} />}
      {library && <ChevronRight className="abl-arrow" aria-hidden="true" />}
      {onCloseTicket && onReopenTicket ? (
        <BoardRowMenu item={item} onCloseTicket={onCloseTicket} onReopenTicket={onReopenTicket} onMoveToIdeas={onMoveToIdeas} />
      ) : null}
    </ClickableRow>
    {sheet}
    </>
  );
});

function dueLabel(dueDate: string): string {
  if (!dueDate) return "";
  const today = toDateKey(new Date());
  if (dueDate === today) return "today";
  if (dueDate === toDateKey(addDays(new Date(), 1))) return "tomorrow";
  const date = new Date(`${dueDate}T00:00:00`);
  if (Number.isNaN(date.getTime())) return dueDate;
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/**
 * The kanban. A project board (`scope`: a project id, or "" for tickets with
 * no project) shows that board's own columns and administers them in place;
 * the global board (`scope` null) keeps the built-in columns and places each
 * ticket by its column's kind (C37 "Columns").
 */
/** Initial cards mounted per open Kanban column before "Show more". */
export const KANBAN_COLUMN_PAGE_SIZE = 60;

export function KanbanBoard({
  inline,
  items,
  onOpenDetail,
  selectedId,
  onMove,
  onSelect,
  scope = null,
  allItems,
  onCreateSubtask,
  onOpenSubtask,
  onOpenTicket,
  projectNames,
  onQuickCreate,
}: {
  onQuickCreate?: QuickCreate;
  projectNames?: ReadonlyMap<string, string>;
  inline?: InlineTask;
  items: ActionItem[];
  /**
   * Open a ticket where the click asked (the rail; Ctrl or middle click the
   * pop-up): the card face of the list's language, outlined when open, never
   * expanded in place. Absent: the older card, opening in place.
   */
  onOpenTicket?: (id: string, target: TicketTarget, from: Element | null) => void;
  onOpenDetail: (id: string) => void;
  selectedId: string | null;
  /** A refusal rejects: the board says why (board split (a)). */
  onMove: (id: string, status: ActionStatus, intent: BoardIntent) => void | Promise<void>;
  onSelect: (id: string) => void;
  scope?: string | null;
  /** The whole board (subtasks of the cards shown); defaults to `items`. */
  allItems?: ActionItem[];
  /** Add a subtask under a top-level card. */
  onCreateSubtask?: (story: ActionItem, title: string, intent: BoardIntent) => void | Promise<void>;
  /** Open a subtask (it has no card of its own; default: `onOpenDetail`). */
  onOpenSubtask?: (id: string) => void;
}) {
  const [adding, setAdding] = useState<BoardIntent | null>(null);
  const [columnLimitsState, setColumnLimitsState] = useState<{
    scope: string | null;
    limits: Record<string, number>;
  }>({ scope, limits: {} });
  const columnLimits = columnLimitsState.scope === scope ? columnLimitsState.limits : {};
  const showMoreInColumn = (colStatus: string, currentLimit: number) => {
    setColumnLimitsState((prev) => ({
      scope,
      limits: {
        ...(prev.scope === scope ? prev.limits : {}),
        [colStatus]: currentLimit + KANBAN_COLUMN_PAGE_SIZE,
      },
    }));
  };
  const board = useActionColumns(scope ?? "", scope !== null);
  const columnsRevision = useActionColumnsRevision();
  const [error, setError] = useState<string | null>(null);
  const admin = useColumnAdminState(scope ?? "", setError);
  const attempt = useMemo(() => boardAttempt(setError), []);
  const onMoveRef = useRef(onMove);
  onMoveRef.current = onMove;
  const move = useCallback(
    (id: string, status: ActionStatus | null | BoardGestureRefused, intent: BoardIntent) =>
      moveOrRefuse(boardAttempt(setError), (targetId, nextStatus, nextIntent) =>
        onMoveRef.current(targetId, nextStatus, nextIntent),
      )(id, status, intent),
    [],
  );
  const whole = allItems ?? items;
  // A card's menu: Close… (Done or Abandon, with a note), Reopen, Move to Ideas.
  const cardClose = useBoardRowCloseHost({ items: whole, onError: setError });
  const { cards, revealed } = useMemo(
    () => (onOpenTicket ? { cards: items, revealed: new Set<string>() } : storyCards(items, whole)),
    [items, onOpenTicket, whole],
  );
  const parents = useMemo(() => new Map(whole.map(item => [item.id, item])), [whole]);
  // The columns of every board these tickets are on (a cold global board reads them too).
  useActionColumnScopes(scope === null ? whole.map(itemScope) : [scope]);
  // Unreadable columns are never presented as the built-ins: no administration, and a notice.
  const editable = board.state !== "unavailable";
  const stories = useMemo(() => subtasksByStory(whole), [whole]);
  const listCtx = useListContext(scope);
  const signals = useMemo(() => listSignals(listCtx), [listCtx]);
  // A subtask has no card: it opens in a task tab of its own (never replacing the board).
  const openTask = useOpenTaskTabOptional();
  const handleDropMove = useCallback((item: ActionItem, status: ActionStatus, started: BoardIntent) => {
    const target = scope === null ? globalDropTarget(item, status) : status;
    if (!target) {
      setError(`${actionDisplayTitle(item)}: its board has no ${statusLabel(status).toLowerCase()} column`);
      return;
    }
    setError(null);
    move(item.id, target, started);
    onSelect(item.id);
  }, [move, onSelect, scope]);
  const drag = useActionCardDrag(cards, handleDropMove);
  const columns = useMemo(() => statusColumns(cards, scope), [cards, scope, columnsRevision]);
  // Finished columns (done or dropped kind) start folded on every board, as
  // the List view's Done does; the person's open or fold is remembered per
  // board and wins. An empty column is a strip whatever its fold.
  const terminal = useMemo(
    () => new Set(columns.filter(isTerminalColumn).map((entry) => entry.status)),
    [columns],
  );
  const fold = useFoldChoices(FOLDED_COLUMNS_KEY, scope, (status) => terminal.has(status));
  // Only finished columns fold; a choice kept for one re-kinded since is ignored.
  const foldable = (entry: (typeof columns)[number]) => entry.items.length > 0 && terminal.has(entry.status);
  // The column of the task open inline is never folded away from it.
  const folded = new Set(columns
    .filter((entry) => foldable(entry) && fold.isFolded(entry.status) && !entry.items.some((row) => row.id === inline?.openId))
    .map((entry) => entry.status));
  const showMoreStable = useCallback((colStatus: string, currentLimit: number) => {
    showMoreInColumn(colStatus, currentLimit);
  }, [scope]);
  const closeAdding = useCallback(() => setAdding(null), []);
  return (
    <ProjectReferenceScope inActionBoard ticketTarget="rail" projectId={scope}>
    <TicketOwnerNamesSource projectIds={scope === null ? items.map((item) => item.egregoreProjectId) : [scope]} />
    {error ? <p className="lens-board-columns-error" role="alert">{error}</p> : null}
    {cardClose.noticeBanner}
    {cardClose.dialog}
    {scope !== null && !editable ? <p className="lens-board-columns-error" role="status">This board's columns could not be read: shown as the defaults, not editable.</p> : null}
    <BoardColumnsViewport className="lens-board-kanban-scroll" columnClassName="lens-board-kanban-col"
      cardMinWidth={onOpenTicket ? 232 : undefined}
      columns={columns} folded={folded} columnProps={drag.columnProps} openId={inline?.openId}
      expandedId={adding?.target ?? admin.renaming ?? admin.deleting ?? admin.rekinding?.id ?? null} landed={drag.landed}
      trailing={scope !== null && editable ? <AddColumn admin={board.admin} state={admin} /> : undefined}>
      {(entry) => {
        const { status, items: columnItems, column, label } = entry;
        const name = column?.name ?? label ?? statusLabel(status);
        const isFolded = folded.has(status);
        return (
        <>
          <SectionHeaderCount
            className="lens-board-kanban-col-header"
            data-folded={isFolded || undefined}
            // The whole folded strip opens on a click (its control is the keyboard way).
            onClick={isFolded ? (event: ReactMouseEvent<HTMLElement>) => {
              const target = event.target as Element;
              if (!event.currentTarget.contains(target) || target.closest("button, input, [role^='menu']")) return;
              fold.toggleFold(status, false);
            } : undefined}
            leading={<span className="lens-project-action-dot" data-stage={statusStage(status, scope ?? "")} data-colour={column?.colour || undefined} aria-hidden="true" />}
            title={column && admin.renaming === column.id
              ? <ColumnRename column={column} admin={board.admin} state={admin} />
              : (column?.name ?? label ?? statusLabel(status))}
            titleAs={column && admin.renaming === column.id ? "div" : "h2"}
            titleClassName="lens-board-kanban-col-title"
            // The board's one counting rule (the stage strip's): a subtask shown as its own card is not a ticket more.
            // An uncounted column keeps out of metrics but still says how many tickets it holds (List view parity).
            count={column?.counts_in_metrics === false
              ? columnItems.filter(item => !item.parent_id || !parents.has(item.parent_id)).length
              : countedActionItems(columnItems, whole).length}
            countClassName="lens-board-kanban-col-count"
          >
            {column?.counts_in_metrics === false ? <UncountedTag /> : null}
            {onQuickCreate && column?.kind === "not_started" && (status === "backlog" || status === "todo") && editable && <QuickAddButton name={name} open={adding?.target === status}
              onToggle={() => {
                if (isFolded) fold.toggleFold(status, false);
                setAdding(adding?.target === status ? null : captureBoardIntent(scope ?? "", status));
              }} />}
            {foldable(entry) ? (
              <button
                type="button"
                className="lens-board-kanban-col-fold"
                aria-expanded={!isFolded}
                aria-label={`${isFolded ? "Unfold" : "Fold"} ${name}`}
                onClick={(event) => {
                  event.stopPropagation();
                  // From what is shown: the open task's column shows open whatever its fold.
                  fold.toggleFold(status, !isFolded);
                }}
              >
                <ChevronDown aria-hidden="true" className="lens-board-triage-fold-icon" />
              </button>
            ) : null}
            {column && editable ? <ColumnMenu column={column} board={board} admin={board.admin} state={admin} /> : null}
          </SectionHeaderCount>
          {column && admin.deleting === column.id ? (
            <DeleteColumnPanel column={column} board={board} count={columnItems.length} admin={board.admin} state={admin} />
          ) : null}
          {column && editable ? <RekindColumnPanel column={column} board={board} admin={board.admin} state={admin} /> : null}
          <KanbanColumnBody
            status={status}
            columnItems={columnItems}
            isFolded={isFolded}
            adding={adding?.target === status ? adding : null}
            onQuickCreate={onQuickCreate}
            onCloseAdding={closeAdding}
            columnLimit={columnLimits[status] ?? KANBAN_COLUMN_PAGE_SIZE}
            onShowMore={showMoreStable}
            selectedId={selectedId}
            inline={inline}
            onOpenTicket={onOpenTicket}
            onOpenDetail={onOpenDetail}
            onOpenSubtask={onOpenSubtask}
            onCreateSubtask={onCreateSubtask}
            openTask={openTask}
            projectNames={projectNames}
            parents={parents}
            stories={stories}
            revealed={revealed}
            signals={signals}
            discussions={listCtx.discussions}
            now={listCtx.now}
            draggedId={drag.draggedId}
            onCardDragStart={drag.handleCardDragStart}
            onCardDragEnd={drag.clear}
            move={move}
            attempt={attempt}
            openClose={cardClose.openClose}
            openReopen={cardClose.openReopen}
            moveToIdeas={cardClose.moveToIdeas}
          />
        </>
        );
      }}
    </BoardColumnsViewport>
    </ProjectReferenceScope>
  );
}

const KANBAN_COLUMN_VIRTUAL_THRESHOLD = 16;

const KanbanCardSlot = memo(function KanbanCardSlot({
  item,
  selected,
  isDragging,
  inline,
  onOpenTicket,
  onOpenDetail,
  onOpenSubtask,
  onCreateSubtask,
  openTask,
  projectNames,
  parent,
  subtasks,
  revealed,
  signals,
  discussion,
  now,
  onCardDragStart,
  onCardDragEnd,
  move,
  attempt,
  openClose,
  openReopen,
  moveToIdeas,
}: {
  item: ActionItem;
  selected: boolean;
  isDragging: boolean;
  inline?: InlineTask;
  onOpenTicket?: (id: string, target: TicketTarget, from: Element | null) => void;
  onOpenDetail: (id: string) => void;
  onOpenSubtask?: (id: string) => void;
  onCreateSubtask?: (story: ActionItem, title: string, intent: BoardIntent) => void | Promise<void>;
  openTask: ReturnType<typeof useOpenTaskTabOptional>;
  projectNames?: ReadonlyMap<string, string>;
  parent?: ActionItem;
  subtasks: readonly ActionItem[];
  revealed: boolean;
  signals: ReturnType<typeof listSignals>;
  discussion: ReturnType<typeof useListContext>["discussions"] extends ReadonlyMap<string, infer D> ? D | null : null;
  now: number;
  onCardDragStart: (id: string, event: DragEvent<HTMLElement>) => void;
  onCardDragEnd: () => void;
  move: (id: string, status: ActionStatus | null | BoardGestureRefused, intent: BoardIntent) => void | Promise<void>;
  attempt: ReturnType<typeof boardAttempt>;
  openClose: (item: ActionItem, invoker?: HTMLElement | null) => void;
  openReopen: (item: ActionItem) => void;
  moveToIdeas: (item: ActionItem) => void;
}) {
  const dragProps = useMemo(
    () => ({
      draggable: true,
      "data-dragging": isDragging,
      onDragStart: (event: DragEvent<HTMLElement>) => onCardDragStart(item.id, event),
      onDragEnd: onCardDragEnd,
    }),
    [isDragging, item.id, onCardDragEnd, onCardDragStart],
  );
  const handleCardMove = useCallback(
    (next: ActionStatus, opened: BoardIntent) => move(item.id, next, opened),
    [item.id, move],
  );
  const toggleProps = useMemo(
    () => ({
      "aria-label": `Open ${actionDisplayTitle(item)}`,
      ...disclosure(item, inline),
      onClick: () => onOpenDetail(item.id),
    }),
    [inline, item, onOpenDetail],
  );
  if (onOpenTicket) {
    return (
      <article className="lens-board-kanban-card lens-abc-wrap" data-selected={selected ? "true" : "false"}>
        <BoardTicketCard
          item={item}
          library={!!projectNames}
          parent={parent}
          subtasks={subtasks}
          signals={signals}
          discussion={discussion}
          now={now}
          selected={selected}
          dragProps={dragProps}
          onOpen={onOpenTicket}
        />
        <span className="lens-board-card-menu">
          <BoardRowMenu item={item} onCloseTicket={openClose} onReopenTicket={openReopen} onMoveToIdeas={moveToIdeas} />
        </span>
      </article>
    );
  }
  return (
    <article
      className="lens-board-kanban-card"
      data-selected={selected ? "true" : "false"}
      data-open={inline?.openId === item.id ? "true" : undefined}
    >
      <ActionCardFace
        library={!!projectNames}
        projectName={projectNames?.get(item.egregoreProjectId || item.project || "")}
        subtasks={inline?.openId === item.id ? subtasks : undefined}
        dragProps={dragProps}
        item={item}
        onMove={handleCardMove}
        toggleProps={toggleProps}
      />
      {inline?.openId === item.id ? null : <StorySubtasks
        story={item}
        subtasks={subtasks}
        defaultOpen={revealed}
        onOpen={(id) => {
          const subtask = subtasks.find((entry) => entry.id === id);
          if (onOpenSubtask) onOpenSubtask(id);
          else if (subtask?.ref && openTask) openTask(subtask.ref);
          else onOpenDetail(id);
        }}
        onCreate={onCreateSubtask && item.metadata?.workShape !== "general" ? (title, intent) => attempt(intent, onCreateSubtask(item, title, intent)) : undefined}
      />}
      {inline?.openId === item.id && inline.content}
    </article>
  );
});

const EMPTY_SUBTASKS: readonly ActionItem[] = [];

const KanbanColumnBody = memo(function KanbanColumnBody({
  status,
  columnItems,
  isFolded,
  adding,
  onQuickCreate,
  onCloseAdding,
  columnLimit,
  onShowMore,
  selectedId,
  inline,
  onOpenTicket,
  onOpenDetail,
  onOpenSubtask,
  onCreateSubtask,
  openTask,
  projectNames,
  parents,
  stories,
  revealed,
  signals,
  discussions,
  now,
  draggedId,
  onCardDragStart,
  onCardDragEnd,
  move,
  attempt,
  openClose,
  openReopen,
  moveToIdeas,
}: {
  status: ActionStatus;
  columnItems: readonly ActionItem[];
  isFolded: boolean;
  adding: BoardIntent | null;
  onQuickCreate?: QuickCreate;
  onCloseAdding: () => void;
  columnLimit: number;
  onShowMore: (status: string, currentLimit: number) => void;
  selectedId: string | null;
  inline?: InlineTask;
  onOpenTicket?: (id: string, target: TicketTarget, from: Element | null) => void;
  onOpenDetail: (id: string) => void;
  onOpenSubtask?: (id: string) => void;
  onCreateSubtask?: (story: ActionItem, title: string, intent: BoardIntent) => void | Promise<void>;
  openTask: ReturnType<typeof useOpenTaskTabOptional>;
  projectNames?: ReadonlyMap<string, string>;
  parents: ReadonlyMap<string, ActionItem>;
  stories: ReadonlyMap<string, ActionItem[]>;
  revealed: ReadonlySet<string>;
  signals: ReturnType<typeof listSignals>;
  discussions: ReturnType<typeof useListContext>["discussions"];
  now: number;
  draggedId: string | null;
  onCardDragStart: (id: string, event: DragEvent<HTMLElement>) => void;
  onCardDragEnd: () => void;
  move: (id: string, status: ActionStatus | null | BoardGestureRefused, intent: BoardIntent) => void | Promise<void>;
  attempt: ReturnType<typeof boardAttempt>;
  openClose: (item: ActionItem, invoker?: HTMLElement | null) => void;
  openReopen: (item: ActionItem) => void;
  moveToIdeas: (item: ActionItem) => void;
}) {
  const virtualEntries = useMemo(
    () =>
      columnItems.map((item) => ({
        key: item.id,
        estimatePx: onOpenTicket ? 118 : 136,
        item,
      })),
    [columnItems, onOpenTicket],
  );
  const { containerRef, pendingProbe, virtualize, virtualizer, scrollMargin } = useActionBoardVirtualList(
    virtualEntries,
    {
      enabled: !isFolded && columnItems.length > 0,
      threshold: KANBAN_COLUMN_VIRTUAL_THRESHOLD,
      overscan: 6,
      includeSelf: true,
      keep: [draggedId, inline?.openId],
    },
  );

  const renderCard = (item: ActionItem) => (
    <KanbanCardSlot
      key={item.id}
      item={item}
      selected={selectedId === item.id}
      isDragging={draggedId === item.id}
      inline={inline?.openId === item.id ? inline : undefined}
      onOpenTicket={onOpenTicket}
      onOpenDetail={onOpenDetail}
      onOpenSubtask={onOpenSubtask}
      onCreateSubtask={onCreateSubtask}
      openTask={openTask}
      projectNames={projectNames}
      parent={item.parent_id ? parents.get(item.parent_id) : undefined}
      subtasks={stories.get(item.id) ?? EMPTY_SUBTASKS}
      revealed={revealed.has(item.id)}
      signals={signals}
      discussion={discussions.get(item.id) ?? null}
      now={now}
      onCardDragStart={onCardDragStart}
      onCardDragEnd={onCardDragEnd}
      move={move}
      attempt={attempt}
      openClose={openClose}
      openReopen={openReopen}
      moveToIdeas={moveToIdeas}
    />
  );

  let effectiveLimit = columnLimit;
  if (!virtualize && columnItems.length > effectiveLimit) {
    const pinnedId = inline?.openId ?? selectedId;
    if (pinnedId) {
      const pinnedIdx = columnItems.findIndex((row) => row.id === pinnedId);
      if (pinnedIdx >= effectiveLimit) effectiveLimit = pinnedIdx + 1;
    }
  }
  const flatItems = !virtualize && columnItems.length > effectiveLimit
    ? columnItems.slice(0, effectiveLimit)
    : columnItems;
  const remainingCount = columnItems.length - flatItems.length;

  return (
    <div ref={containerRef} data-lens-opening-pending={pendingProbe ? "" : undefined} className="lens-board-kanban-col-body">
      {adding && onQuickCreate &&
        <QuickAddForm key={status} intent={adding} create={onQuickCreate} onClose={onCloseAdding} />}
      {isFolded && columnItems.length > KANBAN_COLUMN_PAGE_SIZE ? null : columnItems.length === 0 ? (
        <div className="lens-board-kanban-empty">
          Drop actions here
        </div>
      ) : pendingProbe ? null : virtualize ? (
        <div
          className="lens-board-kanban-virtual"
          style={{ blockSize: virtualizer.getTotalSize() }}
        >
          {virtualizer.getVirtualItems().map((vRow) => {
            const entry = virtualEntries[vRow.index];
            if (!entry) return null;
            return (
              <div
                key={entry.key}
                data-index={vRow.index}
                ref={virtualizer.measureElement}
                className="lens-board-kanban-vrow"
                style={{ transform: `translateY(${vRow.start - scrollMargin}px)` }}
              >
                {renderCard(entry.item)}
              </div>
            );
          })}
        </div>
      ) : (
        <>
          {flatItems.map(renderCard)}
          {remainingCount > 0 ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => onShowMore(status, effectiveLimit)}
            >
              {`Show more (${remainingCount} remaining)`}
            </Button>
          ) : null}
        </>
      )}
    </div>
  );
});

export function CalendarProjection({
  items,
  onSelect,
  selectedId,
}: {
  items: ActionItem[];
  onSelect: (id: string) => void;
  selectedId: string | null;
}) {
  const todayKey = toDateKey(new Date());
  const { cells, monthLabel, weekdayLabels } = useMemo(() => {
    const today = new Date();
    const monthStart = new Date(today.getFullYear(), today.getMonth(), 1);
    const gridStart = addDays(monthStart, -monthStart.getDay());
    return {
      monthLabel: monthStart.toLocaleDateString(undefined, {
        month: "long",
        year: "numeric",
      }),
      weekdayLabels: Array.from({ length: 7 }, (_, index) =>
        addDays(gridStart, index).toLocaleDateString(undefined, {
          weekday: "short",
        }),
      ),
      cells: Array.from({ length: 42 }, (_, index) => {
        const date = addDays(gridStart, index);
        const key = toDateKey(date);
        return {
          date,
          key,
          inMonth: date.getMonth() === monthStart.getMonth(),
          items: items.filter((item) => actionCalendarKey(item) === key),
        };
      }),
    };
  }, [items]);

  const scheduledCount = cells.reduce(
    (count, cell) => count + cell.items.length,
    0,
  );
  const unscheduled = items.filter((item) => !actionCalendarKey(item));

  return (
    <div className="lens-board-cal-scroll">
      <div className="lens-board-cal-grid">
        <section className="lens-board-cal-main">
          <SectionHeaderCount
            className="lens-board-cal-header"
            leading={<CalendarDays className="lens-board-cal-header-glyph" />}
            title={monthLabel}
            titleAs="h2"
            titleClassName="lens-board-cal-month-title"
            count={`${scheduledCount} scheduled`}
            countClassName="lens-board-cal-scheduled-count"
          />
          <div className="lens-board-cal-weekdays">
            {weekdayLabels.map((label) => (
              <div
                key={label}
                className="lens-board-cal-weekday"
              >
                {label}
              </div>
            ))}
          </div>
          <div className="lens-board-cal-cells">
            {cells.map((cell) => (
              <div
                key={cell.key}
                className="lens-board-cal-cell"
                data-in-month={cell.inMonth ? "true" : "false"}
                data-today={cell.key === todayKey ? "true" : "false"}
              >
                <div className="lens-board-cal-day-row">
                  <span
                    className="lens-board-cal-day-badge"
                    data-today={cell.key === todayKey ? "true" : "false"}
                  >
                    {cell.date.getDate()}
                  </span>
                  {cell.items.length > 0 ? (
                    <span className="lens-board-cal-cell-count">
                      {cell.items.length}
                    </span>
                  ) : null}
                </div>
                <div className="lens-board-cal-items">
                  {cell.items.slice(0, 4).map((item) => (
                    <CalendarItem
                      key={item.id}
                      item={item}
                      selected={selectedId === item.id}
                      onSelect={onSelect}
                    />
                  ))}
                  {cell.items.length > 4 ? (
                    <div className="lens-board-cal-overflow">
                      +{cell.items.length - 4} more
                    </div>
                  ) : null}
                </div>
              </div>
            ))}
          </div>
        </section>

        <section className="lens-board-cal-sidebar">
          <div className="lens-board-cal-sidebar-header">
            <div className="lens-board-cal-sidebar-title">Unscheduled</div>
            <div className="lens-board-cal-sidebar-sub">
              {unscheduled.length} without a date
            </div>
          </div>
          <div className="lens-board-cal-sidebar-scroll">
            {unscheduled.length === 0 ? (
              <div className="lens-board-cal-sidebar-empty">
                Everything has a date.
              </div>
            ) : (
              <div className="lens-board-cal-sidebar-items">
                {unscheduled.map((item) => (
                  <Button
                    key={item.id}
                    type="button"
                    variant="ghost"
                    className="lens-board-cal-unscheduled-item"
                    data-selected={selectedId === item.id ? "true" : "false"}
                    onClick={() => onSelect(item.id)}
                  >
                    <Circle className="lens-board-cal-unscheduled-icon" />
                    <TaskDiscussionMark taskId={item.id} />
                    <span className="u-min-w-0 u-flex-1 u-truncate">
                      {actionDisplayTitle(item)}
                    </span>
                    <span
                      className={cn(
                        "lens-board-status-dot u-shrink-0",
                        statusDotClass(item.status, item.egregoreProjectId),
                      )}
                      style={{ width: 8, height: 8 }}
                    />
                  </Button>
                ))}
              </div>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}

function actionCalendarKey(item: ActionItem) {
  if (item.scheduledStart) return item.scheduledStart.slice(0, 10);
  if (item.dueDate) return item.dueDate;
  return "";
}

function CalendarItem({
  item,
  onSelect,
  selected,
}: {
  item: ActionItem;
  onSelect: (id: string) => void;
  selected: boolean;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      className="lens-board-cal-item"
      data-selected={selected ? "true" : "false"}
      onClick={() => onSelect(item.id)}
    >
      <span
        className={cn(
          "lens-board-status-dot u-shrink-0",
          statusDotClass(item.status, item.egregoreProjectId),
        )}
        style={{ width: 6, height: 6 }}
      />
      <span className="u-min-w-0 u-flex-1 u-truncate">
        {actionDisplayTitle(item)}
      </span>
      <TaskDiscussionMark taskId={item.id} />
      {item.scheduledStart ? (
        <span className="lens-board-cal-item-time">
          {timeLabel(item.scheduledStart)}
        </span>
      ) : null}
    </Button>
  );
}

function timeLabel(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleTimeString(undefined, {
    hour: "numeric",
    minute: "2-digit",
  });
}
