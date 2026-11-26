// The Action Board list, redrawn (Earl approved 2026-11-25; mock-ups in
// ~/Downloads/temp/action-board-list-mockups): everything a row or group
// shows, derived from the store's real data only. No mark is made up:
// "held" and "passed" have no stored field and are not drawn; "blocked" is
// a ticket in a column of the waiting kind (the board's Blocked column);
// time in status is the store's `statusChangedAt`.
import type { ActionTrack } from "@/runtime/types/projects";
/** What the list reads of a task's discussion summary (C39), structurally: the board never imports the comments port. */
export type TaskDiscussionSummaryLike = {
  count: number;
  state?: string;
  latest: { id: string; preview: string; author: unknown } | null;
};
import { statusColumns } from "./BoardColumnsViewport";
import { columnsFor, itemKind, type ActionColumnKind } from "./actionBoardColumns";
import {
  PRIORITY_LABEL,
  byTriageOrder,
  statusLabel,
  statusSince,
  taskType,
  type ActionItem,
  type ActionPriority,
} from "./actionBoardModel";
import { descriptionPreviewText } from "./taskDescriptionText";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

// Who "you" is: the one rule, shared with the Overview's Actionables.
export { PERSON_ASSIGNEES, isPersonAssignee } from "@/ui/extensions/host";
import { entryAsksPerson, isPersonAssignee, ticketWaitsOnPerson } from "@/ui/extensions/host";

/** What a ticket's discussion tells the list (C39 summaries): its count, whether it is open, and whether it waits on the person. */
export type DiscussionState = {
  count: number;
  open: boolean;
  /** Open, and the latest entry was addressed to the person, who has not answered since (the Actionables' rule). */
  waitingOnYou: boolean;
  latestId: string | null;
  preview: string | null;
  from: string | null;
};

export function discussionState(summary: TaskDiscussionSummaryLike | null | undefined): DiscussionState | null {
  if (!summary || !summary.count) return null;
  const open = summary.state !== "closed";
  const author = summary.latest?.author as { kind?: string; label?: string } | undefined;
  return {
    count: summary.count,
    open,
    waitingOnYou: entryAsksPerson(summary.state, summary.latest),
    latestId: summary.latest?.id ?? null,
    preview: summary.latest?.preview ?? null,
    from: author?.label || null,
  };
}

export type NeedsYouReason = "owner" | "question";

const OPEN_KINDS: ReadonlySet<ActionColumnKind> = new Set(["not_started", "active", "waiting", "review"]);

/**
 * Why a ticket waits on the person, or null: the Overview's Actionables rule,
 * from the same source. A ticket assigned to the person that is not done or
 * dropped, or an open ticket whose discussion's last entry was addressed to
 * the person and not answered. An agent's note sent to nobody never counts.
 */
export function needsYouReason(item: ActionItem, discussion: DiscussionState | null | undefined, now = Date.now()): NeedsYouReason | null {
  const kind = itemKind(item);
  if (ticketWaitsOnPerson(item, now)) return "owner";
  if (OPEN_KINDS.has(kind) && discussion?.waitingOnYou) return "question";
  return null;
}

export function timeInStatusMs(item: ActionItem, now: number): number {
  return Math.max(0, now - statusSince(item));
}

export function formatAge(ms: number): string {
  const at = Math.max(ms, MINUTE);
  if (at < HOUR) return `${Math.floor(at / MINUTE)}m`;
  if (at < DAY) return `${Math.floor(at / HOUR)}h`;
  return `${Math.floor(at / DAY)}d`;
}

/** Stale (amber): in review over 4.5 h, in progress over a day, waiting on the person over 4 h. */
export function isStale(item: ActionItem, now: number, needsYou: boolean): boolean {
  const kind = itemKind(item);
  if (!OPEN_KINDS.has(kind)) return false;
  const age = timeInStatusMs(item, now);
  if (needsYou) return age > 4 * HOUR;
  if (kind === "review") return age > 4.5 * HOUR;
  if (kind === "active") return age > DAY;
  return false;
}

// Blocked: in the waiting column, or held by an unfinished `blocked_by` link (T-269).
export const isBlocked = (item: ActionItem) => itemKind(item) === "waiting" || item.blocked === true;

/** The description's "Now:" line (the board's four-part shape), clean, or null. */
export function nowLine(item: Pick<ActionItem, "description">): string | null {
  for (const raw of item.description.split(/\r?\n/)) {
    const line = raw.trim();
    if (!/^(\*\*|__)?now:/i.test(line)) continue;
    const text = descriptionPreviewText(line).replace(/^now:\s*/i, "").trim();
    return text || null;
  }
  return null;
}

// A leading date stamp the update repeats ("2026-11-25 18:22 PHT — ", "2026-11-25: ").
const DATE_STAMP = /^\d{4}-\d{2}-\d{2}(?:[ T]\d{1,2}:\d{2}(?::\d{2})?)?(?:\s*[A-Z]{2,5})?\s*(?:[—–:-]\s*)?/;

/** One line of an update body as plain words: no Markdown marks, no repeated date stamp. */
function plainLine(raw: string): string {
  return raw
    .replace(/^\s*(?:#{1,6}\s*|>\s*|[-*+]\s+|\d+[.)]\s+)+/, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/(\*\*|__|`+|~~)/g, "")
    .replace(/(^|\s)[*_](\S[^*_]*\S|\S)[*_](?=\s|$|[.,;:!?)])/g, "$1$2")
    .replace(DATE_STAMP, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * The list's second line: the ticket's latest real update from its Updates
 * log (not an automatic one), as one plain line, or null (then no second line).
 */
export function updateLine(item: Pick<ActionItem, "latestUpdate">): string | null {
  const latest = item.latestUpdate;
  if (!latest || latest.auto) return null;
  const text = latest.body.split(/\r?\n/).map(plainLine).filter(Boolean).join(" · ");
  return text || null;
}

export type ListContext = {
  now: number;
  /** A project board's scope, or null for the global board. */
  scope: string | null;
  discussions: ReadonlyMap<string, DiscussionState>;
};

export type ListGroupMarks = {
  blocked: number;
  stale: number;
  /** Assignee grouping: the load as status rings with counts. */
  byStatus?: readonly (readonly [string, number])[];
  /** Assignee grouping: nothing in progress or review (idle), or only reviewing. */
  tag?: "idle" | "reviewing";
  /** Story grouping: the track's done of not dropped. */
  progress?: { done: number; total: number };
};

export type ListGroup = {
  /** Stable key: the fold choice is remembered under it. */
  id: string;
  kind: "you" | "status" | "assignee" | "track";
  label: string;
  /** Status grouping: the column id (its ring). */
  status?: string;
  /** Assignee grouping: the owner ("" for no one). */
  assignee?: string;
  /** Story grouping: the track's alias. */
  trackRef?: string;
  /** Rows drawn (stories carry their subtasks). */
  rows: ActionItem[];
  /** Rows behind one folded line ("N not started", "N tickets without a story"). */
  rest: ActionItem[];
  restLabel?: string;
  count: number;
  foldedByDefault: boolean;
  marks: ListGroupMarks;
  note?: string;
};

export type ListSignals = {
  needsYou(item: ActionItem): NeedsYouReason | null;
  stale(item: ActionItem): boolean;
};

/** One reading of each ticket's signals for a render. */
export function listSignals(ctx: ListContext): ListSignals {
  const reasons = new Map<string, NeedsYouReason | null>();
  const needsYou = (item: ActionItem) => {
    if (!reasons.has(item.id)) reasons.set(item.id, needsYouReason(item, ctx.discussions.get(item.id), ctx.now));
    return reasons.get(item.id)!;
  };
  return { needsYou, stale: (item) => isStale(item, ctx.now, needsYou(item) !== null) };
}

function childrenOf(all: readonly ActionItem[]): Map<string, ActionItem[]> {
  const ids = new Set(all.map((item) => item.id));
  const map = new Map<string, ActionItem[]>();
  for (const item of all) {
    if (!item.parent_id || !ids.has(item.parent_id) || item.parent_id === item.id) continue;
    const list = map.get(item.parent_id);
    if (list) list.push(item);
    else map.set(item.parent_id, [item]);
  }
  return map;
}

/** A ticket and everything under it (cycle-safe). */
function withDescendants(item: ActionItem, kids: Map<string, ActionItem[]>): ActionItem[] {
  const out: ActionItem[] = [];
  const seen = new Set<string>();
  const walk = (node: ActionItem) => {
    if (seen.has(node.id)) return;
    seen.add(node.id);
    out.push(node);
    for (const child of kids.get(node.id) ?? []) walk(child);
  };
  walk(item);
  return out;
}

function marksOf(items: readonly ActionItem[], signals: ListSignals): ListGroupMarks {
  let blocked = 0;
  let stale = 0;
  for (const item of items) {
    if (isBlocked(item)) blocked += 1;
    if (signals.stale(item)) stale += 1;
  }
  return { blocked, stale };
}

const KIND_RANK: Record<ActionColumnKind, number> = { review: 0, active: 1, waiting: 2, not_started: 3, done: 4, dropped: 5 };

/**
 * By status: Needs you pinned on top (its rows leave their status group, so
 * each shows once), then the board's columns by attention: review, in
 * progress, blocked, not started (nearest to started first), then done and
 * dropped, folded. `cards` are the stories and standalone tickets shown;
 * `all` the whole board (subtasks included).
 */
export function statusGroups(cards: readonly ActionItem[], all: readonly ActionItem[], ctx: ListContext): ListGroup[] {
  const signals = listSignals(ctx);
  const kids = childrenOf(all);
  const byId = new Map(all.map((item) => [item.id, item]));
  const shownIds = new Set(cards.flatMap((card) => withDescendants(card, kids)).map((item) => item.id));
  // Every ticket on show that waits on the person; a subtask whose story also does is drawn under it.
  const waiting = [...shownIds].map((id) => byId.get(id)!).filter((item) => signals.needsYou(item) !== null);
  const waitingIds = new Set(waiting.map((item) => item.id));
  const pinned = waiting
    .filter((item) => !(item.parent_id && waitingIds.has(item.parent_id)))
    .sort(byTriageOrder);
  const pinnedIds = new Set(pinned.map((item) => item.id));
  const groups: ListGroup[] = [];
  if (pinned.length) {
    groups.push({
      // One number (the strip's "need you" counts the same tickets): every waiting ticket, subtasks drawn under their story included.
      id: "needs-you", kind: "you", label: "Needs you", rows: pinned, rest: [], count: waiting.length,
      foldedByDefault: false, marks: marksOf(pinned, signals),
    });
  }
  const order = columnOrder(ctx.scope);
  const columns = statusColumns(cards.filter((card) => !pinnedIds.has(card.id)), ctx.scope)
    .filter((column) => column.items.length > 0)
    .map((column) => ({ column, rank: rankOf(column.status, column.column?.kind, order) }))
    .sort((a, b) => a.rank - b.rank)
    .map(({ column }) => column);
  for (const column of columns) {
    const rows = [...column.items].sort(byTriageOrder);
    const kind = column.column?.kind ?? kindOfStatus(column.status, ctx.scope);
    groups.push({
      id: column.status,
      kind: "status",
      label: column.column?.name ?? column.label ?? statusLabel(column.status),
      status: column.status,
      rows,
      rest: [],
      count: rows.length,
      foldedByDefault: kind === "done" || kind === "dropped",
      marks: marksOf(rows.flatMap((row) => withDescendants(row, kids)), signals),
    });
  }
  return groups;
}

function columnOrder(scope: string | null): Map<string, number> {
  const columns = columnsFor(scope ?? "").columns;
  return new Map(columns.map((column, index) => [column.id, index]));
}

function kindOfStatus(status: string, scope: string | null): ActionColumnKind {
  return itemKind({ status, egregoreProjectId: scope ?? "" });
}

/** Kind first; within a kind, nearest to done first (board order backwards). */
function rankOf(status: string, kind: ActionColumnKind | undefined, order: Map<string, number>): number {
  const position = order.get(status) ?? 0;
  return KIND_RANK[kind ?? "not_started"] * 1000 + (999 - position);
}

const ACTIVE_KINDS: ReadonlySet<ActionColumnKind> = new Set(["active", "review", "waiting"]);

/**
 * By assignee: who holds what. The person first, then each owner by load
 * (in progress and review), then no one (folded). Open tickets only,
 * subtasks too. Active rows show; the not started fold behind one line (an
 * owner with nothing active shows three of them first).
 */
export function assigneeGroups(all: readonly ActionItem[], ctx: ListContext): ListGroup[] {
  const signals = listSignals(ctx);
  const owners = new Map<string, ActionItem[]>();
  for (const item of all) {
    if (!OPEN_KINDS.has(itemKind(item))) continue;
    const id = item.assignee.id;
    const list = owners.get(id);
    if (list) list.push(item);
    else owners.set(id, [item]);
  }
  const load = (id: string) => owners.get(id)!.filter((item) => ACTIVE_KINDS.has(itemKind(item))).length;
  const keys = [...owners.keys()].sort((a, b) =>
    Number(!isPersonAssignee(a)) - Number(!isPersonAssignee(b))
    || Number(a === "") - Number(b === "")
    || load(b) - load(a)
    || a.localeCompare(b));
  return keys.map((id) => {
    const items = [...owners.get(id)!].sort((a, b) => KIND_RANK[itemKind(a)] - KIND_RANK[itemKind(b)] || byTriageOrder(a, b));
    let rows = items.filter((item) => ACTIVE_KINDS.has(itemKind(item)));
    let rest = items.filter((item) => !ACTIVE_KINDS.has(itemKind(item)));
    if (!rows.length) {
      rows = rest.slice(0, 3);
      rest = rest.slice(3);
    }
    const counts = new Map<string, number>();
    for (const item of items) counts.set(item.status, (counts.get(item.status) ?? 0) + 1);
    const active = items.filter((item) => itemKind(item) === "active").length;
    const review = items.filter((item) => itemKind(item) === "review").length;
    const tag = !id || isPersonAssignee(id) ? undefined : !active && !review ? "idle" as const : !active ? "reviewing" as const : undefined;
    return {
      id: `assignee:${id}`,
      kind: "assignee" as const,
      label: isPersonAssignee(id) ? "You" : id || "No one",
      assignee: id,
      rows,
      rest,
      restLabel: rest.length ? `${rest.length} not started` : undefined,
      count: items.length,
      foldedByDefault: id === "",
      marks: { ...marksOf(items, signals), byStatus: [...counts.entries()], ...(tag ? { tag } : {}) },
      ...(id === "" ? { note: "unowned open tickets" } : {}),
    };
  });
}

/**
 * By story: track, then story, then subtask. Each track (in its order) with
 * open tickets: its stories first; its tickets without a story behind one
 * line when it has stories, else shown. Tickets with no track last.
 */
export function storyGroups(
  cards: readonly ActionItem[],
  all: readonly ActionItem[],
  tracks: readonly ActionTrack[],
  ctx: ListContext,
): ListGroup[] {
  const signals = listSignals(ctx);
  const kids = childrenOf(all);
  const open = cards.filter((card) => OPEN_KINDS.has(itemKind(card)));
  const known = [...tracks].sort((a, b) => a.position - b.position);
  const knownIds = new Set(known.map((track) => track.id));
  const buckets: { id: string; label: string; ref?: string; items: ActionItem[]; trackId: string | null }[] = [
    ...known.map((track) => ({ id: `track:${track.id}`, label: track.name, ref: track.ref, trackId: track.id, items: [] as ActionItem[] })),
    { id: "track:", label: "No track", trackId: null, items: [] },
  ];
  for (const card of open) {
    const bucket = card.trackId && knownIds.has(card.trackId)
      ? buckets.find((entry) => entry.trackId === card.trackId)!
      : buckets[buckets.length - 1]!;
    bucket.items.push(card);
  }
  return buckets.filter((bucket) => bucket.items.length).map((bucket) => {
    const stories = bucket.items.filter((item) => kids.has(item.id))
      .sort((a, b) => KIND_RANK[itemKind(a)] - KIND_RANK[itemKind(b)] || byTriageOrder(a, b));
    const alone = bucket.items.filter((item) => !kids.has(item.id)).sort(byTriageOrder);
    const inTrack = bucket.trackId === null ? [] : all.filter((item) => item.trackId === bucket.trackId && itemKind(item) !== "dropped");
    const progress = bucket.trackId === null ? undefined : {
      done: inTrack.filter((item) => itemKind(item) === "done").length,
      total: inTrack.length,
    };
    return {
      id: bucket.id,
      kind: "track" as const,
      label: bucket.label,
      ...(bucket.ref ? { trackRef: bucket.ref } : {}),
      rows: stories.length ? stories : alone,
      rest: stories.length ? alone : [],
      restLabel: stories.length && alone.length ? `${alone.length} ${alone.length === 1 ? "ticket" : "tickets"} without a story` : undefined,
      count: bucket.items.length,
      foldedByDefault: false,
      marks: { ...marksOf(bucket.items.flatMap((item) => withDescendants(item, kids)), signals), ...(progress ? { progress } : {}) },
    };
  });
}

export type SummaryCounts = { needYou: number; inReview: number; blocked: number; stale: number };

/** The summary strip, over every ticket on the board (subtasks too). */
export function summaryCounts(all: readonly ActionItem[], ctx: ListContext): SummaryCounts {
  const signals = listSignals(ctx);
  const counts = { needYou: 0, inReview: 0, blocked: 0, stale: 0 };
  for (const item of all) {
    if (signals.needsYou(item)) counts.needYou += 1;
    if (itemKind(item) === "review") counts.inReview += 1;
    if (isBlocked(item)) counts.blocked += 1;
    if (signals.stale(item)) counts.stale += 1;
  }
  return counts;
}

export type SummaryFilter = "you" | "review" | "blocked" | "stale";

export type ListFilter = {
  types: ReadonlySet<string>;
  assignees: ReadonlySet<string>;
  priorities: ReadonlySet<ActionPriority>;
  summary: SummaryFilter | null;
};

export const EMPTY_LIST_FILTER: ListFilter = { types: new Set(), assignees: new Set(), priorities: new Set(), summary: null };

export const NO_TYPE = "";

export function listFilterActive(filter: ListFilter): boolean {
  return filter.types.size > 0 || filter.assignees.size > 0 || filter.priorities.size > 0 || filter.summary !== null;
}

/** The tickets a filter keeps (subtasks are judged on their own; their story is shown with them). */
export function filterListItems(all: readonly ActionItem[], filter: ListFilter, ctx: ListContext): ActionItem[] {
  if (!listFilterActive(filter)) return [...all];
  const signals = listSignals(ctx);
  return all.filter((item) => {
    if (filter.types.size && !filter.types.has(taskType(item) ?? NO_TYPE)) return false;
    if (filter.assignees.size && !filter.assignees.has(item.assignee.id)) return false;
    if (filter.priorities.size && !filter.priorities.has(item.priority)) return false;
    switch (filter.summary) {
      case "you": return signals.needsYou(item) !== null;
      case "review": return itemKind(item) === "review";
      case "blocked": return isBlocked(item);
      case "stale": return signals.stale(item);
      default: return true;
    }
  });
}

/** What the filter menus offer: the values the board has. */
export function filterOptions(all: readonly ActionItem[]) {
  const types = new Set<string>();
  const assignees = new Set<string>();
  for (const item of all) {
    types.add(taskType(item) ?? NO_TYPE);
    assignees.add(item.assignee.id);
  }
  const priorities = (Object.keys(PRIORITY_LABEL) as ActionPriority[]).filter((priority) => all.some((item) => item.priority === priority));
  return {
    types: [...types].sort((a, b) => Number(a === NO_TYPE) - Number(b === NO_TYPE) || a.localeCompare(b)),
    assignees: [...assignees].sort((a, b) =>
      Number(!isPersonAssignee(a)) - Number(!isPersonAssignee(b)) || Number(a === "") - Number(b === "") || a.localeCompare(b)),
    priorities,
  };
}

/** Subtasks drawn before "N more". */
export const SUBTASK_PREVIEW = 6;

const SUBTASK_RANK: Record<ActionColumnKind, number> = { active: 0, review: 1, waiting: 2, not_started: 3, done: 4, dropped: 5 };

/** A story's subtasks: the first six active (work in hand first), the rest of them, then the done and the dropped (folded). */
export function subtaskRows(children: readonly ActionItem[]) {
  const sorted = children
    .map((item, index) => ({ item, index }))
    .sort((a, b) => SUBTASK_RANK[itemKind(a.item)] - SUBTASK_RANK[itemKind(b.item)]
      || Number(!a.item.assignee.id) - Number(!b.item.assignee.id)
      || Number(a.item.status === "backlog") - Number(b.item.status === "backlog")
      || a.index - b.index)
    .map((entry) => entry.item);
  const open = sorted.filter((item) => OPEN_KINDS.has(itemKind(item)));
  return {
    live: open.slice(0, SUBTASK_PREVIEW),
    more: open.slice(SUBTASK_PREVIEW),
    done: sorted.filter((item) => itemKind(item) === "done"),
    dropped: sorted.filter((item) => itemKind(item) === "dropped"),
  };
}

/** Done of not dropped, for the parent's compact mark; null without subtasks. */
export function subtaskProgress(children: readonly ActionItem[]): { done: number; total: number } | null {
  const counted = children.filter((item) => itemKind(item) !== "dropped");
  if (!counted.length) return null;
  return { done: counted.filter((item) => itemKind(item) === "done").length, total: counted.length };
}

export { childrenOf as listChildren };
