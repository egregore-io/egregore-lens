// The Action Board list, redrawn (Earl approved 2026-11-25; mock-ups in
// ~/Downloads/temp/action-board-list-mockups, screens 02 to 08 and 17): one
// 34 px line per ticket in fixed columns that align down the whole list
// (caret, ring, number, title, [latest update from 1200 px], state,
// subtasks, talk, type, priority, owner, age), two lines only in Needs you.
// A click opens the ticket (the rail; Ctrl or middle click the pop-up) and
// the row stays collapsed, outlined as the open one; a story's caret
// unfolds its subtasks as rows in the same columns. Groups by status
// (Needs you pinned, then by attention; finished folded), assignee or story.
import { ActionItemLatestUpdateMark } from "./ActionBoardLatestUpdateMark";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import {
  Ban, ChevronDown, ChevronRight, Clock, Eye, Filter, Flag, Layers, MessageCircle, Tag, User,
} from "lucide-react";
import { Identicon } from "@/ui/design/primitives";
import { cn } from "@/lib/utils";
import type { ActionTrack } from "@/runtime/types/projects";
import { PeekFor, ProjectReferenceScope, ReferenceText, useTaskDiscussionSummaryMap, useTaskDiscussionUnread } from "@/ui/extensions/host";
import {
  PRIORITY_LABEL,
  actionDisplayTitle,
  statusLabel,
  storyCards,
  taskType,
  type ActionItem,
  type ActionPriority,
  type ActionStatus,
} from "./actionBoardModel";
import {
  EMPTY_LIST_FILTER,
  NO_TYPE,
  assigneeGroups,
  discussionState,
  filterListItems,
  filterOptions,
  formatAge,
  isBlocked,
  isPersonAssignee,
  listChildren,
  listFilterActive,
  listSignals,
  nowLine,
  updateLine,
  statusGroups,
  storyGroups,
  subtaskProgress,
  subtaskRows,
  summaryCounts,
  timeInStatusMs,
  type DiscussionState,
  type ListContext,
  type ListFilter,
  type ListGroup,
  type NeedsYouReason,
  type SummaryFilter,
} from "./actionBoardListModel";
import { BoardGestureRefused, NO_DONE_COLUMN, captureBoardIntent, isDone, itemKind, reportBoardGesture, useActionColumnsRevision, useActionColumnScopes, type BoardIntent } from "./actionBoardColumns";
import { backendRefusalText } from "./actionBoardStore";
import { PriorityGlyph, StatusRing } from "./ActionBoardShared";
import { TaskTypeGlyph } from "./ActionBoardTaskOpen";
import { semanticDestination } from "./ActionBoardViews";
import { ticketTargetOf, type TicketTarget } from "./actionBoardTicketOpen";
import "./action-board-list.css";

export type ListGrouping = "status" | "assignee" | "story";

export function listGrouping(value: unknown): ListGrouping {
  return value === "assignee" || value === "story" ? value : "status";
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
  /** The tickets the board's search and track keep (subtasks included). */
  items: readonly ActionItem[];
  /** The whole board (a story shows its subtasks even when the search kept only it). */
  allItems?: readonly ActionItem[];
  /** A project board's scope, or null for the global board. */
  scope?: string | null;
  grouping?: ListGrouping;
  /** The project's tracks (Story grouping). */
  tracks?: readonly ActionTrack[];
  /** The ticket open in the rail or pop-up: its row is outlined. */
  openId: string | null;
  /** Open a ticket where the click asked (rail, or pop-up on Ctrl or middle click). */
  onOpen(id: string, target: TicketTarget, from: Element | null): void;
  /** A refusal rejects: the list says why. */
  onMove?(id: string, status: ActionStatus, intent: BoardIntent): void | Promise<void>;
  /** The Overview widget: the list and the counts only (no filters). */
  variant?: "tab" | "widget";
  /** Widget: the most rows drawn per group before "N more". */
  rowCap?: number;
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
  items, allItems, scope = null, grouping = "status", tracks = [], openId, onOpen, onMove, variant = "tab", rowCap,
}: ActionBoardListProps) {
  // The board's own tickets: a project board counts and offers only its project's (the store holds every project's).
  const whole = useMemo(() => {
    const all = allItems ?? items;
    return scope === null ? all : all.filter((item) => (item.egregoreProjectId || "") === scope);
  }, [allItems, items, scope]);
  useActionColumnScopes(scope === null ? whole.map((item) => item.egregoreProjectId || "") : [scope]);
  const columnsRevision = useActionColumnsRevision();
  const ctx = useListContext(scope);
  const { now, discussions } = ctx;
  const [filter, setFilter] = useState<ListFilter>(EMPTY_LIST_FILTER);
  const [error, setError] = useState<string | null>(null);

  const kept = useMemo(() => filterListItems(items, filter, ctx), [items, filter, ctx]);
  const { cards, revealed } = useMemo(() => storyCards(kept, whole), [kept, whole]);
  const groups = useMemo(() => {
    if (grouping === "assignee") return assigneeGroups(kept, ctx);
    if (grouping === "story") return storyGroups(cards, whole, tracks, ctx);
    return statusGroups(cards, whole, ctx);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [grouping, kept, cards, whole, tracks, ctx, columnsRevision]);
  const counts = useMemo(() => summaryCounts(whole, ctx), [whole, ctx]);
  const signals = useMemo(() => listSignals(ctx), [ctx]);
  const kids = useMemo(() => listChildren(whole), [whole]);
  const byId = useMemo(() => new Map(whole.map((item) => [item.id, item])), [whole]);
  const folds = useFolds(scope);
  // Stories unfolded, and "N more" lines opened (in memory).
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  const [closed, setClosed] = useState<ReadonlySet<string>>(() => new Set());
  const isOpen = (key: string, byDefault = false) => (byDefault ? !closed.has(key) : open.has(key));
  const flip = (key: string, byDefault = false) => {
    if (byDefault) setClosed((current) => toggled(current, key));
    else setOpen((current) => toggled(current, key));
  };

  // Stable callbacks for the memoised rows: a selection change re-renders only the two rows it
  // touches, not all 300 (hand check 2026-11-25: "clicking is clunky").
  const latest = useRef({ onOpen, onMove, revealed, flip });
  latest.current = { onOpen, onMove, revealed, flip };
  const openRow = useCallback<RowProps["onOpen"]>((id, target, from) => latest.current.onOpen(id, target, from), []);
  const caretRow = useCallback((id: string) => latest.current.flip(id, latest.current.revealed.has(id)), []);
  const move = useCallback((item: ActionItem) => {
    const onMove = latest.current.onMove;
    if (!onMove) return;
    const intent = captureBoardIntent(item.egregoreProjectId || "", item.id);
    const destination = semanticDestination(item, isDone(item));
    setError(null);
    const pending = destination instanceof BoardGestureRefused
      ? Promise.reject(destination)
      : destination === null
        ? Promise.reject(new BoardGestureRefused(NO_DONE_COLUMN, false))
        : Promise.resolve(onMove(item.id, destination, intent));
    reportBoardGesture(intent, pending, setError, backendRefusalText);
  }, []);

  const rowProps = { now, signals, discussions, kids, onOpen: openRow, onMove: onMove ? move : undefined };

  // A story and, when unfolded, its subtasks: rows in the same columns, a level in.
  const tree = (item: ActionItem, level: number, crumb: boolean, seen: ReadonlySet<string> = new Set(), twoLine = false): ReactNode => {
    const children = (kids.get(item.id) ?? []).filter((child) => !seen.has(child.id));
    const unfolded = children.length > 0 && isOpen(item.id, revealed.has(item.id));
    const row = (
      <ListRow key={item.id} item={item} level={level} {...rowProps} twoLine={twoLine} selected={openId === item.id}
        parentRef={crumb && item.parent_id ? byId.get(item.parent_id)?.ref ?? null : null}
        caret={children.length ? (unfolded ? "open" : "closed") : null}
        onCaret={caretRow} />
    );
    if (!unfolded) return row;
    const parts = subtaskRows(children);
    const below = new Set([...seen, item.id]);
    const moreKey = `${item.id}:more`;
    const foldKey = `${item.id}:finished`;
    const finished = [...parts.done, ...parts.dropped];
    return (
      <div key={item.id} className="lens-abl-node">
        {row}
        <div className="lens-abl-kids" style={{ "--lvl": level + 1 } as React.CSSProperties}>
          {parts.live.map((child) => tree(child, level + 1, false, below))}
          {parts.more.length ? (isOpen(moreKey)
            ? parts.more.map((child) => tree(child, level + 1, false, below))
            : <MoreLine label={`${parts.more.length} more`} rings={parts.more} onClick={() => flip(moreKey)} />) : null}
          {finished.length ? (isOpen(foldKey)
            ? finished.map((child) => tree(child, level + 1, false, below))
            : <MoreLine folded label={[parts.done.length ? `${parts.done.length} done` : "", parts.dropped.length ? `${parts.dropped.length} dropped` : ""].filter(Boolean).join(" · ")}
              onClick={() => flip(foldKey)} />) : null}
        </div>
      </div>
    );
  };

  const list = (
    <div className="lens-abl" data-variant={variant} data-grouping={grouping}>
      <SummaryAndFilters counts={counts} filter={filter} setFilter={setFilter} items={whole} variant={variant} />
      {error ? <p className="lens-board-columns-error" role="alert">{error}</p> : null}
      {groups.length === 0 ? <p className="lens-abl-empty">{listFilterActive(filter) ? "No tickets match these filters." : "No tickets."}</p> : null}
      {groups.map((group) => {
        const folded = folds.isFolded(group);
        const restKey = `${group.id}:rest`;
        const capped = rowCap !== undefined && group.rows.length > rowCap;
        const shown = capped && !isOpen(`${group.id}:cap`) ? group.rows.slice(0, rowCap) : group.rows;
        return (
          <section key={group.id} className="lens-abl-group" data-group={group.id} data-kind={group.kind} data-folded={folded || undefined}>
            <GroupHeader group={group} folded={folded} scope={scope} onToggle={() => folds.toggle(group)} />
            {folded ? null : (
              <div className="lens-abl-body">
                {shown.map((item) => tree(item, 0, group.kind === "assignee" || group.kind === "you", new Set(), group.kind === "you"))}
                {capped && !isOpen(`${group.id}:cap`) ? (
                  <MoreLine label={`${group.rows.length - rowCap!} more`} onClick={() => flip(`${group.id}:cap`)} />
                ) : null}
                {group.rest.length ? (isOpen(restKey)
                  ? group.rest.map((item) => tree(item, 0, group.kind === "assignee"))
                  : <MoreLine label={group.restLabel ?? `${group.rest.length} more`} rings={group.rest} onClick={() => flip(restKey)} />) : null}
              </div>
            )}
          </section>
        );
      })}
    </div>
  );
  return <ProjectReferenceScope projectId={scope}>{list}</ProjectReferenceScope>;
}

function toggled(set: ReadonlySet<string>, key: string): ReadonlySet<string> {
  const next = new Set(set);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}

// --- Header pieces ------------------------------------------------------------

function GroupHeader({ group, folded, scope, onToggle }: { group: ListGroup; folded: boolean; scope: string | null; onToggle(): void }) {
  const lead = group.kind === "you"
    ? <span className="lens-abl-you" aria-hidden="true">YOU</span>
    : group.kind === "status" && group.status
      ? <StatusRing status={group.status} scope={scope ?? ""} />
      : group.kind === "assignee"
        ? (group.assignee ? <Identicon seed={isPersonAssignee(group.assignee) ? "You" : group.assignee} className="lens-abl-av" /> : <span className="lens-abl-av lens-abl-av-none" aria-hidden="true" />)
        : <Layers aria-hidden="true" className="lens-abl-i" />;
  const label = <span className="lens-abl-gn" title={group.label}>{group.label}</span>;
  const { marks } = group;
  return (
    <header className="lens-abl-gh" onClick={onToggle}>
      <button type="button" className="lens-abl-gcar" aria-expanded={!folded}
        aria-label={`${folded ? "Unfold" : "Fold"} ${group.label}`}
        onClick={(event) => { event.stopPropagation(); onToggle(); }}>
        <ChevronRight aria-hidden="true" />
      </button>
      {scope && group.kind === "assignee" && group.assignee && !isPersonAssignee(group.assignee) ? (
        <PeekFor openOnClick person={{ name: group.assignee, role: "Task owner", projectId: scope }}>
          <span className="lens-abl-own">{lead}{label}</span>
        </PeekFor>
      ) : <>{lead}{group.trackRef ? <span className="lens-abl-trk">{group.trackRef}</span> : null}{label}</>}
      <span className="lens-abl-gc">{group.count}</span>
      <span className="lens-abl-gm">
        {marks.progress ? (
          <span className="lens-abl-g1" title={`${marks.progress.done} of ${marks.progress.total} tickets done`}>
            <Pie done={marks.progress.done} total={marks.progress.total} />{marks.progress.done}/{marks.progress.total}
          </span>
        ) : null}
        {marks.byStatus?.map(([status, count]) => (
          <span key={status} className="lens-abl-g1" title={`${count} ${statusLabel(status).toLowerCase()}`}>
            <StatusRing status={status} scope={scope ?? ""} />{count}
          </span>
        ))}
        {marks.blocked && group.kind !== "status" ? <BlockedCount n={marks.blocked} /> : null}
        {marks.blocked && group.kind === "status" && group.status && itemKind({ status: group.status, egregoreProjectId: scope ?? "" }) !== "waiting" ? <BlockedCount n={marks.blocked} /> : null}
        {marks.stale ? <span className="lens-abl-g1" title={`${marks.stale} stale`}><span className="lens-abl-stale-dot" aria-hidden="true" />{marks.stale}</span> : null}
        {marks.tag ? <span className="lens-abl-tag" title={marks.tag === "idle" ? "Nothing in progress or in review" : "Nothing in progress: only reviewing"}>{marks.tag}</span> : null}
      </span>
      {group.note ? <span className="lens-abl-gnote">{group.note}</span> : null}
    </header>
  );
}

function BlockedCount({ n }: { n: number }) {
  return <span className="lens-abl-g1" title={`${n} blocked`}><span className="lens-abl-mk" data-mark="blocked"><Ban aria-hidden="true" /></span>{n}</span>;
}

function MoreLine({ label, rings, folded = false, onClick }: { label: string; rings?: readonly ActionItem[]; folded?: boolean; onClick(): void }) {
  const counts = new Map<string, number>();
  for (const item of rings ?? []) counts.set(item.status, (counts.get(item.status) ?? 0) + 1);
  return (
    <button type="button" className="lens-abl-kline" data-folded={folded || undefined} onClick={onClick}>
      {folded ? <ChevronRight aria-hidden="true" className="lens-abl-i" /> : <ChevronDown aria-hidden="true" className="lens-abl-i" />}
      <span>{label}</span>
      {counts.size ? (
        <span className="lens-abl-rings">
          {[...counts].map(([status, count]) => (
            <span key={status}><StatusRing status={status} scope={rings![0]!.egregoreProjectId} />{count}</span>
          ))}
        </span>
      ) : null}
    </button>
  );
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

function SummaryAndFilters({ counts, filter, setFilter, items, variant }: {
  counts: ReturnType<typeof summaryCounts>;
  filter: ListFilter;
  setFilter(next: ListFilter): void;
  items: readonly ActionItem[];
  variant: "tab" | "widget";
}) {
  const chip = (key: SummaryFilter, lead: ReactNode, n: number, word: string, extra?: string) => (
    <button type="button" className={cn("lens-abl-smc", extra)} data-on={filter.summary === key || undefined}
      aria-pressed={filter.summary === key} title={`Show only: ${n} ${word}`}
      onClick={() => setFilter({ ...filter, summary: filter.summary === key ? null : key })}>
      {lead}<b>{n}</b><span className="lens-abl-w">{word}</span>
    </button>
  );
  const options = useMemo(() => filterOptions(items), [items]);
  return (
    <div className="lens-abl-tb2" role="toolbar" aria-label="Summary and filters">
      <div className="lens-abl-sum">
        {chip("you", <span className="lens-abl-you" aria-hidden="true">YOU</span>, counts.needYou, "need you", "lens-abl-s-you")}
        {chip("review", <StatusRing status="in_review" />, counts.inReview, "in review")}
        {chip("blocked", <Ban aria-hidden="true" className="lens-abl-i" />, counts.blocked, "blocked", "lens-abl-s-blk")}
        {chip("stale", <Clock aria-hidden="true" className="lens-abl-i" />, counts.stale, "stale", "lens-abl-s-stale")}
      </div>
      {variant === "tab" ? (
        <>
          <span className="lens-abl-sep" aria-hidden="true" />
          <FilterMenu label="Type" icon={<Tag aria-hidden="true" className="lens-abl-i" />} values={options.types}
            name={(value) => value === NO_TYPE ? "No type" : value.charAt(0).toUpperCase() + value.slice(1)}
            chosen={filter.types} onChange={(types) => setFilter({ ...filter, types })} />
          <FilterMenu label="Assignee" icon={<User aria-hidden="true" className="lens-abl-i" />} values={options.assignees}
            name={(value) => value === "" ? "No one" : isPersonAssignee(value) ? `${value} (you)` : value}
            chosen={filter.assignees} onChange={(assignees) => setFilter({ ...filter, assignees })} />
          <FilterMenu label="Priority" icon={<Flag aria-hidden="true" className="lens-abl-i" />} values={options.priorities}
            name={(value) => PRIORITY_LABEL[value as ActionPriority]}
            chosen={filter.priorities as ReadonlySet<string>} onChange={(priorities) => setFilter({ ...filter, priorities: priorities as ReadonlySet<ActionPriority> })} />
          <FilterMenu all label="Filter" icon={<Filter aria-hidden="true" className="lens-abl-i" />} filter={filter} options={options} setFilter={setFilter} />
        </>
      ) : null}
    </div>
  );
}

type FilterMenuProps =
  | { all?: false; label: string; icon: ReactNode; values: readonly string[]; name(value: string): string; chosen: ReadonlySet<string>; onChange(next: ReadonlySet<string>): void }
  | { all: true; label: string; icon: ReactNode; filter: ListFilter; options: ReturnType<typeof filterOptions>; setFilter(next: ListFilter): void };

/** A filter chip: a menu of the board's values, each a checkbox; set, it shows how many are chosen. */
function FilterMenu(props: FilterMenuProps) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (event: PointerEvent) => {
      if (!ref.current?.contains(event.target as Node)) setOpen(false);
    };
    window.addEventListener("pointerdown", close);
    return () => window.removeEventListener("pointerdown", close);
  }, [open]);
  const sections = props.all
    ? [
      { label: "Type", values: props.options.types, chosen: props.filter.types, name: (v: string) => (v === NO_TYPE ? "No type" : v),
        set: (next: ReadonlySet<string>) => props.setFilter({ ...props.filter, types: next }) },
      { label: "Assignee", values: props.options.assignees, chosen: props.filter.assignees, name: (v: string) => v || "No one",
        set: (next: ReadonlySet<string>) => props.setFilter({ ...props.filter, assignees: next }) },
      { label: "Priority", values: props.options.priorities, chosen: props.filter.priorities as ReadonlySet<string>,
        name: (v: string) => PRIORITY_LABEL[v as ActionPriority],
        set: (next: ReadonlySet<string>) => props.setFilter({ ...props.filter, priorities: next as ReadonlySet<ActionPriority> }) },
    ]
    : [{ label: props.label, values: props.values, chosen: props.chosen, name: props.name, set: props.onChange }];
  const count = sections.reduce((n, section) => n + section.chosen.size, 0);
  return (
    <div ref={ref} className="lens-abl-flwrap" data-all={props.all || undefined}>
      <button type="button" className="lens-abl-fl" data-set={count > 0 || undefined} aria-expanded={open} aria-haspopup="menu"
        title={props.all ? "Filters: type, assignee, priority" : `Filter by ${props.label.toLowerCase()}`}
        onClick={() => setOpen(!open)}>
        {props.icon}{props.label}{count ? <b>{count}</b> : null}
      </button>
      {open ? (
        <div className="lens-abl-menu" role="menu" aria-label={`${props.label} filter`}>
          {sections.map((section) => (
            <div key={section.label} role="group" aria-label={section.label}>
              {props.all ? <div className="lens-abl-menu-h">{section.label}</div> : null}
              {section.values.map((value) => (
                <button key={value || "none"} type="button" role="menuitemcheckbox" aria-checked={section.chosen.has(value)}
                  className="lens-abl-menu-item" onClick={() => section.set(toggled(section.chosen, value))}>
                  <span className="lens-abl-check" aria-hidden="true">{section.chosen.has(value) ? "✓" : ""}</span>
                  {section.name(value)}
                </button>
              ))}
            </div>
          ))}
          {count ? <button type="button" className="lens-abl-menu-item lens-abl-menu-clear"
            onClick={() => sections.forEach((section) => section.set(new Set()))}>Clear</button> : null}
        </div>
      ) : null}
    </div>
  );
}

// --- The row ----------------------------------------------------------------------

type RowProps = {
  item: ActionItem;
  level: number;
  now: number;
  signals: ReturnType<typeof listSignals>;
  discussions: ReadonlyMap<string, DiscussionState>;
  kids: ReadonlyMap<string, ActionItem[]>;
  selected: boolean;
  caret: "open" | "closed" | null;
  onCaret(id: string): void;
  parentRef?: string | null;
  twoLine?: boolean;
  onOpen(id: string, target: TicketTarget, from: Element | null): void;
  onMove?(item: ActionItem): void;
};

const KIND_WORD: Record<string, string> = { review: "In review", active: "In progress", waiting: "Blocked", not_started: "Not started", done: "Done", dropped: "Dropped" };

/** One ticket: the same cells in the same order on every line; an empty field leaves its slot empty. */
const ListRow = memo(function ListRow({
  item, level, now, signals, discussions, kids, selected, caret, onCaret, parentRef, twoLine = false, onOpen, onMove,
}: RowProps) {
  const title = actionDisplayTitle(item);
  const kind = itemKind(item);
  const reason: NeedsYouReason | null = signals.needsYou(item);
  const stale = signals.stale(item);
  const blocked = isBlocked(item);
  const discussion = discussions.get(item.id) ?? null;
  const progress = subtaskProgress(kids.get(item.id) ?? []);
  const update = nowLine(item);
  // The second line is the latest real update from the Updates log, plain and one line; none, no line.
  const second = twoLine ? updateLine(item) : null;
  const age = timeInStatusMs(item, now);
  const done = isDone(item);
  const open = (event: ReactMouseEvent<HTMLElement>) => {
    if ((event.target as Element).closest("button, a, input, [role='menu']")) return;
    onOpen(item.id, ticketTargetOf(event), event.currentTarget);
  };
  const row = (
    <div
      className="lens-abl-row"
      role="button"
      tabIndex={0}
      aria-label={`Open ${item.ref ? `${item.ref} ` : ""}${title}`}
      data-ticket={item.id}
      data-selected={selected || undefined}
      data-you={reason ? "true" : undefined}
      data-kind={kind}
      data-level={level}
      style={level ? ({ "--lvl": level } as React.CSSProperties) : undefined}
      onClick={open}
      onAuxClick={(event) => { if (event.button === 1) open(event); }}
      onMouseDown={(event) => { if (event.button === 1) event.preventDefault(); }}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget || (event.key !== "Enter" && event.key !== " ")) return;
        event.preventDefault();
        onOpen(item.id, event.ctrlKey || event.metaKey ? "popup" : "rail", event.currentTarget);
      }}
    >
      <span className="lens-abl-car">
        {caret ? (
          <button type="button" data-open={caret === "open" || undefined} aria-expanded={caret === "open"}
            aria-label={`${caret === "open" ? "Hide" : "Show"} subtasks of ${item.ref ?? title}`} onClick={() => onCaret(item.id)}>
            <ChevronRight aria-hidden="true" />
          </button>
        ) : null}
      </span>
      <span className="lens-abl-st">
        {onMove ? (
          <button type="button" title={done ? "Reopen" : "Mark done"} aria-label={done ? `Reopen ${title}` : `Mark ${title} done`}
            onClick={() => onMove(item)}>
            <StatusRing status={item.status} scope={item.egregoreProjectId} />
          </button>
        ) : <StatusRing status={item.status} scope={item.egregoreProjectId} />}
      </span>
      <span className="lens-abl-ref">{item.ref ?? ""}</span>
      <span className="lens-abl-title" title={title}>
        {parentRef ? <span className="lens-abl-crumb" title={`Subtask of ${parentRef}`}>{parentRef}<ChevronRight aria-hidden="true" /></span> : null}
        <span className="lens-abl-tt">{title}</span>
      </span>
      {/* References in it are chips, compact, on the one line (hand check 2026-11-25: raw "!T-25"). */}
      <span className="lens-abl-now" title={update ?? undefined}>{update ? <span className="lens-abl-nt"><ReferenceText text={update} /></span> : null}</span>
      <span className="lens-abl-state">
        {reason ? <span className="lens-abl-you" title={reason === "question" ? `Waiting on you: ${discussion?.from ?? "an agent"} asked` : "Waiting on you"}>YOU</span>
          : blocked ? <span className="lens-abl-mk" data-mark="blocked" title={item.metadata.waiting_on ? `Blocked: waiting on ${String(item.metadata.waiting_on)}` : "Blocked"}><Ban aria-hidden="true" /></span>
          // A closed row carries its latest update as a coloured mark (T-278).
          : done && item.latestUpdate ? <ActionItemLatestUpdateMark item={item} />
          : null}
      </span>
      <span className="lens-abl-sub">
        {progress ? <span data-full={progress.done === progress.total || undefined} title={`${progress.done} of ${progress.total} subtasks done`}>
          <Pie done={progress.done} total={progress.total} />{progress.done}/{progress.total}
        </span> : null}
      </span>
      <span className="lens-abl-talk">{discussion?.open ? <Talk taskId={item.id} discussion={discussion} /> : null}</span>
      <span className="lens-abl-type">{taskType(item) ? <TaskTypeGlyph item={item} /> : null}</span>
      <span className="lens-abl-prio" data-dim={item.priority === "medium" || item.priority === "low" || undefined}>
        {item.priority !== "none" ? <span role="img" title={`${PRIORITY_LABEL[item.priority]} priority`} aria-label={`${PRIORITY_LABEL[item.priority]} priority`}><PriorityGlyph priority={item.priority} /></span> : null}
      </span>
      <Owner item={item} reviewing={kind === "review"} />
      <span className="lens-abl-age" data-stale={stale || undefined}
        title={`${KIND_WORD[kind] ?? statusLabel(item.status, item)} for ${formatAge(age)}${stale ? " · stale" : ""}`}>{formatAge(age)}</span>
    </div>
  );
  if (!twoLine || !second) return row;
  return (
    <div className="lens-abl-r2" data-selected={selected || undefined}>
      {row}
      <div className="lens-abl-l2" title={second}>
        <span className="lens-abl-nt">{second}</span>
      </div>
    </div>
  );
});

export function Talk({ taskId, discussion }: { taskId: string; discussion: DiscussionState }) {
  const unread = useTaskDiscussionUnread(taskId, discussion.latestId);
  const words = [`${discussion.count} ${discussion.count === 1 ? "message" : "messages"}`];
  if (discussion.from) words.push(`last from ${discussion.from}`);
  if (unread) words.push("new since you looked");
  if (discussion.waitingOnYou) words.push("waiting on you");
  return (
    <span className="lens-abl-disc" data-unread={unread || undefined} role="img" aria-label={words.join(", ")} title={words.join(" · ")}>
      <MessageCircle aria-hidden="true" />{discussion.count}
    </span>
  );
}

export function Owner({ item, reviewing }: { item: ActionItem; reviewing: boolean }) {
  const id = item.assignee.id;
  if (!id) {
    return (
      <span className="lens-abl-own" title="No owner">
        <span className="lens-abl-oav"><span className="lens-abl-av lens-abl-av-none" aria-hidden="true" /></span>
        <span className="lens-abl-nm" data-none="true">no one</span>
      </span>
    );
  }
  const you = isPersonAssignee(id);
  const name = you ? "you" : id;
  // In review: the owner is the reviewer (the eye), unless it is the person.
  const eye = reviewing && !you;
  const face = (
    <span className="lens-abl-own" title={eye ? `In review with ${name}` : `Owner: ${name}`}>
      <span className="lens-abl-oav">
        <Identicon seed={you ? "You" : id} className="lens-abl-av" />
        {eye ? <i className="lens-abl-rv" aria-hidden="true"><Eye /></i> : null}
      </span>
      <span className="lens-abl-nm">{name}</span>
    </span>
  );
  return you ? face : (
    <PeekFor openOnClick person={{ name: id, role: "Owner of this task", projectId: item.egregoreProjectId || null }}>
      {face}
    </PeekFor>
  );
}
