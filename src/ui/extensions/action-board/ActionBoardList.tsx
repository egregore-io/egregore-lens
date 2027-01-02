import { agentFaceSeed } from "@/lib/ticketOwnerDisplay";
import { Picture, usePictures } from "@/ui/theme-views/Picture";
import { libraryStageLabel, stageRank } from "./boardLibraryModel";
import { Button, Input, Popover, PopoverContent, PopoverTrigger } from "@/ui/design/primitives";
import { TicketPresenter } from "@/ui/design/patterns";
// Each ticket occupies its own row in the current project grouping.
import { blockedTitle } from "./ActionBoardBlockedMark";
import { QuickAddButton, QuickAddForm, type QuickCreate } from "./ActionBoardCreation";
import { BoardRowMenu, useBoardRowCloseHost } from "./ActionBoardRowMenu";
import { LinkedReviewer } from "./BoardProgress";
import { TicketLine } from "./TicketLine";
import { useTicketAnswers } from "./ticketAnswers";
import { statusStage } from "./ActionBoardShared";
import { stageWords } from "./boardLibraryModel";
import { PhoneGroup, PhoneMany } from "@/ui/design/patterns/phone";
import { PhoneTicketRow } from "./PhoneTicketRow";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type HTMLAttributes, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import {
  Ban, Check, ChevronDown, ChevronRight, Clock, Eye, Filter, Flag, Layers, ListFilter as FilterMark, MessageCircle, Plus, Tag, User, UserRound, X,
} from "lucide-react";
import { Identicon, OperatorFace, Ribbon, identiconMark, type RibbonPart } from "@/ui/design/primitives";
import { cn } from "@/lib/utils";
import { PeekFor, ProjectReferenceScope, useOperatorProfile, useTaskDiscussionSummaryMap, useTaskDiscussionUnread } from "@/ui/extensions/host";
import {
  PRIORITY_LABEL,
  actionDisplayTitle,
  statusLabel,
  subtasksByStory,
  taskType,
  type ActionItem,
  type ActionPriority,
  type ActionStatus,
} from "./actionBoardModel";
import {
  EMPTY_LIST_FILTER,
  YOUR_YES,
  NO_TYPE,
  assigneeGroups,
  decisionScope,
  fallingGroups,
  discussionState,
  filterListItems,
  filterOptions,
  formatAge,
  isBlocked,
  isPersonAssignee,
  listComparator,
  listFilterActive,
  listSignals,
  subtaskProgress,
  statusGroups,
  storyGroups,
  priorityGroups,
  typeGroups,
  summaryCounts,
  timeInStatusMs,
  type DiscussionState,
  type ListContext,
  type ListFilter,
  type ListGroup,
  type ListSort,
  type NeedsYouReason,
  type SummaryFilter,
} from "./actionBoardListModel";
import { captureBoardIntent, dispatchBoardGesture, countsInMetrics, itemKind, reportBoardGesture, useActionColumnsRevision, useActionColumnScopes, type BoardIntent } from "./actionBoardColumns";
import { backendRefusalText, gestureVisit, groupActionBoardItemsIntoStory } from "./actionBoardStore";
import { ActionStatusChip, PriorityGlyph, StatusRing, TicketTags } from "./ActionBoardShared";
import { TaskTypeGlyph } from "./ActionBoardTaskOpen";
import { StackMotion } from "@/ui/design/motion/StackMotion";
import { linkActivation } from "@/ui/design/utils/linkActivation";
import { isRepeatTicketClick, openTicketOnDoubleClick, ticketTargetOf, type TicketTarget } from "./actionBoardTicketOpen";
import { useActionBoardVirtualList } from "./useActionBoardVirtualList";
import { TicketOwnerNamesSource, useTicketOwnerDisplay } from "./ticketOwnerNames";
import "./action-board-list.css";
import "./action-board-i2.css";
import "./boardLibraryList.css";
import "./fallingList.css";
import { readExternalAssignee } from "./jira/readJiraLink";
import { JiraChip } from "./jira/JiraChip";
import { said } from "@/lib/boardWord";

export type ListGrouping = "flat" | "status" | "story" | "assignee" | "priority" | "type";

export function listGrouping(value: unknown): ListGrouping {
  if (value === "flat") return value;
  return value === "assignee" || value === "priority" || value === "story" || value === "type" ? value : "status";
}

// --- Folds, remembered per board in this browser (the List view's own key) --

// The same key and shape the List view has always used: a board's existing
// choices (by column id) carry over; groups of the other groupings add theirs.
const FOLDED_GROUPS_KEY = "lens.action-board.list-folded.v1";

function readAllFolds(): Record<string, unknown> {
  try {
    const all: unknown = JSON.parse(window.localStorage.getItem(FOLDED_GROUPS_KEY) ?? "{}");
    if (typeof all !== "object" || all === null || Array.isArray(all)) return Object.create(null);
    return Object.assign(Object.create(null), all) as Record<string, unknown>;
  } catch {
    return Object.create(null);
  }
}

function readFolds(board: string): ReadonlyMap<string, boolean> {
  const all = readAllFolds();
  const mine = Object.hasOwn(all, board) ? all[board] : null;
  const choices = new Map<string, boolean>();
  if (Array.isArray(mine)) {
    for (const entry of mine) if (typeof entry === "string") choices.set(entry, true);
  } else if (typeof mine === "object" && mine !== null) {
    for (const [id, folded] of Object.entries(mine)) if (typeof folded === "boolean") choices.set(id, folded);
  }
  return choices;
}

function writeFolds(board: string, choices: ReadonlyMap<string, boolean>): void {
  const all = readAllFolds();
  if (choices.size === 0) delete all[board];
  else all[board] = Object.fromEntries(choices);
  try {
    window.localStorage.setItem(FOLDED_GROUPS_KEY, JSON.stringify(all));
  } catch {
    // Not remembered; the fold still works for this view.
  }
}

function useFolds(scope: string | null) {
  const board = scope ?? "";
  const [state, setState] = useState(() => ({ board, choices: readFolds(board) }));
  const choices = state.board === board ? state.choices : readFolds(board);
  const isFolded = (group: ListGroup) => choices.get(group.id) ?? group.foldedByDefault;
  const toggle = (group: ListGroup) => {
    const next = new Map(choices);
    next.set(group.id, !isFolded(group));
    setState({ board, choices: next });
    writeFolds(board, next);
  };
  return { isFolded, toggle };
}

/** The list's clock: time in status reads against it, once a minute. */
export function useMinuteClock(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const handle = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(handle);
  }, []);
  return now;
}

// --- The list -----------------------------------------------------------------

export type ActionBoardListProps = {
  onQuickCreate?: QuickCreate;
  search?: string;
  hideSummary?: boolean;
  hideEmptyGroups?: boolean;
  /** Said where there is nothing to list. */
  emptyText?: string;
  /** The tickets the board's search and track keep (subtasks included). */
  items: readonly ActionItem[];
  /** The whole board (a story shows its subtasks even when the search kept only it). */
  allItems?: readonly ActionItem[];
  /** A project board's scope, or null for the global board. */
  scope?: string | null;
  grouping?: ListGrouping;
  /** One ribbon falls beside the stages, and each ticket is a title over its last word. */
  falling?: boolean;
  /** Project and workspace library rows share the same gestures as the grouped list. */
  library?: boolean;
  projectLabel?: (id: string) => string;
  trackLabel?: (id: string) => string;
  sort?: ListSort;
  /** The ticket open in the rail or pop-up: its row is outlined. */
  openId: string | null;
  /** Open a ticket where the click asked (rail, or pop-up on Ctrl or middle click). */
  onOpen(id: string, target: TicketTarget, from: Element | null): void;
  /** A refusal rejects: the list says why. */
  onMove?(id: string, status: ActionStatus, intent: BoardIntent): void | Promise<void>;
  /** Optional refresh callback after a row-menu Close / Reopen commits. */
  onRefreshAfterWrite?(): void | Promise<unknown>;
  /** The Overview widget: the list and the counts only (no filters). */
  variant?: "tab" | "widget";
  /** Widget: the most rows drawn per group before "N more". */
  rowCap?: number;
  /** Group by Stories: Add subtask at the end of each story (C-106). */
  onCreateSubtask?(story: ActionItem, title: string, intent: BoardIntent): Promise<void>;
};

/** What a list or board reads for its marks: the clock, the scope and each ticket's discussion. */
export function useListContext(scope: string | null): ListContext {
  const summaries = useTaskDiscussionSummaryMap();
  const now = useMinuteClock();
  const discussions = useMemo(() => {
    const map = new Map<string, DiscussionState>();
    for (const [taskId, summary] of summaries) {
      const state = discussionState(summary);
      if (state) map.set(taskId, state);
    }
    return map;
  }, [summaries]);
  return useMemo(() => ({ now, scope, discussions }), [now, scope, discussions]);
}

export function ActionBoardList({
  sort = "triage", library = false, falling = false, emptyText, projectLabel, trackLabel,
  items, allItems, scope = null, grouping = "status", openId, onOpen, onMove, onRefreshAfterWrite, onQuickCreate, onCreateSubtask, search = "", hideSummary = false, hideEmptyGroups = false, variant = "tab", rowCap,
}: ActionBoardListProps) {
  // The board's own tickets: a project board counts and offers only its project's (the store holds every project's).
  const options = useMemo(() => {
    const all = allItems ?? items;
    return scope === null ? all : all.filter((item) => (item.egregoreProjectId || "") === scope);
  }, [allItems, items, scope]);
  useActionColumnScopes(scope === null ? options.map((item) => item.egregoreProjectId || "") : [scope]);
  const columnsRevision = useActionColumnsRevision();
  const phone = usePhoneLayout();
  const [adding, setAdding] = useState<BoardIntent | null>(null);
  const ctx = useListContext(scope);
  const { now, discussions } = ctx;
  const [filter, setFilter] = useState<ListFilter>(EMPTY_LIST_FILTER);
  const [error, setError] = useState<string | null>(null);

  // With an external toolbar the projection is already filtered by the parent.
  const whole = useMemo(() => hideSummary ? options : decisionScope(options, filter), [hideSummary, options, filter]);
  const kept = useMemo(() => hideSummary ? items : filterListItems(items, filter, ctx), [hideSummary, items, filter, ctx]);
  const includeEmpty = Boolean(onQuickCreate && !hideEmptyGroups && !search.trim() && !listFilterActive(filter));
  const filtering = Boolean(search.trim()) || listFilterActive(filter) || items.length !== whole.length;
  const ownerDisplay = useTicketOwnerDisplay();
  const signals = useMemo(() => listSignals(ctx), [ctx]);
  const inOrder = useMemo<ListGroup[]>(() => {
    if (grouping === "flat") return kept.length ? [{
      id: "flat", label: said(scope, "Tickets"), kind: "status", rows: [...kept], foldedByDefault: false,
    }] : [];
    // one group per stored id, labelled (and sorted) by the owner's name.
    if (grouping === "assignee") return assigneeGroups(kept, (item) => ownerDisplay(item.egregoreProjectId, item.assignee.id).name);
    if (grouping === "priority") return priorityGroups(kept);
    if (grouping === "type") return typeGroups(kept);
    if (grouping === "story") return storyGroups(kept, whole, filtering);
    return falling ? fallingGroups(kept, ctx, signals, includeEmpty) : statusGroups(kept, ctx, includeEmpty);
  }, [grouping, kept, whole, filtering, ctx, includeEmpty, columnsRevision, ownerDisplay, falling, signals]);
  const groups = useMemo(() => {
    const grouped = phone && grouping === "status"
      ? [...inOrder].sort((a, b) => stageRank(a.status ?? "", scope ?? "") - stageRank(b.status ?? "", scope ?? "")) : inOrder;
    if (sort === "triage" && grouping !== "flat") return grouped;
    const compare = listComparator(sort);
    const ordered = grouped.map(group => ({ ...group, rows: [...group.rows].sort(compare) }));
    if (grouping === "story") ordered.sort((a, b) =>
      a.story && b.story ? compare(a.story, b.story) : Number(!a.story) - Number(!b.story));
    return ordered;
  }, [inOrder, grouping, sort, phone, scope]);
  // Group into a story (C-107): the loose tickets picked (each with the
  // revision it was picked at), and the story's name. One submit at a time:
  // a repeat while one is in flight sends nothing, and the write door
  // refuses a ticket changed since it was picked, so a repeat never makes a
  // second story or moves tickets out of the first.
  const [picking, setPicking] = useState<{ intent: BoardIntent; picked: ReadonlyMap<string, number>; title: string } | null>(null);
  const [grouping_, setGrouping] = useState(false);
  const groupInFlight = useRef(false);
  const [addingSubtask, setAddingSubtask] = useState<{ story: string; intent: BoardIntent } | null>(null);
  const canGroup = Boolean(onMove && scope !== null && variant === "tab");
  const createStory = () => {
    if (!picking || !picking.title.trim() || picking.picked.size === 0 || groupInFlight.current) return;
    const { intent, picked, title } = picking;
    groupInFlight.current = true;
    setGrouping(true);
    setError(null);
    const pending = dispatchBoardGesture(intent, () => groupActionBoardItemsIntoStory(
      {
        project_id: scope ?? "",
        title: title.trim(),
        item_ids: [...picked.keys()],
        expected_updated_at: Object.fromEntries(picked),
      },
      gestureVisit(intent),
    )).then(() => setPicking(null)).finally(() => {
      groupInFlight.current = false;
      setGrouping(false);
    });
    reportBoardGesture(intent, pending, setError, backendRefusalText);
  };

  const counts = useMemo(() => summaryCounts(options, ctx, filter), [options, ctx, filter]);
  const byId = useMemo(() => new Map(whole.map((item) => [item.id, item])), [whole]);
  const widgetStories = useMemo(() => variant === "widget" ? subtasksByStory(whole) : null, [whole, variant]);
  const remembered = useFolds(scope);
  // A list of nothing but finished work is there to be read.
  const folds = useMemo(() => falling && groups.length === 1 ? { ...remembered, isFolded: () => false } : remembered, [falling, groups.length, remembered]);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const latest = useRef({ onOpen, onMove });
  latest.current = { onOpen, onMove };
  const openRow = useCallback<RowProps["onOpen"]>((id, target, from) => latest.current.onOpen(id, target, from), []);
  const move = useCallback((item: ActionItem, destination: ActionStatus, intent: BoardIntent) => {
    const onMove = latest.current.onMove;
    if (!onMove) return;
    setError(null);
    const pending = Promise.resolve(onMove(item.id, destination, intent));
    reportBoardGesture(intent, pending, setError, backendRefusalText);
  }, []);

  const rowClose = useBoardRowCloseHost({
    items: whole,
    onAfterWrite: onRefreshAfterWrite,
    onError: setError,
  });

  const answers = useTicketAnswers(whole, setError);

  const rowProps = {
    now,
    signals,
    discussions,
    onOpen: openRow,
    onMove: onMove ? move : undefined,
    onCloseTicket: onMove ? rowClose.openClose : undefined,
    onReopenTicket: onMove ? rowClose.openReopen : undefined,
    onMoveToIdeas: onMove ? rowClose.moveToIdeas : undefined,
  };

  type ListVirtualEntry =
    | { kind: "group-head"; key: string; estimatePx: number; group: ListGroup; folded: boolean }
    | { kind: "quick-add"; key: string; estimatePx: number; group: ListGroup }
    | { kind: "row"; key: string; estimatePx: number; group: ListGroup; item: ActionItem }
    | { kind: "add-subtask"; key: string; estimatePx: number; group: ListGroup; story: ActionItem }
    | { kind: "more"; key: string; estimatePx: number; group: ListGroup; remaining: number };

  const virtualEntries = useMemo<ListVirtualEntry[]>(() => {
    const next: ListVirtualEntry[] = [];
    for (const group of groups) {
      const folded = grouping !== "flat" && folds.isFolded(group);
      const capped = rowCap !== undefined && group.kind !== "story" && group.rows.length > rowCap;
      const shown = capped && !expanded.has(group.id) ? group.rows.slice(0, rowCap) : group.rows;
      if (grouping !== "flat") next.push({ kind: "group-head", key: `head:${group.id}`, estimatePx: phone ? 56 : falling ? 90 : 34, group, folded });
      if (!folded) {
        if (onQuickCreate && group.status && adding?.target === group.status) {
          next.push({ kind: "quick-add", key: `quick-add:${group.id}`, estimatePx: 44, group });
        }
        for (const item of shown) {
          next.push({ kind: "row", key: `row:${group.id}:${item.id}`, estimatePx: phone ? 66 : falling ? 54 : library ? 64 : 40, group, item });
        }
        if (group.kind === "story" && group.story && group.story.metadata?.workShape !== "general" && onCreateSubtask) {
          next.push({ kind: "add-subtask", key: `subtask:${group.id}`, estimatePx: 34, group, story: group.story });
        }
        if (capped && (falling || !expanded.has(group.id))) {
          next.push({ kind: "more", key: `more:${group.id}`, estimatePx: phone || falling ? 44 : 30, group, remaining: expanded.has(group.id) ? 0 : group.rows.length - rowCap! });
        }
      }
    }
    return next;
  }, [groups, grouping, folds, rowCap, expanded, onQuickCreate, adding, library, falling, phone, onCreateSubtask]);

  const renderGroupHeader = (group: ListGroup, folded: boolean) => (
    <GroupHeader group={group} folded={folded} falling={falling} scope={scope} onToggle={() => folds.toggle(group)} onOpen={openRow}
      grouping={group.kind === "loose" && canGroup ? (
        <GroupIntoStory projectId={scope} picking={picking} count={group.rows.length} busy={grouping_}
          onStart={() => { if (folded) folds.toggle(group); setPicking({ intent: captureBoardIntent(scope ?? "", ""), picked: new Map(), title: "" }); }}
          onTitle={(title) => setPicking((current) => current && { ...current, title })}
          onCreate={createStory} onCancel={() => setPicking(null)} />
      ) : null}
      quickAdd={onQuickCreate && group.kind === "status" && (group.status === "backlog" || group.status === "todo") ? <QuickAddButton name={group.label}
        open={adding?.target === group.status} onToggle={() => {
          if (folded) folds.toggle(group);
          setAdding(adding?.target === group.status ? null : captureBoardIntent(scope ?? "", group.status!));
        }} /> : null} />
  );

  const Row = falling ? TicketLine : ListRow;
  const renderListRow = (group: ListGroup, item: ActionItem) => (
    <Row key={item.id} {...(falling && onMove && { answer: answers.answers.get(item.id), on: answers.on })} item={item} parent={item.parent_id && group.kind !== "story" ? byId.get(item.parent_id) : undefined}
      library={library} projectName={(library || falling) && scope === null ? projectLabel?.(item.egregoreProjectId ?? "") : undefined}
      trackName={(library || falling) && item.trackId ? trackLabel?.(item.trackId) : undefined}
      widgetSubtasks={widgetStories?.get(item.id)} widget={variant === "widget"} level={group.kind === "story" ? 1 : 0}
      pick={group.kind === "loose" && picking ? {
        checked: picking.picked.has(item.id),
        onToggle: () => setPicking((current) => {
          if (!current || grouping_) return current;
          const picked = new Map(current.picked);
          if (picked.has(item.id)) picked.delete(item.id);
          else picked.set(item.id, item.updatedAt);
          return { ...current, picked };
        }),
      } : undefined}
      selected={openId === item.id} groupedByStatus={group.kind === "status" && grouping !== "flat"} {...rowProps} />
  );

  const renderAddSubtask = (story: ActionItem) => (
    <AddSubtaskRow story={story}
      open={addingSubtask?.story === story.id}
      onOpen={() => setAddingSubtask({ story: story.id, intent: captureBoardIntent(story.egregoreProjectId || "", story.id) })}
      onClose={() => setAddingSubtask(null)}
      onCreate={(title) => {
        const intent = addingSubtask?.intent ?? captureBoardIntent(story.egregoreProjectId || "", story.id);
        setError(null);
        reportBoardGesture(intent, onCreateSubtask!(story, title, intent), setError, backendRefusalText);
      }} />
  );

  const list = (
    <div className="lens-abl" data-variant={variant} data-grouping={grouping} data-falling={falling || undefined}>
      <TicketOwnerNamesSource projectIds={scope === null ? whole.map((item) => item.egregoreProjectId) : [scope]} />
      {!hideSummary && <SummaryAndFilters projectId={scope} counts={counts} filter={filter} setFilter={setFilter} items={options} variant={variant} />}
      {error ? <p className="lens-board-columns-error" role="alert">{error}</p> : null}
      {rowClose.noticeBanner}
      {groups.length === 0 ? <p className="lens-abl-empty">{emptyText ?? said(scope, listFilterActive(filter) ? "No tickets match these filters." : "No tickets.")}</p> : null}
      {library && !phone && groups.length > 0 && <LibraryColumns projectId={scope} />}
      {falling && grouping === "status" && !hideEmptyGroups && groups.length > 0 && groups[0].id !== YOUR_YES && !kept.some(item => signals.needsYou(item))
        ? <p className="board-fall-none">Nothing waits for you</p> : null}
      <VirtualizedActionListGroups
        falling={falling}
        list={JSON.stringify([scope, grouping, search, filter])}
        keep={[...answers.answers.keys()].map(id => `row:${YOUR_YES}:${id}`)}
        scope={scope}
        virtualEntries={virtualEntries}
        groups={groups}
        grouping={grouping}
        folds={folds}
        rowCap={rowCap}
        expanded={expanded}
        adding={adding}
        onQuickCreate={onQuickCreate}
        onCloseAdding={() => setAdding(null)}
        onCreateSubtask={onCreateSubtask}
        onExpandGroup={(groupId) => setExpanded(current => toggled(current, groupId))}
        renderGroupHeader={renderGroupHeader}
        renderListRow={renderListRow}
        renderAddSubtask={renderAddSubtask}
      />
      {rowClose.dialog}
      {answers.runs}
    </div>
  );
  return <ProjectReferenceScope inActionBoard ticketTarget="rail" projectId={scope}>{list}</ProjectReferenceScope>;
}

/** The lines of the list, whether all of them are drawn or only those in view. */
const linesOf = (list: HTMLElement) => {
  const drawn = list.querySelectorAll(":scope > .lens-abl-virtual > .lens-abl-group");
  return drawn.length ? drawn : list.querySelectorAll(":scope > .lens-abl-group > :not(.lens-abl-body), :scope > .lens-abl-group > .lens-abl-body > *");
};
/** A ticket that went to another stage is still the same ticket. */
const ticketOf = (line: HTMLElement) => line.dataset.ticket ?? line.querySelector<HTMLElement>("[data-ticket]")?.dataset.ticket;

const VirtualizedActionListGroups = memo(function VirtualizedActionListGroups<
  TEntry extends
    | { kind: "group-head"; key: string; estimatePx: number; group: ListGroup; folded: boolean }
    | { kind: "quick-add"; key: string; estimatePx: number; group: ListGroup }
    | { kind: "row"; key: string; estimatePx: number; group: ListGroup; item: ActionItem }
    | { kind: "add-subtask"; key: string; estimatePx: number; group: ListGroup; story: ActionItem }
    | { kind: "more"; key: string; estimatePx: number; group: ListGroup; remaining: number },
>({
  falling,
  keep,
  list,
  scope,
  virtualEntries,
  groups,
  grouping,
  folds,
  rowCap,
  expanded,
  adding,
  onQuickCreate,
  onCloseAdding,
  onCreateSubtask,
  onExpandGroup,
  renderGroupHeader,
  renderListRow,
  renderAddSubtask,
}: {
  falling: boolean;
  /** Rows that stay drawn out of view: something is written in them. */
  keep: readonly string[];
  /** Which tickets are asked for: with other ones the list stands there at once. */
  list: string;
  scope: string | null;
  virtualEntries: readonly TEntry[];
  groups: readonly ListGroup[];
  grouping: ListGrouping;
  folds: ReturnType<typeof useFolds>;
  rowCap?: number;
  expanded: ReadonlySet<string>;
  adding: BoardIntent | null;
  onQuickCreate?: QuickCreate;
  onCloseAdding: () => void;
  onCreateSubtask?: (story: ActionItem, title: string, intent: BoardIntent) => void | Promise<void>;
  onExpandGroup: (groupId: string) => void;
  renderGroupHeader: (group: ListGroup, folded: boolean) => ReactNode;
  renderListRow: (group: ListGroup, item: ActionItem) => ReactNode;
  renderAddSubtask: (story: ActionItem) => ReactNode;
}) {
  const { containerRef, pendingProbe, virtualize, virtualizer, scrollMargin } =
    useActionBoardVirtualList(virtualEntries, { keep });
  const pictures = usePictures();
  const stageOf = (group: ListGroup) => group.status ? statusStage(group.status, scope ?? "") : "todo";
  /** Where the middle of each part stands from the top of the canvas, whether its rows are drawn or not. */
  const plan = (canvas: HTMLCanvasElement) => {
    const parts: RibbonPart[] = [];
    const box = containerRef.current;
    if (!box) return { from: 0, parts };
    const top = canvas.getBoundingClientRect().top, start = box.getBoundingClientRect().top;
    const add = (group: ListGroup, from: number, to: number) =>
      parts.push({ at: (from + to) / 2 - top, amount: group.rows.length, stage: stageOf(group) });
    if (virtualize) {
      const heads = virtualEntries.flatMap((entry, index) => entry.kind === "group-head"
        ? [{ group: entry.group, at: start + (virtualizer.measurementsCache[index]?.start ?? scrollMargin) - scrollMargin }] : []);
      heads.forEach(({ group, at }, n) => add(group, at, heads[n + 1]?.at ?? start + virtualizer.getTotalSize()));
      if (!heads.length && groups[0]) add(groups[0], start, start + virtualizer.getTotalSize());
    } else {
      box.querySelectorAll<HTMLElement>(":scope > .lens-abl-group").forEach((part, n) => {
        const { top: from, bottom } = part.getBoundingClientRect();
        if (groups[n]) add(groups[n], from, bottom);
      });
    }
    return { from: top - start, parts };
  };
  const stamp = useMemo(() => virtualEntries.map((entry) => entry.key).join("\n"), [virtualEntries]);
  return (
    <div ref={containerRef} className="lens-abl-groups">
      <StackMotion within={containerRef} stamp={stamp} list={`${list}/${virtualize}`} still={pendingProbe} wave pieces={linesOf} nameOf={ticketOf} />
      {falling && groups.length && !pendingProbe && !pictures ? <Ribbon way="down" className="board-fall-ribbon" stages={groups.map(stageOf)} plan={plan} /> : null}
      {pendingProbe ? null : virtualize ? (
        <div
          className="lens-abl-virtual"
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
                className="lens-abl-group"
                data-group={entry.group.id}
                data-kind={entry.group.kind}
                data-folded={entry.kind === "group-head" && entry.folded ? true : undefined}
                style={{
                  position: "absolute",
                  insetBlockStart: 0,
                  insetInlineStart: 0,
                  inlineSize: "100%",
                  transform: `translateY(${vRow.start - scrollMargin}px)`,
                }}
              >
                {entry.kind === "group-head" ? renderGroupHeader(entry.group, entry.folded)
                  : entry.kind === "quick-add" && onQuickCreate && adding ? (
                    <QuickAddForm key={entry.group.id} intent={adding} create={onQuickCreate} onClose={onCloseAdding} />
                  )
                  : entry.kind === "row" ? <div className="lens-abl-body">{renderListRow(entry.group, entry.item)}</div>
                  : entry.kind === "add-subtask" ? <div className="lens-abl-body">{renderAddSubtask(entry.story)}</div>
                  : entry.kind === "more" ? (
                    <div className="lens-abl-body">
                      <MoreLine all={entry.group.rows.length} label={entry.remaining ? `${entry.remaining} more` : "Fewer"} onClick={() => onExpandGroup(entry.group.id)} />
                    </div>
                  )
                  : null}
              </div>
            );
          })}
        </div>
      ) : groups.map((group) => {
        const folded = grouping !== "flat" && folds.isFolded(group);
        const capped = rowCap !== undefined && group.kind !== "story" && group.rows.length > rowCap;
        const shown = capped && !expanded.has(group.id) ? group.rows.slice(0, rowCap) : group.rows;
        return (
          <section key={group.id} className="lens-abl-group" data-group={group.id} data-kind={group.kind} data-folded={folded || undefined}>
            {grouping !== "flat" && renderGroupHeader(group, folded)}
            {!folded && onQuickCreate && group.status && adding?.target === group.status && (
              <QuickAddForm key={group.id} intent={adding} create={onQuickCreate} onClose={onCloseAdding} />
            )}
            {folded ? null : (
              <div className="lens-abl-body">
                {shown.map(item => renderListRow(group, item))}
                {group.kind === "story" && group.story && group.story.metadata?.workShape !== "general" && onCreateSubtask ? renderAddSubtask(group.story) : null}
                {capped && (falling || !expanded.has(group.id)) ? (
                  <MoreLine all={group.rows.length} label={expanded.has(group.id) ? "Fewer" : `${group.rows.length - rowCap!} more`} onClick={() => onExpandGroup(group.id)} />
                ) : null}
              </div>
            )}
          </section>
        );
      })}
    </div>
  );
}) as <
  TEntry extends
    | { kind: "group-head"; key: string; estimatePx: number; group: ListGroup; folded: boolean }
    | { kind: "quick-add"; key: string; estimatePx: number; group: ListGroup }
    | { kind: "row"; key: string; estimatePx: number; group: ListGroup; item: ActionItem }
    | { kind: "add-subtask"; key: string; estimatePx: number; group: ListGroup; story: ActionItem }
    | { kind: "more"; key: string; estimatePx: number; group: ListGroup; remaining: number },
>(props: {
  falling: boolean;
  keep: readonly string[];
  /** Which tickets are asked for: with other ones the list stands there at once. */
  list: string;
  scope: string | null;
  virtualEntries: readonly TEntry[];
  groups: readonly ListGroup[];
  grouping: ListGrouping;
  folds: ReturnType<typeof useFolds>;
  rowCap?: number;
  expanded: ReadonlySet<string>;
  adding: BoardIntent | null;
  onQuickCreate?: QuickCreate;
  onCloseAdding: () => void;
  onCreateSubtask?: (story: ActionItem, title: string, intent: BoardIntent) => void | Promise<void>;
  onExpandGroup: (groupId: string) => void;
  renderGroupHeader: (group: ListGroup, folded: boolean) => ReactNode;
  renderListRow: (group: ListGroup, item: ActionItem) => ReactNode;
  renderAddSubtask: (story: ActionItem) => ReactNode;
}) => ReactNode;

function toggled(set: ReadonlySet<string>, key: string): ReadonlySet<string> {
  const next = new Set(set);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}

// --- Header pieces ------------------------------------------------------------

function GroupHeader({ group, folded, falling, scope, onToggle, onOpen, quickAdd, grouping }: {
  quickAdd?: ReactNode;
  grouping?: ReactNode;
  group: ListGroup;
  folded: boolean;
  falling?: boolean;
  scope: string | null;
  onToggle(): void;
  onOpen?: RowProps["onOpen"];
}) {
  const ownerDisplay = useTicketOwnerDisplay();
  const { snapshot: operatorProfileSnap } = useOperatorProfile();
  const operatorProfile = operatorProfileSnap.connected ? operatorProfileSnap.profile : null;
  const phone = usePhoneLayout();
  if (group.kind === "story" && group.story) return <StoryHeader group={group} story={group.story} folded={folded} onToggle={onToggle} onOpen={onOpen} />;
  // an owner group reads by name; an unknown agent shows its id only on hover.
  const isPersonGroup = Boolean(group.kind === "assignee" && group.assignee && isPersonAssignee(group.assignee));
  const owner = group.kind === "assignee" && group.assignee && !isPersonGroup
    ? ownerDisplay(group.rows[0]?.egregoreProjectId ?? scope, group.assignee) : null;
  const groupLabel = isPersonGroup && operatorProfile?.name ? operatorProfile.name : group.label;
  const lead = group.status ? <StatusRing status={group.status} scope={scope ?? ""} />
    : group.priority ? <PriorityGlyph priority={group.priority} />
    : isPersonGroup && operatorProfile ? <OperatorFace avatar={operatorProfile.avatar} identityId={operatorProfile.id} name={operatorProfile.name} size={18} className="lens-abl-av" />
    : group.assignee ? <Identicon seed={owner ? agentFaceSeed(owner.name, group.assignee) : "You"} className="lens-abl-av" />
    : <span className="lens-abl-av lens-abl-av-none" aria-hidden="true" />;
  const label = <span className="lens-abl-gn" title={owner?.title ?? groupLabel}>{groupLabel}</span>;
  if (falling) return (
    <header className="board-fall-head" data-loose={group.kind === "loose" || undefined}>
      <button type="button" aria-expanded={!folded} title={owner?.title} onClick={onToggle}>
        {lead}<b>{group.rows.length}</b><span>{group.kind === "status" ? stageWords(group.label) : group.label}</span>
        <ChevronDown aria-hidden="true" />
      </button>
      {group.uncounted ? <UncountedTag /> : null}
      {quickAdd}
      {grouping}
      {group.kind === "status" && group.status ? <Picture kind="stage" name={statusStage(group.status, scope ?? "")} /> : null}
    </header>
  );
  if (phone) return <PhoneGroup title={group.kind === "status" ? stageWords(group.label) : groupLabel} count={group.rows.length}
    open={!folded} onPress={onToggle} tools={<>{group.uncounted ? <UncountedTag /> : null}{quickAdd}{grouping}</>} />;
  return (
    <header className="lens-abl-gh" onClick={onToggle}>
      <Button variant="quiet" size="xs" type="button" className="lens-abl-gcar" aria-expanded={!folded}
        aria-label={`${folded ? "Unfold" : "Fold"} ${group.label}`}
        onClick={(event) => { event.stopPropagation(); onToggle(); }}>
        <ChevronRight aria-hidden="true" />
      </Button>
      {scope && group.kind === "assignee" && group.assignee && !isPersonAssignee(group.assignee) ? (
        <PeekFor openOnClick person={{ name: owner && !owner.unknown ? owner.name : group.assignee, role: said(scope, "Ticket owner"), projectId: scope }}>
          <span className="lens-abl-own">{lead}{label}</span>
        </PeekFor>
      ) : <>{lead}{label}</>}
      <span className="lens-abl-gc">{group.rows.length}</span>
      {group.uncounted ? <UncountedTag /> : null}
      {quickAdd}
      {grouping}
    </header>
  );
}

/** A story's header (Group by Stories): its chip, title, progress and owner; the title opens the story. */
function StoryHeader({ group, story, folded, onToggle, onOpen }: {
  group: ListGroup;
  story: ActionItem;
  folded: boolean;
  onToggle(): void;
  onOpen?: RowProps["onOpen"];
}) {
  const progress = group.progress;
  const title = actionDisplayTitle(story);
  return (
    <header className="lens-abl-gh lens-board-story-head" onClick={onToggle}>
      <Button variant="quiet" size="xs" type="button" className="lens-abl-gcar" aria-expanded={!folded}
        aria-label={`${folded ? "Unfold" : "Fold"} ${title}`}
        onClick={(event) => { event.stopPropagation(); onToggle(); }}>
        <ChevronRight aria-hidden="true" />
      </Button>
      <span className="lens-board-story-chip">{story.ref ?? "Story"}</span>
      <button type="button" className="lens-board-story-title" title={`Open ${title}`}
        onClick={(event) => { event.stopPropagation(); onOpen?.(story.id, ticketTargetOf(event), event.currentTarget); }}>
        {title}
      </button>
      {progress ? (
        <span className="lens-board-story-progress" role="img" aria-label={`${progress.done} of ${progress.total} subtasks in review or done`}
          title={`${progress.done} of ${progress.total} subtasks in review or done`}>
          <i><b style={{ inlineSize: `${Math.round((progress.done / progress.total) * 100)}%` }} /></i>
          {progress.done}/{progress.total}
        </span>
      ) : <span className="lens-board-story-progress" data-empty="true">no subtasks</span>}
      <Owner item={story} reviewing={false} />
    </header>
  );
}

/** "Not in a story": Group into a story… then pick tickets, name the story, Create. */
function GroupIntoStory({ projectId, picking, count, busy, onStart, onTitle, onCreate, onCancel }: {
  projectId: string | null;
  picking: { picked: ReadonlyMap<string, number>; title: string } | null;
  count: number;
  /** A create is in flight: the form takes no second submit. */
  busy: boolean;
  onStart(): void;
  onTitle(title: string): void;
  onCreate(): void;
  onCancel(): void;
}) {
  if (!picking) {
    return (
      <Button variant="outline" size="xs" type="button" className="lens-board-group-story" disabled={count === 0}
        title={said(projectId, "Pick tickets, name the story: they become its subtasks and keep their history")}
        onClick={(event) => { event.stopPropagation(); onStart(); }}>
        <Layers aria-hidden="true" className="lens-abl-i" />Group into a story…
      </Button>
    );
  }
  const ready = Boolean(picking.title.trim() && picking.picked.size > 0 && !busy);
  return (
    <span className="lens-board-group-story-form" role="group" aria-label="Group into a story" onClick={(event) => event.stopPropagation()}>
      <Input autoFocus aria-label="Story name" placeholder="Name the story" maxLength={300} value={picking.title}
        onChange={(event) => onTitle(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && ready) onCreate();
          if (event.key === "Escape") { event.stopPropagation(); onCancel(); }
        }} />
      <span className="lens-board-group-story-n">{picking.picked.size} picked</span>
      <Button variant="primary" size="xs" type="button" disabled={!ready} aria-busy={busy || undefined} onClick={onCreate}>
        {busy ? "Creating…" : "Create story"}
      </Button>
      <Button variant="ghost" size="xs" type="button" disabled={busy} onClick={onCancel}>Cancel</Button>
    </span>
  );
}

/** The last line of a story (C-106): Add subtask, then a title and Enter. */
function AddSubtaskRow({ story, open, onOpen, onClose, onCreate }: {
  story: ActionItem;
  open: boolean;
  onOpen(): void;
  onClose(): void;
  onCreate(title: string): void;
}) {
  if (!open) {
    return (
      <Button variant="quiet" size="xs" type="button" className="lens-board-add-subtask" onClick={onOpen}>
        <Plus aria-hidden="true" className="lens-abl-i" />Add subtask
      </Button>
    );
  }
  return (
    <span className="lens-board-add-subtask lens-board-add-subtask-form">
      <Plus aria-hidden="true" className="lens-abl-i" />
      <Input autoFocus aria-label={`New subtask of ${actionDisplayTitle(story)}`} placeholder="Subtask title, then Enter" maxLength={300}
        onKeyDown={(event) => {
          const title = event.currentTarget.value.trim();
          if (event.key === "Enter" && title) { event.currentTarget.value = ""; onCreate(title); }
          if (event.key === "Escape") { event.stopPropagation(); onClose(); }
        }}
        onBlur={(event) => { if (!event.currentTarget.value.trim()) onClose(); }} />
    </span>
  );
}

/** A column switched out of metrics: its tickets are here, counted nowhere. */
export function UncountedTag() {
  return (
    <span className="lens-board-uncounted" title="Left out of every count and metric">not counted</span>
  );
}

function MoreLine({ label, all, onClick }: { label: string; all: number; onClick(): void }) {
  if (usePhoneLayout()) return <button type="button" className="lens-phone-all" onClick={onClick}>Show all {all}</button>;
  return <Button variant="quiet" size="xs" type="button" className="lens-abl-kline" onClick={onClick}><ChevronDown aria-hidden="true" className="lens-abl-i" />{label}</Button>;
}

export function Pie({ done, total }: { done: number; total: number }) {
  const c = 2 * Math.PI * 5;
  return (
    <svg className="lens-abl-pie" viewBox="0 0 14 14" aria-hidden="true">
      <circle cx="7" cy="7" r="5" fill="none" stroke="var(--lens-text-faint)" strokeOpacity=".45" strokeWidth="2.4" />
      {done ? <circle cx="7" cy="7" r="5" fill="none" stroke="var(--lens-good)" strokeWidth="2.4"
        strokeDasharray={`${(done / total) * c} ${c}`} transform="rotate(-90 7 7)" /> : null}
    </svg>
  );
}

// --- Summary strip and filter chips -----------------------------------------------

/**
 * The quick pills (C-097: All with its count, Need you, In review, Blocked,
 * Stale) and the filters. "tab": a filter chip per field; "toolbar" (the
 * project toolbar): one Filter menu holding every field; "widget": pills only.
 */
export function SummaryAndFilters({ projectId = null, counts, filter, setFilter, items, variant }: {
  /** The project whose board this is, or none. */
  projectId?: string | null;
  counts: ReturnType<typeof summaryCounts>;
  filter: ListFilter;
  setFilter(next: ListFilter): void;
  items: readonly ActionItem[];
  /** "button": the Filter alone, with every quick pill inside it. "card": the same choices, open, for a card of the phone. */
  variant: "tab" | "widget" | "toolbar" | "button" | "card";
}) {
  const chip = (key: SummaryFilter, lead: ReactNode, n: number, word: string, extra?: string) => (
    <Button key={key} data-pill={key} variant="quiet" size="xs" type="button" className={cn("lens-abl-smc", extra)} aria-pressed={filter.summary === key} aria-label={`${n} ${word}`} title={filter.summary === key ? "Click again to clear" : `Show only: ${n} ${word}`}
      onClick={() => setFilter({ ...filter, summary: filter.summary === key ? null : key })}>
      {lead}<b>{n}</b><span className="lens-abl-w">{word}</span>
    </Button>
  );
  const options = useMemo(() => filterOptions(items), [items]);
  // an owner filter value (a stored id) reads by name.
  const ownerDisplay = useTicketOwnerDisplay();
  const ownerName = (value: string) => ownerDisplay(items.find((item) => item.assignee.id === value || item.activeReview?.reviewerId === value)?.egregoreProjectId, value).name;
  const signals: ReadonlyArray<{ key: SummaryFilter; n: number; word: string; pill: ReactNode }> = [
    { key: "you", n: counts.needYou, word: "need you", pill: chip("you", <UserRound className="lens-abl-human-avatar" aria-hidden="true" />, counts.needYou, "need you") },
    { key: "review", n: counts.inReview, word: "in review", pill: chip("review", <Eye aria-hidden="true" className="lens-abl-i" />, counts.inReview, "in review") },
    { key: "blocked", n: counts.blocked, word: "blocked", pill: chip("blocked", <Ban aria-hidden="true" className="lens-abl-i" />, counts.blocked, "blocked", "lens-abl-s-blk") },
    { key: "stale", n: counts.stale, word: "stale", pill: chip("stale", <Clock aria-hidden="true" className="lens-abl-i" />, counts.stale, "stale", "lens-abl-s-stale") },
  ];
  // The toolbar keeps its pills on one row: those that do not fit fold into Filter (gate 2).
  const fold = usePillFold(variant === "toolbar", signals.length);
  const folded = variant === "button" || variant === "card" ? signals : signals.slice(fold.shown);
  // One that counts nothing is not offered, unless it is on: then it must be there to switch off.
  const quick = folded.filter(({ key, n }) => n > 0 || filter.summary === key).map(({ key, n, word }) => ({
    key, label: `${n} ${word}`, checked: filter.summary === key,
    select: () => setFilter({ ...filter, summary: filter.summary === key ? null : key }),
  }));
  if (variant === "card") return <FilterChoices filter={filter} options={options} setFilter={setFilter} quick={quick} ownerName={ownerName} />;
  if (variant === "button") return (
    <FilterMenu all label="Filter" icon={<FilterMark aria-hidden="true" />} filter={filter} options={options} setFilter={setFilter} quick={quick} ownerName={ownerName} />
  );
  return (
    <div ref={fold.box} className="lens-abl lens-abl-filters" data-variant={variant}>
      <div className="lens-abl-tb2" role="toolbar" aria-label="Summary and filters">
        <div className="lens-abl-sum">
          <Button data-pill="all" variant="quiet" size="xs" type="button" className="lens-abl-smc lens-abl-all" aria-pressed={filter.summary === null}
            aria-label={`All: ${counts.all} counted`}
            title={counts.uncounted ? `${counts.uncounted} more in columns left out of metrics` : said(projectId, "Every counted ticket")}
            onClick={() => setFilter({ ...filter, summary: null })}>
            <span className="lens-abl-w">All</span><b>{counts.all}</b>
          </Button>
          {signals.slice(0, fold.shown).map((signal) => signal.pill)}
        </div>
        {variant === "tab" ? (
          <>
            <span className="lens-abl-sep" aria-hidden="true" />
            <FilterMenu label="Type" icon={<Tag aria-hidden="true" className="lens-abl-i" />} values={options.types}
              name={(value) => value === NO_TYPE ? "No type" : value.charAt(0).toUpperCase() + value.slice(1)}
              chosen={filter.types} onChange={(types) => setFilter({ ...filter, types })} />
            <FilterMenu label="Assignee" icon={<User aria-hidden="true" className="lens-abl-i" />} values={options.assignees}
              name={(value) => value === "" ? "No one" : isPersonAssignee(value) ? `${value} (you)` : ownerName(value)}
              chosen={filter.assignees} onChange={(assignees) => setFilter({ ...filter, assignees })} />
            <FilterMenu label="Priority" icon={<Flag aria-hidden="true" className="lens-abl-i" />} values={options.priorities}
              name={(value) => PRIORITY_LABEL[value as ActionPriority]}
              chosen={filter.priorities as ReadonlySet<string>} onChange={(priorities) => setFilter({ ...filter, priorities: priorities as ReadonlySet<ActionPriority> })} />
            <FilterMenu label="Tags" icon={<Tag aria-hidden="true" className="lens-abl-i" />} values={options.tags}
              name={(value) => value} chosen={filter.tags} onChange={(tags) => setFilter({ ...filter, tags })} />
            <FilterMenu all label="Filter" icon={<Filter aria-hidden="true" className="lens-abl-i" />} filter={filter} options={options} setFilter={setFilter} ownerName={ownerName} />
          </>
        ) : variant === "toolbar" ? (
          <FilterMenu all label="Filter" icon={<Filter aria-hidden="true" className="lens-abl-i" />} filter={filter} options={options} setFilter={setFilter} quick={quick} ownerName={ownerName} />
        ) : null}
        {listFilterActive(filter) && (
          <Button variant="quiet" size="xs" type="button" className="lens-abl-clear" aria-label="Clear filters" onClick={() => setFilter(EMPTY_LIST_FILTER)}>
            <X className="lens-abl-i" aria-hidden="true" />Clear
          </Button>
        )}
      </div>
    </div>
  );
}

/**
 * How many signal pills fit on the toolbar's row: in order, each with its
 * gap, after the part that always shows (All, Filter, Clear). The rest fold into Filter.
 */
export function pillsThatFit(available: number, always: number, gap: number, widths: readonly number[]): number {
  let used = always;
  let shown = 0;
  for (const width of widths) {
    if (used + gap + width > available) break;
    used += gap + width;
    shown += 1;
  }
  return shown;
}

/**
 * Measures the toolbar's pill row and says how many signal pills to show.
 * The width is the group's own (the free width the toolbar gives it), so a
 * narrower board (a ticket in the right rail) folds more. Widths are
 * remembered once seen (a folded pill is not drawn); without a layout (no
 * width) every pill shows. It also sets the group's floor (--abl-fold-min).
 */
function usePillFold(enabled: boolean, total: number) {
  const box = useRef<HTMLDivElement>(null);
  const widths = useRef(new Map<string, number>());
  const [shown, setShown] = useState(total);
  const measure = useCallback(() => {
    const el = box.current;
    if (!enabled || !el) return;
    const row = el.querySelector<HTMLElement>(".lens-abl-tb2");
    const sum = el.querySelector<HTMLElement>(".lens-abl-sum");
    if (!row || !sum) return;
    for (const pill of el.querySelectorAll<HTMLElement>("[data-pill]")) {
      const width = pill.getBoundingClientRect().width;
      if (width) widths.current.set(pill.dataset.pill!, width);
    }
    const gap = parseFloat(getComputedStyle(sum).columnGap) || 6;
    const others = [...row.children].filter((child) => child !== sum)
      .reduce((sumWidth, child) => sumWidth + gap + child.getBoundingClientRect().width, 0);
    const always = (widths.current.get("all") ?? 0) + others;
    // The group never gets narrower than All, Filter and Clear: the toolbar
    // wraps what comes after it instead (gate 2 round 1, fix A: Filter sat under Ideas).
    // Set before reading the width, which then already honours it.
    if (always) {
      const nextMin = `${Math.ceil(always)}px`;
      if (el.style.getPropertyValue("--abl-fold-min") !== nextMin) {
        el.style.setProperty("--abl-fold-min", nextMin);
      }
    }
    const available = el.clientWidth;
    if (!available) return;
    const keys = ["you", "review", "blocked", "stale"].slice(0, total);
    const next = pillsThatFit(available, always, gap, keys.map((key) => widths.current.get(key) ?? 0));
    setShown((current) => (current === next ? current : next));
  }, [enabled, total]);
  useLayoutEffect(measure, [measure]);
  useEffect(() => {
    const el = box.current;
    if (!enabled || !el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => measure());
    observer.observe(el);
    return () => observer.disconnect();
  }, [enabled, measure]);
  return { box, shown: enabled ? shown : total };
}

type FilterMenuProps =
  | { all?: false; label: string; icon: ReactNode; values: readonly string[]; name(value: string): string; chosen: ReadonlySet<string>; onChange(next: ReadonlySet<string>): void }
  | { all: true; label: string; icon: ReactNode; filter: ListFilter; options: ReturnType<typeof filterOptions>; setFilter(next: ListFilter): void;
      /** An owner value (a stored id) as it reads. */
      ownerName?(value: string): string;
      /** Quick pills that did not fit the toolbar's row, offered here instead. */
      quick?: ReadonlyArray<{ key: string; label: string; checked: boolean; select(): void }> };

type EveryFilter = Extract<FilterMenuProps, { all: true }>;

/** Every field one can filter by, with what is chosen in it. */
function filterSections({ options, filter, setFilter, ownerName }: Pick<EveryFilter, "options" | "filter" | "setFilter" | "ownerName">) {
  return [
    { label: "Tags", values: options.tags, chosen: filter.tags, name: (v: string) => v,
      set: (tags: ReadonlySet<string>) => setFilter({ ...filter, tags }) },
    { label: "Type", values: options.types, chosen: filter.types, name: (v: string) => (v === NO_TYPE ? "No type" : v.charAt(0).toUpperCase() + v.slice(1)),
      set: (next: ReadonlySet<string>) => setFilter({ ...filter, types: next }) },
    { label: "Assignee", values: options.assignees, chosen: filter.assignees, name: (v: string) => v ? (ownerName?.(v) ?? v) : "No one",
      set: (next: ReadonlySet<string>) => setFilter({ ...filter, assignees: next }) },
    { label: "Priority", values: options.priorities, chosen: filter.priorities as ReadonlySet<string>,
      name: (v: string) => PRIORITY_LABEL[v as ActionPriority],
      set: (next: ReadonlySet<string>) => setFilter({ ...filter, priorities: next as ReadonlySet<ActionPriority> }) },
    ...options.facets.map(({ label, values }) => ({
      label: label === "Has HOLD" ? "Held in review" : label,
      values, chosen: filter.facets?.[label] ?? new Set<string>(),
      name: (v: string) => !v ? "None" : label === "Reviewer" ? ownerName?.(v) ?? "Reviewer" : label === "UI part" ? (v.toLowerCase() === "ui" ? "UI" : v.toLowerCase() === "none" ? "No UI" : v.charAt(0).toUpperCase() + v.slice(1)) : v,
      set: (next: ReadonlySet<string>) => setFilter({ ...filter, facets: { ...filter.facets, [label]: next } }),
    })),
  ];
}

/** The same choices in a card of the phone. */
function FilterChoices({ quick = [], ...every }: Pick<EveryFilter, "options" | "filter" | "setFilter" | "ownerName" | "quick">) {
  return <>
    {quick.length > 0 && <>
      <PhoneGroup title="Quick filters" />
      <PhoneMany label="Quick filters" choices={quick.map(({ key, label }) => ({ id: key, label }))}
        chosen={new Set(quick.filter((entry) => entry.checked).map((entry) => entry.key))}
        onToggle={(key) => quick.find((entry) => entry.key === key)?.select()} />
    </>}
    {filterSections(every).filter((section) => section.values.length > 0).map((section) => <Fragment key={section.label}>
      <PhoneGroup title={section.label} />
      <PhoneMany label={section.label} choices={section.values.map((value) => ({ id: value, label: section.name(value) }))}
        chosen={section.chosen} onToggle={(value) => section.set(toggled(section.chosen, value))} />
    </Fragment>)}
    {listFilterActive(every.filter) && <button type="button" className="lens-phone-all" onClick={() => every.setFilter(EMPTY_LIST_FILTER)}>Clear all</button>}
  </>;
}

/** A filter chip: a menu of the board's values, each a checkbox; set, it shows how many are chosen. */
function FilterMenu(props: FilterMenuProps) {
  const [open, setOpen] = useState(false);
  const sections = props.all ? filterSections(props)
    : [{ label: props.label, values: props.values, chosen: props.chosen, name: props.name, set: props.onChange }];
  const quick = props.all ? props.quick ?? [] : [];
  const count = sections.reduce((n, section) => n + section.chosen.size, 0) + quick.filter((entry) => entry.checked).length;
  const onMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>(
        '[role="menuitemradio"]:not(:disabled), [role="menuitemcheckbox"]:not(:disabled), .lens-abl-menu-clear:not(:disabled)',
      ),
    );
    if (items.length === 0) return;
    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      items[(current + 1 + items.length) % items.length]?.focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      items[(current - 1 + items.length) % items.length]?.focus();
    } else if (event.key === "Home") {
      event.preventDefault();
      items[0]?.focus();
    } else if (event.key === "End") {
      event.preventDefault();
      items[items.length - 1]?.focus();
    }
  };
  return (
    <div className="lens-abl-flwrap" data-all={props.all || undefined}>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button variant="quiet" size="xs" type="button" className="lens-abl-fl" data-set={count > 0 || undefined} aria-expanded={open} aria-haspopup="menu"
            title={props.all ? "Filters: type, assignee, priority, tags" : `Filter by ${props.label.toLowerCase()}`}>
            {props.icon}{!props.all && count === 1 ? props.name([...props.chosen][0]!) : props.label}
            {count > 1 || (props.all && count > 0) ? <b>{count}</b> : null}
            {!count && !props.all ? <ChevronDown className="lens-abl-i" aria-hidden="true" /> : null}
          </Button>
        </PopoverTrigger>
        <PopoverContent
          align={props.all ? "end" : "start"}
          sideOffset={6}
          collisionPadding={8}
          className="lens-abl lens-abl-menu"
          role="menu"
          aria-label={`${props.label} filter`}
          onKeyDown={onMenuKeyDown}
        >
          {quick.length ? (
            <div role="group" aria-label="Quick filters">
              <div className="lens-abl-menu-h">Quick filters</div>
              {quick.map((entry) => (
                <Button variant="quiet" size="xs" key={entry.key} type="button" role="menuitemradio" aria-checked={entry.checked}
                  className="lens-abl-menu-item" onClick={entry.select}>
                  <span className="lens-abl-check" aria-hidden="true">{entry.checked ? <Check size={12} /> : null}</span>
                  {entry.label}
                </Button>
              ))}
            </div>
          ) : null}
          {sections.filter((section) => section.values.length > 0).map((section) => (
            <div key={section.label} role="group" aria-label={section.label}>
              {props.all ? <div className="lens-abl-menu-h">{section.label}</div> : null}
              {section.values.map((value) => (
                <Button variant="quiet" size="xs" key={value || "none"} type="button" role="menuitemcheckbox" aria-checked={section.chosen.has(value)}
                  className="lens-abl-menu-item" onClick={() => section.set(toggled(section.chosen, value))}>
                  <span className="lens-abl-check" aria-hidden="true">{section.chosen.has(value) ? <Check size={12} /> : null}</span>
                  {section.name(value)}
                </Button>
              ))}
            </div>
          ))}
          {count ? <Button variant="quiet" size="xs" type="button" className="lens-abl-menu-item lens-abl-menu-clear"
            onClick={() => props.all ? props.setFilter(EMPTY_LIST_FILTER) : props.onChange(new Set())}>Clear</Button> : null}
        </PopoverContent>
      </Popover>
    </div>
  );
}

// --- The row ----------------------------------------------------------------------

/**
 * The story mark (C-108): a subtask's story, as one chip on list rows and
 * Kanban cards alike (the same component). Click opens the story.
 */
export function ParentCrumb({ parent, onOpen }: { parent?: ActionItem; onOpen: RowProps["onOpen"] }) {
  if (!parent) return null;
  const ref = parent.ref || actionDisplayTitle(parent);
  return (
    <Button variant="quiet" size="xs" type="button" className="lens-abl-crumb lens-board-story-chip"
      aria-label={`Open story ${ref}`}
      title={`Story ${ref} · ${actionDisplayTitle(parent)} (${statusLabel(parent.status, parent)})`}
      {...linkActivation((alternate, from) => onOpen(parent.id, alternate ? "popup" : "rail", from))}>
      {ref}
    </Button>
  );
}

export type RowProps = {
  item: ActionItem;
  now: number;
  signals: ReturnType<typeof listSignals>;
  discussions: ReadonlyMap<string, DiscussionState>;
  selected: boolean;
  groupedByStatus: boolean;
  widget: boolean;
  library?: boolean;
  projectName?: string;
  trackName?: string;
  widgetSubtasks?: ActionItem[];
  parent?: ActionItem;
  onOpen(id: string, target: TicketTarget, from: Element | null): void;
  onMove?(item: ActionItem, destination: ActionStatus, intent: BoardIntent): void;
  onCloseTicket?(item: ActionItem, invoker?: HTMLElement | null): void;
  onReopenTicket?(item: ActionItem): void;
  onMoveToIdeas?(item: ActionItem): void;
  /** Indent: 1 for a subtask under its story (Group by Stories). */
  level?: 0 | 1;
  /** Picking tickets for Group into a story: a click picks instead of opening. */
  pick?: { checked: boolean; onToggle(): void };
};

/** How a row opens its ticket: a click or a key beside it, a double or modified click in a window of its own. While tickets are picked, a click picks. */
export function ticketRowOpening(item: ActionItem, onOpen: RowProps["onOpen"], toggle?: () => void): HTMLAttributes<HTMLDivElement> {
  const onControl = (event: ReactMouseEvent<HTMLElement>) => Boolean((event.target as Element).closest("button, a, input, [role='menu']"));
  const open = (event: ReactMouseEvent<HTMLElement>) => {
    // The second click of a double-click opens nothing here: the double-click opens the dialog.
    if (isRepeatTicketClick(event) || onControl(event)) return;
    if (toggle) toggle();
    else onOpen(item.id, ticketTargetOf(event), event.currentTarget);
  };
  return {
    onClick: open,
    onDoubleClick: (event) => {
      if (!toggle && !onControl(event)) openTicketOnDoubleClick(item.id, onOpen, event.currentTarget);
    },
    onAuxClick: (event) => { if (event.button === 1) open(event); },
    onMouseDown: (event) => { if (event.button === 1) event.preventDefault(); },
    onKeyDown: (event) => {
      if (event.target !== event.currentTarget || (event.key !== "Enter" && event.key !== " ")) return;
      event.preventDefault();
      onOpen(item.id, event.ctrlKey || event.metaKey ? "popup" : "rail", event.currentTarget);
    },
  };
}

const KIND_WORD: Record<string, string> = { review: "In review", active: "In progress", waiting: "Blocked", not_started: "Not started", done: "Done", dropped: "Dropped" };

/** One ticket: the same cells in the same order on every line; an empty field leaves its slot empty. */
const ListRow = memo(function ListRow({
  item, now, signals, discussions, selected, groupedByStatus, widget, widgetSubtasks, parent, library, projectName, trackName, onOpen, onMove, onCloseTicket, onReopenTicket, onMoveToIdeas, level = 0, pick,
}: RowProps) {
  const phone = usePhoneLayout();
  const title = actionDisplayTitle(item);
  const kind = itemKind(item);
  const reason: NeedsYouReason | null = signals.needsYou(item);
  const stale = signals.stale(item);
  const blocked = groupedByStatus && isBlocked(item);
  const blocker = item.blocked || item.blockedByRefs?.length ? blockedTitle(item.blockedByRefs, item.egregoreProjectId) : "Blocked";
  const statusMark = blocked
    ? <span className="lens-abl-block" role="img" aria-label={blocker} title={blocker}><Ban aria-hidden="true" /></span>
    : <StatusRing status={item.status} scope={item.egregoreProjectId} />;
  const discussion = discussions.get(item.id) ?? null;
  const progress = widgetSubtasks && subtaskProgress(widgetSubtasks);
  const age = timeInStatusMs(item, now);
  const updated = now - item.updatedAt;
  const stage = libraryStageLabel(item);
  if (phone) return <PhoneTicketRow item={item} subtasks={widgetSubtasks} waiting={Boolean(reason)} place={projectName} selected={selected} pick={pick}
    onOpen={(from) => onOpen(item.id, "rail", from)} onMove={onMove}
    onCloseTicket={onCloseTicket} onReopenTicket={onReopenTicket} onMoveToIdeas={onMoveToIdeas} />;
  return (
    <TicketPresenter
      variant="row"
      className="lens-abl-row"
      role="button"
      tabIndex={0}
      aria-label={`Open ${item.ref ? `${item.ref} ` : ""}${title}`}
      data-ticket={item.id}
      data-group={library && !groupedByStatus ? item.status : undefined}
      data-status={library ? item.status : undefined}
      selected={selected}
      data-you={reason ? "true" : undefined}
      data-kind={kind}
      data-level={level}
      data-picking={pick ? "true" : undefined}
      data-has-menu={onCloseTicket && onReopenTicket ? "true" : undefined}
      {...ticketRowOpening(item, onOpen, pick?.onToggle)}
    >
      <span className="lens-abl-st" data-status-group={(!library && groupedByStatus) || undefined}>
        {pick ? (
          <input type="checkbox" className="lens-board-pick" aria-label={`Pick ${item.ref ? `${item.ref} ` : ""}${title}`}
            checked={pick.checked} onChange={pick.onToggle} />
        ) : onMove && !blocked ? (
          <ActionStatusChip ring cardTitle={title} status={item.status} scope={item.egregoreProjectId} target={item.id}
            onChange={(next, intent) => onMove(item, next, intent)} />
        ) : statusMark}
        {library && <span className="abl-stage" title={stage}>{stage}{!groupedByStatus && !countsInMetrics(item) && <UncountedTag />}</span>}
      </span>
      <span className="lens-abl-ref">{item.ref ?? ""}</span>
      <span className="lens-abl-title" title={title}>
        {!library && <ParentCrumb parent={parent} onOpen={onOpen} />}
        <span className="lens-abl-tt">{title}</span>
        {!library && <JiraChip sync={item.jira} compact />}
        {library && <span className="abl-context">
          <TaskTypeGlyph item={item} />
          <JiraChip sync={item.jira} compact />
          {reason && <span className="lens-abl-you" title={reason === "question" ? `Waiting on you: ${discussion?.from ?? "an agent"} asked` : "Waiting on you"}>YOU</span>}
          {projectName && <span>{projectName}</span>}
          <ParentCrumb parent={parent} onOpen={onOpen} />
          {trackName && <span>{trackName}</span>}
          <TicketTags item={item} />
        </span>}
      </span>
      {widget ? (
        <span className="lens-abl-widget-counts">
          {progress && <span className="lens-abl-sub"><span title={`${progress.done} of ${progress.total} subtasks done`}>
            <Pie {...progress} />{progress.done}/{progress.total}
          </span></span>}
          {discussion?.open && <Talk taskId={item.id} discussion={discussion} />}
        </span>
      ) : library ? null : <TicketTags item={item} />}
      {!library && <span className="lens-abl-state">
        {reason ? <span className="lens-abl-you" title={reason === "question" ? `Waiting on you: ${discussion?.from ?? "an agent"} asked` : "Waiting on you"}>YOU</span> : null}
      </span>}
      {!library && <span className="lens-abl-type">{taskType(item) ? <TaskTypeGlyph item={item} /> : null}</span>}
      <span className="lens-abl-prio" data-dim={item.priority === "medium" || item.priority === "low" || undefined}>
        {item.priority !== "none" ? <span role="img" title={`${PRIORITY_LABEL[item.priority]} priority`} aria-label={`${PRIORITY_LABEL[item.priority]} priority`}><PriorityGlyph priority={item.priority} /></span> : null}
        {library && PRIORITY_LABEL[item.priority]}
      </span>
      {library ? <span className="abl-owners"><Owner item={item} reviewing={kind === "review"} library /></span>
        : <Owner item={item} reviewing={kind === "review"} />}
      {library ? <span className="abl-updated" title={`${stage} for ${formatAge(age)}${stale ? " · stale" : ""}`}>
        {updated < 60_000 ? "Just now" : `${formatAge(updated)} ago`}
      </span> : <span className="lens-abl-age lens-metadata-signal" data-stale={stale || undefined}
        title={`${KIND_WORD[kind] ?? statusLabel(item.status, item)} for ${formatAge(age)}${stale ? " · stale" : ""}`}>{formatAge(age)}</span>}
      {library && <ChevronRight className="abl-arrow" aria-hidden="true" />}
      {onCloseTicket && onReopenTicket ? (
        <BoardRowMenu item={item} onCloseTicket={onCloseTicket} onReopenTicket={onReopenTicket} onMoveToIdeas={onMoveToIdeas} />
      ) : null}
    </TicketPresenter>
  );
});

export function Talk({ taskId, discussion }: { taskId: string; discussion: DiscussionState }) {
  const unread = useTaskDiscussionUnread(taskId, discussion.latestId);
  const words = [`${discussion.count} ${discussion.count === 1 ? "message" : "messages"}`];
  if (discussion.from) words.push(`last from ${discussion.from}`);
  if (unread) words.push("new since you looked");
  if (discussion.waitingOnYou) words.push("waiting on you");
  return (
    <span className="lens-abl-disc lens-metadata-signal" data-unread={unread || undefined} role="img" aria-label={words.join(", ")} title={words.join(" · ")}>
      <MessageCircle aria-hidden="true" />{discussion.count}
    </span>
  );
}

export function Owner({ item, reviewing, library }: { item: ActionItem; reviewing: boolean; library?: boolean }) {
  const ownerDisplay = useTicketOwnerDisplay();
  // Before every return: a ticket can get its owner while the list is open.
  const { snapshot: operatorProfileSnap } = useOperatorProfile();
  const id = item.assignee.id;
  const linkedReviewer = item.activeReview?.reviewerId?.trim() || "";
  const externalAssignee = !id ? readExternalAssignee(item) : null;
  if (!id && !linkedReviewer && !externalAssignee) {
    return (
      <span className="lens-abl-own" title="No owner">
        <span className="lens-abl-oav"><span className="lens-abl-av lens-abl-av-none" aria-hidden="true" /></span>
        <span className="lens-abl-nm" data-none="true">{library ? "Unassigned" : "no one"}</span>
      </span>
    );
  }
  if (!id && externalAssignee) {
    const extSeed = externalAssignee.displayName || "Jira user";
    const extIdentity = identiconMark(extSeed);
    return (
      <span className="lens-abl-own" title={`${extSeed} (from Jira)`}
        style={{ "--board-owner": extIdentity.color } as React.CSSProperties}>
        <span className="lens-abl-oav">
          {externalAssignee.avatarUrl ? (
            <img src={externalAssignee.avatarUrl} alt="" className="lens-abl-av" referrerPolicy="no-referrer" />
          ) : (
            <Identicon seed={extSeed} className="lens-abl-av" />
          )}
        </span>
        <span className="lens-abl-nm">{extSeed}</span>
      </span>
    );
  }
  // D6: when an active review round links a reviewer via `reviewed_by`,
  // project that reviewer separately from the builder (`assignee`).
  const reviewerBadge = linkedReviewer ? <LinkedReviewer reviewer={linkedReviewer} /> : null;
  if (!id && reviewerBadge) return reviewerBadge;
  const you = isPersonAssignee(id);
  const operatorProfile = operatorProfileSnap.connected ? operatorProfileSnap.profile : null;
  // an agent owner reads by name; an unknown agent shows its id only on hover.
  const shown = you ? null : ownerDisplay(item.egregoreProjectId, id);
  const name = you ? (operatorProfile?.name || "you") : shown!.name;
  const hover = you ? name : shown!.title;
  // Legacy fallback when no reviewed_by link exists yet.
  const eye = reviewing && !you && !linkedReviewer;
  const seed = you ? (operatorProfile?.id || "You") : agentFaceSeed(name, id);
  const identity = identiconMark(seed);
  const face = (
    <span className="lens-abl-own" title={eye ? `In review with ${hover}` : `Owner: ${hover}`}
      style={{ "--board-owner": identity.color } as React.CSSProperties}>
      <span className="lens-abl-oav">
        {you && operatorProfile ? (
          <OperatorFace avatar={operatorProfile.avatar} identityId={operatorProfile.id} name={operatorProfile.name} size={18} className="lens-abl-av" />
        ) : (
          <Identicon seed={seed} className="lens-abl-av" />
        )}
        {eye ? <i className="lens-abl-rv lens-identity-signal" aria-hidden="true"><Eye /></i> : null}
      </span>
      <span className="lens-abl-nm">{name}</span>
    </span>
  );
  const ownerNode = you ? face : (
    <PeekFor openOnClick person={{ name: shown!.unknown ? id : shown!.name, role: said(item.egregoreProjectId, "Owner of this ticket"), projectId: item.egregoreProjectId || null }}>
      {face}
    </PeekFor>
  );
  if (!reviewerBadge || linkedReviewer === id) return ownerNode;
  return (
    <>
      {ownerNode}
      {reviewerBadge}
    </>
  );
}


export function LibraryColumns({ projectId }: { projectId: string | null }) {
  return <div className="abl-columns" aria-hidden="true">
    <span>ID</span><span>{said(projectId, "Ticket")}</span><span>Stage</span><span>Priority</span><span>Owner</span><span>Updated</span>
  </div>;
}
