// The Action Board list, redrawn (Operator approved; mock-ups in
// ~/Downloads/temp/action-board-list-mockups): everything a row or group
// shows, derived from the store's real data only. No mark is made up:
// "held" and "passed" have no stored field and are not drawn; "blocked" is
// a ticket in a column of the waiting kind (the board's Blocked column);
// time in status is the store's `statusChangedAt`.
/** What the list reads of a task's discussion summary (C39), structurally: the board never imports the comments port. */
export type TaskDiscussionSummaryLike = {
  count: number;
  state?: string;
  latest: { id: string; preview: string; author: unknown } | null;
};
import { isTerminalColumn, statusColumns } from "./BoardColumnsViewport";
import { isNoteShownElsewhere } from "./ticketSeats";
import { builtInColumns, countedActionItems, countsInMetrics, itemKind, type ActionColumnKind } from "./actionBoardColumns";
import {
  PRIORITY_LABEL,
  actionDisplayTitle,
  byTriageOrder,
  isLegacyCliDuplicateNote,
  subtasksByStory,
  statusLabel,
  statusSince,
  taskType,
  type ActionItem,
  type ActionPriority,
} from "./actionBoardModel";
import { descriptionPreviewText } from "./taskDescriptionText";
import type { BoardLink } from "@/runtime/types/projects";
import { needsOversight } from "@/runtime/types/boardStatus";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const LIST_SORTS = {
  triage: "Priority",
  updated: "Recently updated",
  created: "Newest first",
  title: "Title A–Z",
};
export type ListSort = keyof typeof LIST_SORTS;
const titleOrder = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
export function listComparator(sort: ListSort): (a: ActionItem, b: ActionItem) => number {
  switch (sort) {
    case "updated": return (a, b) => b.updatedAt - a.updatedAt || byTriageOrder(a, b);
    case "created": return (a, b) => b.createdAt - a.createdAt || byTriageOrder(a, b);
    case "title": return (a, b) => titleOrder.compare(actionDisplayTitle(a), actionDisplayTitle(b)) || byTriageOrder(a, b);
    default: return byTriageOrder;
  }
}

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

// Blocked: in the waiting column, or held by an unfinished `blocked_by` link.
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

// A leading date stamp the update repeats ("18:22 PHT — ", "").
const DATE_STAMP = /^\d{4}-\d{2}-\d{2}(?:[ T]\d{1,2}:\d{2}(?::\d{2})?)?(?:\s*[A-Z]{2,5})?\s*(?:[—–:-]\s*)?/;

// Markdown links and absolute paths (web addresses included) kept for
// ReferenceText; emphasis stripping must not touch them (a path like
// /tmp/a__b.py keeps its "__"). A path stops before a closing mark (`, *).
const KEPT_LINK = /(\[[^\]]*\]\([^)]*\)|(?<![\w/])\/[^\s)`*]+)/;

function stripEmphasis(text: string): string {
  return text
    .replace(/(\*\*|__|`+|~~)/g, "")
    .replace(/(^|\s)[*_](\S[^*_]*\S|\S)[*_](?=\s|$|[.,;:!?)])/g, "$1$2");
}

/** One line of an update body as plain words: no Markdown marks, no repeated date stamp. */
function plainLine(raw: string, keepLinks = false): string {
  const unmarked = raw.replace(/^\s*(?:#{1,6}\s*|>\s*|[-*+]\s+|\d+[.)]\s+)+/, "");
  const stripped = keepLinks
    ? unmarked
        .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
        .split(KEPT_LINK)
        .map((part, i) => (i % 2 === 1 ? part : stripEmphasis(part)))
        .join("")
    : stripEmphasis(unmarked.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1"));
  return stripped
    .replace(DATE_STAMP, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * The list's second line: the ticket's latest real update from its Updates
 * log (not an automatic one), as one plain line, or null (then no second line).
 * `keepLinks`: Markdown links stay written (for a surface that draws them as
 * chips through ReferenceText); otherwise only their label is kept.
 */
export function updateLine(item: Pick<ActionItem, "latestUpdate">, { keepLinks = false }: { keepLinks?: boolean } = {}): string | null {
  const latest = item.latestUpdate;
  if (!latest || latest.auto || isLegacyCliDuplicateNote(latest) || isNoteShownElsewhere(latest)) return null;
  const text = latest.body.split(/\r?\n/).map(line => plainLine(line, keepLinks)).filter(Boolean).join(" · ");
  return text || null;
}

/** A commit, a path or the name of a file: words for a program. */
const FOR_PROGRAMS = /\b(?=[a-f]*\d)[0-9a-f]{7,40}\b|(?:^|[\s("'`])(?:[~.]{0,2}\/[\w.-]|[\w.@-]+\/[\w.@-]+\/)|\b[\w-]{2,}\.[a-z]{1,5}(?::\d+)?\b/i;
/** As much of a line as somebody reads at a glance. */
const GLANCE = 60;

/** The latest update when it begins in plain words, else null. */
export function plainUpdate(item: Pick<ActionItem, "latestUpdate">): string | null {
  const said = updateLine(item);
  return said && !FOR_PROGRAMS.test(said.slice(0, GLANCE)) ? said : null;
}

export type ListContext = {
  now: number;
  /** A project board's scope, or null for the global board. */
  scope: string | null;
  discussions: ReadonlyMap<string, DiscussionState>;
};

export type ListGroup = {
  id: string;
  kind: "status" | "assignee" | "priority" | "story" | "loose" | "type";
  label: string;
  status?: string;
  assignee?: string;
  priority?: ActionPriority;
  rows: ActionItem[];
  foldedByDefault: boolean;
  /** A status group whose column has "Count in metrics" off. */
  uncounted?: boolean;
  /** A story group's story (Group by Stories). */
  story?: ActionItem;
  /** A story group's progress: subtasks in review or done, of those not dropped (C-105). */
  progress?: { done: number; total: number } | null;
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

/** Every ticket, including a subtask, belongs to its own board column. */
export function statusGroups(items: readonly ActionItem[], ctx: ListContext, includeEmpty = false): ListGroup[] {
  const columns = statusColumns(items, ctx.scope);
  const defaults = builtInColumns(ctx.scope ?? "").columns;
  const standard = columns.length === defaults.length && columns.every((entry, index) =>
    entry.status === defaults[index]?.id && (!entry.column || entry.column.kind === defaults[index]?.kind));
  if (standard) {
    const order = ["in_review", "in_progress", "blocked", "todo", "backlog", "done", "cancelled"];
    columns.sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status));
  }
  return columns
    .filter(column => includeEmpty || column.items.length)
    .map(column => ({
      id: column.status, kind: "status", label: column.column?.name ?? column.label ?? statusLabel(column.status),
      status: column.status, rows: column.items.sort(byTriageOrder), foldedByDefault: isTerminalColumn(column),
      ...(column.column?.counts_in_metrics === false ? { uncounted: true } : {}),
    }));
}

/**
 * A ticket in review that waits for the person's yes: they were asked to review it, or the board
 * says it is with them and nobody else was asked, or the work is ready and only their oversight is missing. A review nobody was asked for is not claimed as theirs.
 */
export function waitsForYes(item: ActionItem, reason: NeedsYouReason | null): boolean {
  if (needsOversight(item.status)) return true;
  if (itemKind(item) !== "review") return false;
  const reviewer = item.activeReview?.reviewerId?.trim();
  return reviewer ? isPersonAssignee(reviewer) : reason !== null;
}

/** The group of the tickets that wait for the person's yes. */
export const YOUR_YES = "your-yes";
const STAGE_ORDER: readonly ActionColumnKind[] = ["review", "waiting", "active", "not_started", "done", "dropped"];

/** The board's stages from what is nearly done to what has not begun, with the tickets that wait for the person before all others. */
export function fallingGroups(items: readonly ActionItem[], ctx: ListContext, signals: ListSignals, includeEmpty = false): ListGroup[] {
  const place = ({ status = "" }: ListGroup) =>
    STAGE_ORDER.indexOf(itemKind({ status, egregoreProjectId: ctx.scope ?? "" })) + (status === "backlog" ? .5 : 0);
  const groups = statusGroups(items, ctx, true).sort((a, b) => place(a) - place(b));
  const yours: ActionItem[] = [];
  const rest = groups.map(group => {
    const others = group.rows.filter(item => !waitsForYes(item, signals.needsYou(item)) || !yours.push(item));
    return others.length === group.rows.length ? group : { ...group, rows: others };
  }).filter(group => group.rows.length || (includeEmpty && (group.status === "todo" || group.status === "backlog")));
  return yours.length ? [{
    id: YOUR_YES, kind: "status", status: yours[0].status, label: yours.length === 1 ? "waits for your yes" : "wait for your yes",
    rows: yours.sort(byTriageOrder), foldedByDefault: false,
  }, ...rest] : rest;
}

/**
 * One group per stored owner id. `nameOf` (the owner resolver) gives the group's
 * label and its order; without it the id is the label.
 */
export function assigneeGroups(items: readonly ActionItem[], nameOf?: (item: ActionItem) => string): ListGroup[] {
  const owners = new Map<string, ActionItem[]>();
  for (const item of items) {
    const id = item.assignee.id;
    const group = owners.get(id);
    if (group) group.push(item);
    else owners.set(id, [item]);
  }
  const named = (id: string, rows: readonly ActionItem[]) => (id && nameOf ? nameOf(rows[0]!) || id : id);
  return [...owners.entries()].sort(([a, rowsA], [b, rowsB]) =>
    Number(!isPersonAssignee(a)) - Number(!isPersonAssignee(b))
    || Number(a === "") - Number(b === "") || named(a, rowsA).localeCompare(named(b, rowsB)) || a.localeCompare(b))
    .map(([id, rows]) => ({
      id: `assignee:${id}`, kind: "assignee", assignee: id, label: isPersonAssignee(id) ? "You" : named(id, rows) || "No one",
      rows: rows.sort(byTriageOrder), foldedByDefault: false,
    }));
}

export function priorityGroups(items: readonly ActionItem[]): ListGroup[] {
  return (Object.keys(PRIORITY_LABEL) as ActionPriority[]).flatMap(priority => {
    const rows = items.filter(item => item.priority === priority).sort(byTriageOrder);
    return rows.length ? [{ id: `priority:${priority}`, kind: "priority", label: PRIORITY_LABEL[priority],
      priority, rows, foldedByDefault: false }] : [];
  });
}

export type SummaryCounts = {
  /** "All": the stories and tickets the board counts (the header's number). */
  all: number;
  /** Left out by the counting rule: in a column switched out of metrics (the All pill's hint). */
  uncounted: number;
  needYou: number;
  inReview: number;
  blocked: number;
  stale: number;
};

/**
 * The quick pills, by the one counting rule (`countsInMetrics`): a ticket in
 * a column switched out of metrics, or in Ideas, is in none of them. "All"
 * counts stories and standalone tickets (as every total); the signal pills
 * judge each ticket, subtasks too.
 */
export function summaryCounts(items: readonly ActionItem[], ctx: ListContext, filter: ListFilter = EMPTY_LIST_FILTER): SummaryCounts {
  const all = decisionScope(items, filter);
  const signals = listSignals(ctx);
  const ids = new Set(all.map((item) => item.id));
  const top = all.filter((item) => !item.idea && !(item.parent_id && ids.has(item.parent_id)));
  const counted = countedActionItems(all);
  const counts = { all: counted.length, uncounted: top.length - counted.length, needYou: 0, inReview: 0, blocked: 0, stale: 0 };
  for (const item of all) {
    if (!countsInMetrics(item)) continue;
    if (signals.needsYou(item)) counts.needYou += 1;
    if (itemKind(item) === "review") counts.inReview += 1;
    if (isBlocked(item)) counts.blocked += 1;
    if (signals.stale(item)) counts.stale += 1;
  }
  return counts;
}

export type SummaryFilter = "you" | "review" | "blocked" | "stale";

export function boardTags(item: Pick<ActionItem, "labels">): string[] {
  return item.labels.filter((label) => label && !label.startsWith("type:") && !label.toLowerCase().startsWith("agent:"));
}

export type ListFilter = {
  facets?: Partial<Record<Facet, ReadonlySet<string>>>;
  tags: ReadonlySet<string>;
  types: ReadonlySet<string>;
  assignees: ReadonlySet<string>;
  priorities: ReadonlySet<ActionPriority>;
  summary: SummaryFilter | null;
};

export const EMPTY_LIST_FILTER: ListFilter = { tags: new Set(), types: new Set(), assignees: new Set(), priorities: new Set(), summary: null };

export const NO_TYPE = "";

export const hasHold = (item: ActionItem) => item.activeReview?.verdict?.toUpperCase() === "HOLD";
/** Cards share the list's batched projection, not a request per ticket.
 * Do not borrow incoming or superseded evidence from linked tickets. */
export function activeBoardLinks(item: ActionItem): BoardLink[] {
  return (item.boardLinks ?? []).filter(link =>
    link.fromId === item.id && link.state === "active" && link.toRef.trim()
  ).sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt);
}

export function boardDocumentKind(link: BoardLink): string {
  if (!["doc", "file", "mockup", "document", "url"].includes(link.toType)) return "";
  if (link.kind === "approved_mockup" || link.toType === "mockup") return "mockup";
  return String(link.metadata.docType ?? link.metadata.docKind ?? link.metadata.doc_kind ?? link.kind);
}

export function mockupProgress(item: ActionItem): "approved" | "mockupready" | "" {
  const latest = activeBoardLinks(item).find(link =>
    ["documented_by", "documents", "mockup", "approved_mockup"].includes(link.kind) && boardDocumentKind(link) === "mockup");
  if (latest) {
    if (!latest.toVersion?.trim()) return "mockupready";
    return latest.metadata.approved === true || (latest.kind === "approved_mockup" && latest.metadata.approved == null)
      ? "approved" : "mockupready";
  }
  if (item.boardLinks !== undefined) return "";
  const { mockup_approved_path: path, mockup_approved_version: version } = item.metadata ?? {};
  return typeof path === "string" && path.trim() && typeof version === "string" && version.trim() ? "approved" : "";
}

export function needsMockup(item: ActionItem) {
  if (!/^(ui|both)$/i.test(String(item.metadata?.ui_part ?? ""))) return false;
  if (item.idea || !["todo", "backlog"].includes(item.status)) return false;
  return mockupProgress(item) !== "approved";
}

export const possiblyStuck = (item: ActionItem) =>
  (item.activeReview?.round ?? 0) >= 3 || Number(item.metadata?.ignored_nudges) >= 2;
const facetValues: Readonly<Record<Facet, (item: ActionItem) => string | readonly string[]>> = {
  Status: (item: ActionItem) => statusLabel(item.status, item),
  Reviewer: (item: ActionItem) => item.activeReview?.reviewerId || "",
  "UI part": (item: ActionItem) => String(item.metadata?.ui_part || ""),
  // One that both work on is found under either.
  "Worked on by": (item: ActionItem) => ({ agent: "Agents", human: "People", mixed: ["Agents", "People"], unassigned: "" })[item.owner] ?? "",
  Project: (item: ActionItem) => item.project,
  Mine: (item: ActionItem) => isPersonAssignee(item.assignee.id) ? "Yes" : "No",
  "Has HOLD": (item: ActionItem) => hasHold(item) ? "Yes" : "No",
  "Possibly stuck": (item: ActionItem) => possiblyStuck(item) ? "Yes" : "No",
};
type Facet = "Status" | "Reviewer" | "UI part" | "Worked on by" | "Project" | "Mine" | "Has HOLD" | "Possibly stuck";
export const facets = Object.keys(facetValues) as Facet[];
const facetOf = (facet: Facet, item: ActionItem): readonly string[] => [facetValues[facet](item)].flat();

export function typeGroups(items: readonly ActionItem[]): ListGroup[] {
  const groups = new Map<string, ListGroup>();
  for (const item of items) {
    const label = taskType(item) ?? "No type";
    const group: ListGroup = groups.get(label) ?? { id: "type:" + label, kind: "type", label, rows: [], foldedByDefault: false };
    group.rows.push(item);
    groups.set(label, group);
  }
  return [...groups.values()].map(group => ({ ...group, rows: group.rows.sort(byTriageOrder) }));
}

export function listFilterActive(filter: ListFilter): boolean {
  if (facets.some(key => filter.facets?.[key]?.size)) return true;
  return filter.tags.size > 0 || filter.types.size > 0 || filter.assignees.size > 0 || filter.priorities.size > 0 || filter.summary !== null;
}

// Only the explicit Type filter admits decision tickets. C43 decision records
// have their own projection and never become mutable ticket rows here.
export function decisionScope(items: readonly ActionItem[], filter: ListFilter): ActionItem[] {
  return items.filter(item => {
    const type = taskType(item);
    return !type || type.toLowerCase() !== "decision" || filter.types.has(type);
  });
}

/** The tickets a filter keeps (subtasks are judged on their own; their story is shown with them). */
export function filterListItems(all: readonly ActionItem[], filter: ListFilter, ctx: ListContext): ActionItem[] {
  if (!listFilterActive(filter)) return decisionScope(all, filter);
  const active = facets.filter(key => filter.facets?.[key]?.size);
  const signals = listSignals(ctx);
  return decisionScope(all, filter).filter((item) => {
    if (active.some(key => !facetOf(key, item).some(value => filter.facets?.[key]?.has(value)))) return false;
    if (filter.tags.size && !boardTags(item).some((tag) => filter.tags.has(tag))) return false;
    if (filter.types.size && !filter.types.has(taskType(item) ?? NO_TYPE)) return false;
    if (filter.assignees.size && !filter.assignees.has(item.assignee.id)) return false;
    if (filter.priorities.size && !filter.priorities.has(item.priority)) return false;
    // A pill shows what it counts: never a ticket the counting rule leaves out.
    if (filter.summary && !countsInMetrics(item)) return false;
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
  const tags = new Set<string>();
  const assignees = new Set<string>();
  for (const item of all) {
    for (const tag of boardTags(item)) tags.add(tag);
    types.add(taskType(item) ?? NO_TYPE);
    assignees.add(item.assignee.id);
  }
  const priorities = (Object.keys(PRIORITY_LABEL) as ActionPriority[]).filter((priority) => all.some((item) => item.priority === priority));
  return {
    facets: facets.map(label => ({ label, values: [...new Set(all.flatMap(item => facetOf(label, item)))].sort() }))
      .filter(({ values }) => values.some(Boolean)),
    tags: [...tags].sort((a, b) => a.localeCompare(b)),
    types: [...types].sort((a, b) => Number(a === NO_TYPE) - Number(b === NO_TYPE) || a.localeCompare(b)),
    assignees: [...assignees].sort((a, b) =>
      Number(!isPersonAssignee(a)) - Number(!isPersonAssignee(b)) || Number(a === "") - Number(b === "") || a.localeCompare(b)),
    priorities,
  };
}

/** Done of not dropped, for the parent's compact mark; null without subtasks. */
export function subtaskProgress(children: readonly ActionItem[]): { done: number; total: number } | null {
  const counted = children.filter((item) => itemKind(item) !== "dropped");
  if (!counted.length) return null;
  return { done: counted.filter((item) => itemKind(item) === "done").length, total: counted.length };
}

// --- Stories (O2: a story is any ticket with subtasks) ---

/** A record that holds subtasks, independent of the old kind stored on it. */
export function holdsSubtasks(item: ActionItem, stories: ReadonlyMap<string, readonly ActionItem[]>): boolean {
  return (stories.get(item.id)?.length ?? 0) > 0;
}

/** Story progress (C-105): subtasks in review or done, out of those not dropped; null without any. */
export function storyReviewProgress(subtasks: readonly ActionItem[]): { done: number; total: number } | null {
  const counted = subtasks.filter((item) => itemKind(item) !== "dropped");
  if (!counted.length) return null;
  return { done: counted.filter((item) => itemKind(item) === "review" || itemKind(item) === "done").length, total: counted.length };
}

/**
 * Group by Stories (C-104): one group per story, its subtasks under it, then
 * "Not in a story" with the open loose tickets. A subtask is never a row of
 * its own outside its story. `kept` is what the search and filters keep;
 * `whole` is the board. While filtering, a story shows when it or one of its
 * subtasks is kept, with only the kept subtasks.
 */
export function storyGroups(kept: readonly ActionItem[], whole: readonly ActionItem[], filtering: boolean): ListGroup[] {
  const ids = new Set(whole.map((item) => item.id));
  const keptIds = new Set(kept.map((item) => item.id));
  const children = subtasksByStory(whole.filter(item => !item.idea));
  const isSubtask = (item: ActionItem) => Boolean(item.parent_id && ids.has(item.parent_id));
  const stories = whole.filter((item) => !item.idea && !isSubtask(item) && holdsSubtasks(item, children));
  const storyIds = new Set(stories.map((story) => story.id));
  const groups: ListGroup[] = stories
    .filter((story) => !filtering || keptIds.has(story.id) || (children.get(story.id) ?? []).some((child) => keptIds.has(child.id)))
    .sort(byTriageOrder)
    .map((story) => {
      const subtasks = children.get(story.id) ?? [];
      return {
        id: `story:${story.id}`, kind: "story", label: actionDisplayTitle(story), story,
        rows: subtasks.filter((child) => !filtering || keptIds.has(child.id)).sort(byTriageOrder),
        foldedByDefault: itemKind(story) === "done" || itemKind(story) === "dropped",
        progress: storyReviewProgress(subtasks),
      };
    });
  const loose = kept
    .filter((item) => !item.idea && !isSubtask(item) && !storyIds.has(item.id) && OPEN_KINDS.has(itemKind(item)))
    .sort(byTriageOrder);
  groups.push({ id: "loose", kind: "loose", label: "Not in a story", rows: loose, foldedByDefault: false });
  return groups;
}
