import type { ProjectMeta } from "@/ui/extensions/host";
import {
  formatActorDisplay,
  linkedTicketOwners,
  ticketOwnerDisplay,
  type TicketOwnerChoice,
  type TicketOwnerDisplay,
} from "@/lib/ticketOwnerDisplay";
import { humanAuditKindLabel, humanAuditReasonLabel } from "@/lib/humanLabels";
export {
  formatActorDisplay,
  humanAuditKindLabel,
  humanAuditReasonLabel,
  linkedTicketOwners,
  ticketOwnerDisplay,
  type TicketOwnerChoice,
  type TicketOwnerDisplay,
};
import { descriptionPreviewText } from "./taskDescriptionText";
import type { ActionItemLatestUpdate, ActionTrack, BuiltInActionStatus } from "@/runtime/types/projects";
import type { PaneParams } from "@/ui/workbench/protocol";
import { columnOf, isDone, itemKind, type ActionColumnKind } from "./actionBoardColumns";
import { keepJiraTicketSync, readJiraTicketSync, type JiraTicketSync } from "./jira/jiraTicketSync";

/** A column id of the ticket's scope (C37 "Columns"): a built-in or the user's own. */
export type ActionStatus = BuiltInActionStatus | (string & {});
export type ActionOwner = "unassigned" | "human" | "agent" | "mixed";
export type ActionExecution = "manual" | "assist_in_chat" | "run_in_background";
export type ActionPriority = "urgent" | "high" | "medium" | "low" | "none";
export type ActionSource = "lens" | "linear" | "ticktick" | "jira";
export type ActionAssignee = { type: "user" | "profile" | "squad"; id: string };
export type ActionOrigin = {
  type: "user" | "agent" | "plan" | "comment" | "autopilot";
  id: string;
};
export type ActionMetadataValue = string | number | boolean | null;
export type CreateLink = import("../../../runtime/types/projects").ManualBoardLink;
/** The board's views. "ideas" and "archived" are off-board uncounted views. */
export type ActionView = "list" | "kanban" | "calendar" | "ideas" | "archived";
/** Legacy stored values only. O2 derives the hierarchy from parent links. */
export type ActionItemKind = "epic" | "story" | "ticket";
export type CaptureMode = "idle" | "chooser" | "aided";
export type ActionFilter =
  | "all"
  | "today"
  | "next7"
  | "inbox"
  | "noproject"
  | "staging"
  | "review"
  | "agent"
  | "human"
  | "linear"
  | "done";

/**
 * A project's track tab: its overview, one track (by id), the tasks with no
 * track, or all its tasks (the default, the board as before tracks).
 */
export type ActionTrackTab = "overview" | "none" | "all" | (string & {});

export interface ActionItemActiveReview {
  holdCount?: number;
  holdReasons?: string[];
  roundRef: string;
  round: number;
  reviewerId: string | null;
  pin?: string | null;
  verdict?: string | null;
  receipt?: string | null;
  repro?: string | null;
}

export interface ActionItem {
  /** The phone's list left out this ticket's text and links: what is missing is not empty. */
  lean?: boolean;
  id: string;
  /** Display alias `T-<n>` served by the store; `null` until it is known. */
  ref?: string | null;
  title: string;
  description: string;
  status: ActionStatus;
  owner: ActionOwner;
  executionMode: ActionExecution;
  priority: ActionPriority;
  source: ActionSource;
  project: string;
  egregoreProjectId: string;
  /** Optional track of `egregoreProjectId`; normalised to `null` when absent. */
  trackId?: string | null;
  assignee: ActionAssignee;
  /** Projected from the active review round's `reviewed_by` link (D6). */
  activeReview?: ActionItemActiveReview | null;
  /** Projected from the ticket's standing planned `reviewed_by` link or project default (D6). */
  plannedReviewerId?: string | null;
  plannedReviewerSource?: "ticket" | "project" | null;
  /** Only written: who will review the ticket (or who is asked when in review), "" to clear. */
  reviewerId?: string;
  boardLinks?: readonly import("../../../runtime/types/projects").BoardLink[];
  currentStep?: string | null;
  sortOrder?: number | null;
  acceptance_criteria: string;
  origin: ActionOrigin;
  parent_id: string | null;
  /** Epic, story or ticket (`normalizeActionItem` always sets it; older rows read "ticket"). */
  kind?: ActionItemKind;
  /** In Ideas: off the board and out of every count until promoted. */
  idea?: boolean;
  labels: string[];
  dueDate: string;
  scheduledStart: string;
  scheduledEnd: string;
  estimateMinutes: number | null;
  repo: string;
  repoUrl: string;
  branch: string;
  linkedFile: string;
  linkedSessionIds: string[];
  linkedPullRequest: string;
  linkedIssue: string;
  linearKey: string;
  linearUrl: string;
  externalId: string;
  runId: string;
  sessionId: string;
  lastAgentStatus: string;
  lastAgentError: string;
  lastAgentEventAt: number | null;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
  /**
   * When the ticket last changed column (epoch ms): its time in status, from
   * the store (`normalizeActionItem` always sets it). Read through `statusSince`.
   */
  statusChangedAt?: number;
  metadata: Record<string, ActionMetadataValue>;
  /** output only: the Jira link read from the wire's nested `metadata.jira`. */
  jira?: JiraTicketSync | null;
  /** Output only: derived from unfinished `blocked_by` links. */
  blocked?: boolean;
  /** Output only: count of unfinished `blocked_by` links. */
  blockedByCount?: number;
  /** Output only: refs of unfinished `blocked_by` links. */
  blockedByRefs?: string[];
  /** Output only: count of linked documents. */
  documentCount?: number;
  /** Output only: count of ticket-to-ticket links. */
  linkCount?: number;
  /** Output only: latest update summary projected in batch from action_item_updates. */
  latestUpdate?: ActionItemLatestUpdate | null;
  /** Output only: total update count projected in batch from action_item_updates. */
  updateCount?: number;
  /** (D-112a): first-class non-destructive archive metadata. */
  archivedAt?: number | null;
  archivedBy?: string;
  archiveReason?: string;
  canonicalItemId?: string | null;
  canonicalItemRef?: string | null;
}

export type DraftAction = Omit<ActionItem, "id" | "createdAt" | "updatedAt" | "statusChangedAt">;

export const STATUS_LABEL: Record<BuiltInActionStatus, string> = {
  backlog: "Backlog",
  todo: "Todo",
  in_progress: "In Progress",
  in_review: "In Review",
  blocked: "Blocked",
  done: "Done",
  cancelled: "Cancelled",
};

/**
 * A column's name: the ticket's own column when given the ticket (its scope's
 * name for it), else the built-in label, else the id.
 */
export function statusLabel(status: ActionStatus, item?: { egregoreProjectId?: string | null }): string {
  if (status === "oversight_ready") return "Needs oversight";
  const column = columnOf({ status, egregoreProjectId: item?.egregoreProjectId ?? "" });
  return column?.name ?? (STATUS_LABEL as Record<string, string>)[status] ?? status;
}

export const KANBAN_STATUSES: ActionStatus[] = [
  "backlog",
  "todo",
  "in_progress",
  "in_review",
  "blocked",
  "done",
];

const PRIORITY_ORDER = { urgent: 0, high: 1, medium: 2, low: 3, none: 4 } as const;

export function byTriageOrder(a: ActionItem, b: ActionItem) {
  const priorityDelta = PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority];
  if (priorityDelta) return priorityDelta;
  return b.updatedAt - a.updatedAt;
}

export const OWNER_LABEL: Record<ActionOwner, string> = {
  unassigned: "Unassigned",
  human: "Human",
  agent: "Agent",
  mixed: "Mixed",
};

export const EXECUTION_LABEL: Record<ActionExecution, string> = {
  manual: "Manual",
  assist_in_chat: "Assist in chat",
  run_in_background: "Run in background",
};

export const PRIORITY_LABEL: Record<ActionPriority, string> = {
  urgent: "Urgent",
  high: "High",
  medium: "Medium",
  low: "Low",
  none: "None",
};

export const SOURCE_LABEL: Record<ActionSource, string> = {
  lens: "Lens",
  linear: "Linear",
  ticktick: "TickTick",
  jira: "Jira",
};

export const EMPTY_DRAFT: DraftAction = {
  title: "",
  description: "",
  status: "todo",
  owner: "unassigned",
  executionMode: "manual",
  priority: "medium",
  source: "lens",
  project: "",
  egregoreProjectId: "",
  assignee: { type: "user", id: "" },
  acceptance_criteria: "",
  origin: { type: "user", id: "" },
  parent_id: null,
  kind: "ticket",
  idea: false,
  labels: [],
  dueDate: "",
  scheduledStart: "",
  scheduledEnd: "",
  estimateMinutes: null,
  repo: "",
  repoUrl: "",
  branch: "",
  linkedFile: "",
  linkedSessionIds: [],
  linkedPullRequest: "",
  linkedIssue: "",
  linearKey: "",
  linearUrl: "",
  externalId: "",
  runId: "",
  sessionId: "",
  lastAgentStatus: "",
  lastAgentError: "",
  lastAgentEventAt: null,
  completedAt: null,
  metadata: {},
};

export function normalizeActionItem(raw: unknown): ActionItem | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Partial<ActionItem>;
  const links = Array.isArray(record.boardLinks) ? record.boardLinks.filter(link =>
    link && link.state !== "removed" && link.state !== "pruned" &&
    (!link.fromId || link.fromId === record.id || (link.kind === "parent_of" && link.toRef === record.id)))
    .map(link => link.fromId ? link : { ...link, fromId: record.id }) : undefined;
  const parent = links?.find(link => link.kind === "parent_of" && link.toRef === record.id);
  const inverse = links?.find(link => link.kind === "sub_task_of" && link.fromId === record.id);
  const now = Date.now();
  return {
    ...(record.lean === true && { lean: true }),
    id: String(record.id || `action-${now}`),
    ref: typeof record.ref === "string" && record.ref ? record.ref : null,
    title: String(record.title || "Untitled action"),
    description: String(record.description || ""),
    status: normalizeActionStatus(record.status),
    owner: normalizeEnum(
      record.owner,
      ["unassigned", "human", "agent", "mixed"],
      "unassigned",
    ),
    executionMode: normalizeEnum(
      record.executionMode,
      ["manual", "assist_in_chat", "run_in_background"],
      "manual",
    ),
    priority: normalizeEnum(
      record.priority,
      ["urgent", "high", "medium", "low", "none"],
      "medium",
    ),
    source: normalizeEnum(
      record.source,
      ["lens", "linear", "ticktick", "jira"],
      "lens",
    ),
    project: String(record.project || ""),
    egregoreProjectId: String(record.egregoreProjectId || ""),
    trackId:
      typeof record.trackId === "string" && record.trackId ? record.trackId : null,
    assignee: normalizeAssignee(record.assignee),
    ...(record.activeReview && typeof record.activeReview === "object"
      ? {
          activeReview: {
            roundRef: String(record.activeReview.roundRef ?? ""),
            holdCount: Number.isSafeInteger(record.activeReview.holdCount) && record.activeReview.holdCount! >= 0
              ? record.activeReview.holdCount : undefined,
            holdReasons: Array.isArray(record.activeReview.holdReasons)
              ? record.activeReview.holdReasons.filter(tag => typeof tag === "string" && tag.trim()).slice(0, 12)
              : undefined,
            round: Number(record.activeReview.round ?? 1),
            reviewerId: typeof record.activeReview.reviewerId === "string" ? record.activeReview.reviewerId : null,
            pin: typeof record.activeReview.pin === "string" ? record.activeReview.pin : null,
            verdict: typeof record.activeReview.verdict === "string" ? record.activeReview.verdict : null,
            receipt: typeof record.activeReview.receipt === "string" ? record.activeReview.receipt : null,
            repro: typeof record.activeReview.repro === "string" ? record.activeReview.repro : null,
          },
        }
      : {}),
    ...(typeof record.plannedReviewerId === "string" && record.plannedReviewerId.trim()
      ? { plannedReviewerId: record.plannedReviewerId.trim() }
      : {}),
    ...(record.plannedReviewerSource === "ticket" || record.plannedReviewerSource === "project"
      ? { plannedReviewerSource: record.plannedReviewerSource }
      : {}),
    acceptance_criteria: String(record.acceptance_criteria || ""),
    origin: normalizeOrigin(record.origin),
    ...(links && { boardLinks: links }),
    currentStep: typeof record.currentStep === "string" ? record.currentStep : null,
    sortOrder: typeof record.sortOrder === "number" && Number.isFinite(record.sortOrder) ? record.sortOrder : null,
    // parent_id on the Lens projection also covers an incoming parent_of (not in outgoing links).
    parent_id: parent?.fromId ?? inverse?.toRef ?? (record.parent_id ? String(record.parent_id) : null),
    kind: normalizeEnum<ActionItemKind>(record.kind, ["epic", "story", "ticket"], "ticket"),
    idea: record.idea === true,
    labels: normalizeStringArray(record.labels),
    dueDate: String(record.dueDate || ""),
    scheduledStart: String(record.scheduledStart || ""),
    scheduledEnd: String(record.scheduledEnd || ""),
    estimateMinutes:
      typeof record.estimateMinutes === "number"
        ? record.estimateMinutes
        : null,
    repo: String(record.repo || ""),
    repoUrl: String(record.repoUrl || ""),
    branch: String(record.branch || ""),
    linkedFile: String(record.linkedFile || ""),
    linkedSessionIds: normalizeStringArray(record.linkedSessionIds),
    linkedPullRequest: String(record.linkedPullRequest || ""),
    linkedIssue: String(record.linkedIssue || ""),
    linearKey: String(record.linearKey || ""),
    linearUrl: String(record.linearUrl || ""),
    externalId: String(record.externalId || ""),
    runId: String(record.runId || ""),
    sessionId: String(record.sessionId || ""),
    lastAgentStatus: String(record.lastAgentStatus || ""),
    lastAgentError: String(record.lastAgentError || ""),
    lastAgentEventAt:
      typeof record.lastAgentEventAt === "number"
        ? record.lastAgentEventAt
        : null,
    createdAt: typeof record.createdAt === "number" ? record.createdAt : now,
    updatedAt: typeof record.updatedAt === "number" ? record.updatedAt : now,
    completedAt:
      typeof record.completedAt === "number" ? record.completedAt : null,
    // As the store reads a row from before the field: when it was done, else its last write.
    statusChangedAt: typeof record.statusChangedAt === "number"
      ? record.statusChangedAt
      : typeof record.completedAt === "number"
        ? record.completedAt
        : typeof record.updatedAt === "number" ? record.updatedAt : now,
    metadata: normalizeFlatMetadata(record.metadata),
    ...jiraField(record),
    ...(typeof record.blocked === "boolean" ? { blocked: record.blocked } : {}),
    ...(typeof record.blockedByCount === "number" ? { blockedByCount: record.blockedByCount } : {}),
    ...(Array.isArray(record.blockedByRefs) ? { blockedByRefs: normalizeStringArray(record.blockedByRefs) } : {}),
    ...(typeof record.documentCount === "number" ? { documentCount: record.documentCount } : {}),
    ...(typeof record.linkCount === "number" ? { linkCount: record.linkCount } : {}),
    latestUpdate: normalizeLatestUpdate(record.latestUpdate),
    updateCount:
      typeof record.updateCount === "number" && Number.isFinite(record.updateCount) && record.updateCount >= 0
        ? Math.floor(record.updateCount)
        : 0,
    ...(typeof record.archivedAt === "number" ? { archivedAt: record.archivedAt } : {}),
    ...(typeof record.archivedBy === "string" && record.archivedBy ? { archivedBy: record.archivedBy } : {}),
    ...(typeof record.archiveReason === "string" && record.archiveReason ? { archiveReason: record.archiveReason } : {}),
    ...(typeof record.canonicalItemId === "string" && record.canonicalItemId ? { canonicalItemId: record.canonicalItemId } : {}),
    ...(typeof record.canonicalItemRef === "string" && record.canonicalItemRef ? { canonicalItemRef: record.canonicalItemRef } : {}),
  };
}

function jiraField(record: Partial<ActionItem>): { jira?: JiraTicketSync } {
  const jira = readJiraTicketSync(record) ?? keepJiraTicketSync(record.jira);
  return jira ? { jira } : {};
}

function normalizeLatestUpdate(raw: unknown): ActionItemLatestUpdate | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Partial<ActionItemLatestUpdate>;
  if (typeof r.id !== "string" || !r.id || typeof r.kind !== "string" || typeof r.body !== "string") {
    return null;
  }
  return {
    id: r.id,
    kind: r.kind,
    body: r.body,
    author: typeof r.author === "string" ? r.author : "",
    auto: Boolean(r.auto),
    createdAt: typeof r.createdAt === "number" ? r.createdAt : 0,
  };
}

const LEGACY_STATUS: Record<string, ActionStatus> = {
  doing: "in_progress",
  executing: "in_progress",
  review: "in_review",
  staged: "todo",
};

/**
 * The status as served: the backend serves a column id of the ticket's scope
 * (an unknown or legacy stored value already reads as one), so the id is
 * kept exactly as served. A legacy alias (older local rows, before they reach
 * the store) reads as its column. A missing or unrecognised value stays as
 * it is (missing: ""): the scope's columns resolve it (an id the board lacks
 * reads as the board's fallback column), never an invented `todo` (Reviewer
 * with todo re-kinded done, an invented todo reads as DONE).
 */
export function normalizeActionStatus(value: unknown): ActionStatus {
  if (typeof value !== "string") return "";
  return LEGACY_STATUS[value] ?? value;
}

/** An agent a ticket can be given to: the id stored as its assignee and the name shown. */

/**
 * How a task's owner reads: the name shown inline and the hover text.
 * `linkedTicketOwners` and `formatActorDisplay` live in `@/lib/ticketOwnerDisplay`
 * and are re-exported above so Action Board callers keep a single import.
 */

/**
 * An owner-change update's text ("Assigned to <stored id>", written by the store) as it reads:
 * the owner through `ticketOwnerDisplay`; its hover text is the id when the agent is unknown.
 * Any other update reads as written.
 */
export function ownerChangeText(
  kind: string,
  body: string,
  display: (id: string) => TicketOwnerDisplay,
): { text: string; title?: string } {
  const assigned = kind === "assignee_change" ? /^Assigned to (.+)$/.exec(body) : null;
  if (!assigned) return { text: body };
  const owner = display(assigned[1]!);
  return { text: `Assigned to ${owner.name}`, ...(owner.unknown ? { title: owner.title } : {}) };
}

const SHA40_RE = /^[0-9a-fA-F]{40}$/;

/** Shorten a full 40-char git SHA to 8 chars; leave other text unchanged. */
/** A commit, which names a state of the code and is no file that can be opened. */
export const isCommitHash = (value: string) => /^[0-9a-f]{7,64}$/i.test(value.trim());

type LinkTarget = { toRef: string; toVersion?: string | null; metadata?: Record<string, unknown> };

/** A review proven by a commit alone: there is no document to open, and the verdict stands with the review. */
export const isCommitReceipt = (link: LinkTarget) => link.metadata?.docType === "review_receipt" && isCommitHash(link.toRef);

/** The version of a linked thing in words for a person. The round a proof came from is no version of it. */
export const linkVersion = (link: LinkTarget) =>
  link.toVersion && link.toVersion !== link.metadata?.roundRef ? shortSha(link.toVersion) : "";

export function shortSha(value: string): string {
  const trimmed = value.trim();
  return SHA40_RE.test(trimmed) ? trimmed.slice(0, 8) : trimmed;
}

/** True for historical duplicate manual notes emitted by older CLI status/assign commands. */
export function isLegacyCliDuplicateNote(update: {
  kind?: string;
  body?: string;
  auto?: boolean;
  source?: string;
}): boolean {
  if (update.auto || update.kind !== "note") return false;
  const body = (update.body ?? "").trim();
  if (!body) return false;
  return /^Status\s+\S+\s*->\s*\S+$/i.test(body) || /^Assigned\s+\S+\s*->\s*\S+$/i.test(body);
}

function humanPriorityToken(raw: string): string {
  const clean = raw.trim().toLowerCase();
  if (!clean || clean === "none") return "";
  return (PRIORITY_LABEL as Record<string, string>)[clean] ?? `${clean[0]!.toUpperCase()}${clean.slice(1)}`;
}

function humanStatusToken(raw: string, item?: { egregoreProjectId?: string | null }): string {
  const clean = raw.trim();
  if (!clean || clean.toLowerCase() === "none" || clean === "-") return "";
  const resolved = statusLabel(clean, item);
  if (resolved !== clean) return resolved;
  if (/^[a-z0-9]+(?:[_-][a-z0-9]+)+$/i.test(clean)) {
    return clean
      .split(/[_-]+/)
      .filter(Boolean)
      .map((part) => `${part[0]!.toUpperCase()}${part.slice(1).toLowerCase()}`)
      .join(" ");
  }
  return resolved;
}

/** Humanize a ticket update or activity line (status transitions, priorities, assignments, verdicts, SHAs). */
export function formatUpdateSummary(
  kind: string,
  body: string,
  display: (id: string) => TicketOwnerDisplay,
  item?: { egregoreProjectId?: string | null },
  resolveTicketRef?: (id: string) => string | null,
): { text: string; title?: string } {
  const trimmed = (body ?? "").trim();
  if (!trimmed) return { text: "" };

  if (kind === "assignee_change") {
    const legacyArrow = /^Assigned\s+(\S+)\s*(?:->|→)\s*(.+)$/.exec(trimmed);
    if (legacyArrow) {
      const target = legacyArrow[2]!.trim();
      if (!target || target === "-" || target.toLowerCase() === "unassigned") return { text: "Unassigned" };
      const owner = formatActorDisplay(target, display);
      return { text: `Assigned to ${owner.name}`, ...(owner.unknown ? { title: owner.title } : {}) };
    }
    const assigned = /^Assigned to (.+)$/.exec(trimmed);
    if (assigned) {
      const owner = formatActorDisplay(assigned[1]!, display);
      return { text: `Assigned to ${owner.name}`, ...(owner.unknown ? { title: owner.title } : {}) };
    }
    return { text: trimmed };
  }

  if (kind === "status_change") {
    const match = /^(?:Status:?\s+)?(.+?)\s*(?:->|→)\s*(.+)$/.exec(trimmed);
    if (match) {
      const before = humanStatusToken(match[1]!, item);
      const after = humanStatusToken(match[2]!, item) || match[2]!.trim();
      return { text: before ? `${before} → ${after}` : `Moved to ${after}` };
    }
    return { text: trimmed };
  }

  if (kind === "item.priority_changed") {
    const match = /^(?:Priority:?\s+)?(.+?)\s*(?:->|→)\s*(.+)$/.exec(trimmed);
    if (match) {
      const before = humanPriorityToken(match[1]!);
      const after = humanPriorityToken(match[2]!) || match[2]!.trim();
      return { text: before ? `Priority: ${before} → ${after}` : `Priority: ${after}` };
    }
    return { text: trimmed };
  }

  if (kind === "review.started") {
    const match = /^Review requested\s*·\s*(.+)$/.exec(trimmed);
    if (match) {
      const reviewer = formatActorDisplay(match[1]!, display);
      return { text: `Review requested · ${reviewer.name}`, ...(reviewer.unknown ? { title: reviewer.title } : {}) };
    }
    return { text: trimmed };
  }

  if (kind === "review.verdict") {
    const match = /^(PASS|HOLD)(?:\s*·\s*(.*))?$/i.exec(trimmed);
    if (match) {
      const verdict = match[1]!.toUpperCase() === "PASS" ? "Passed" : "Held";
      const rest = (match[2] ?? "").trim();
      return { text: rest ? `${verdict} · ${rest}` : verdict };
    }
    return { text: trimmed };
  }

  if (kind === "inbox.queued") {
    const match = /^Assignment to (.+?)\s*·\s*(.+)$/.exec(trimmed);
    if (match) {
      const recipient = formatActorDisplay(match[1]!, display);
      return {
        text: `Assignment to ${recipient.name} · ${match[2]!.trim()}`,
        ...(recipient.unknown ? { title: recipient.title } : {}),
      };
    }
    return { text: trimmed };
  }

  if (kind === "link.added" || kind === "link.removed") {
    const words = trimmed.split(/\s+/).map((token) => {
      if (SHA40_RE.test(token)) return token.slice(0, 8);
      if (token.startsWith("board-") && resolveTicketRef) {
        return resolveTicketRef(token) || token;
      }
      return token;
    });
    return { text: words.join(" ") };
  }

  return { text: trimmed.replace(/\b[0-9a-fA-F]{40}\b/g, (sha) => sha.slice(0, 8)) };
}

const UI_PART_LABELS: Record<string, string> = {
  ui: "UI",
  both: "Both",
  backend: "No UI",
  none: "No UI",
  no_ui: "No UI",
};

export function humanUiPartLabel(raw: unknown): string {
  const clean = typeof raw === "string" ? raw.trim() : "";
  if (!clean) return "—";
  return UI_PART_LABELS[clean.toLowerCase()] ?? `${clean[0]!.toUpperCase()}${clean.slice(1)}`;
}

const ATTRIBUTION_RULE_LABELS: Record<string, string> = {
  branch_name: "branch name",
  worktree_name: "worktree name",
  git_work_attribution: "git activity",
  front_matter: "page header",
  commit_message: "commit message",
  active_ticket: "active ticket",
  pact_backfill: "session history",
  brief_parse: "ticket brief",
  manual: "manual link",
};

export function humanAttributionRuleLabel(rule: unknown): string {
  const clean = typeof rule === "string" ? rule.trim() : "";
  if (!clean) return "Auto-linked";
  const mapped =
    ATTRIBUTION_RULE_LABELS[clean.toLowerCase()] ??
    clean.replaceAll(/[_-]+/g, " ").trim();
  return `Auto-linked from ${mapped}`;
}

export function normalizeAssignee(value: unknown): ActionAssignee {
  if (typeof value === "string") return { type: "user", id: value };
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { type: "user", id: "" };
  }
  const record = value as Partial<ActionAssignee> & { name?: string };
  // board.items_list projects the empty owner as an untyped id/name pair.
  // A typed identity or a picker value with the same spelling is still real.
  if (record.type == null && record.id === "unassigned" && record.name === "unassigned") {
    return { type: "user", id: "" };
  }
  return {
    type: normalizeEnum(record.type, ["user", "profile", "squad"], "user"),
    id: String(record.id || ""),
  };
}

export function normalizeOrigin(value: unknown): ActionOrigin {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { type: "user", id: "" };
  }
  const record = value as Partial<ActionOrigin>;
  return {
    type: normalizeEnum(
      record.type,
      ["user", "agent", "plan", "comment", "autopilot"],
      "user",
    ),
    id: String(record.id || ""),
  };
}

function normalizeFlatMetadata(
  value: unknown,
): Record<string, ActionMetadataValue> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, ActionMetadataValue> = {};
  for (const [key, item] of Object.entries(value)) {
    if (
      item === null ||
      typeof item === "string" ||
      typeof item === "number" ||
      typeof item === "boolean"
    ) {
      out[key] = item;
    }
  }
  return out;
}

export function assigneeLabel(assignee: ActionAssignee) {
  // Plain id reads naturally for users and agent profiles alike; the
  // type-prefixed form ("profile:coding-default") is detail-pane material.
  return assignee.id || "";
}

export function waitingOnLabel(item: Pick<ActionItem, "metadata">) {
  const value = item.metadata.waiting_on;
  if (value === null || value === undefined) return "";
  return String(value).trim();
}

export function actionDisplayTitle(
  item: Pick<
    ActionItem,
    "description" | "linearKey" | "linkedFile" | "repo" | "title"
  >,
): string {
  const title = cleanActionTitle(item.title);
  if (title) return title;
  const firstDescriptionLine = firstMeaningfulLine(item.description);
  if (firstDescriptionLine) return firstDescriptionLine;
  const linearKey = item.linearKey.trim();
  if (linearKey) return linearKey;
  const linkedFile = item.linkedFile.trim();
  if (linkedFile) return linkedFile.split(/[\\/]/).pop() || linkedFile;
  const repo = item.repo.trim();
  if (repo) return repo.split(/[\\/]/).pop() || repo;
  return "Untitled action";
}

function cleanActionTitle(value: string): string {
  const title = value.trim();
  if (
    title === "New action" ||
    title === "New Linear-linked action" ||
    title === "Untitled action"
  ) {
    return "";
  }
  return title;
}

/**
 * An untitled task's title: the description's first line with text, as clean
 * text (no Markdown marks; the folded card's own preview) and past a leading
 * "Now:" label, which names the part, not the task.
 */
function firstMeaningfulLine(value: string): string {
  for (const line of value.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const text = descriptionPreviewText(line).replace(/^now:\s*/i, "").trim();
    if (text) return text.slice(0, 80);
  }
  return "";
}

export function normalizeEnum<T extends string>(
  value: unknown,
  values: readonly T[],
  fallback: T,
): T {
  return values.includes(value as T) ? (value as T) : fallback;
}

export function normalizeStringArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map((item) => String(item).trim()).filter(Boolean);
  }
  if (typeof value === "string") {
    return value
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return [];
}

export function actionToDraft(item: ActionItem): DraftAction {
  const {
    id: _id,
    createdAt: _createdAt,
    updatedAt: _updatedAt,
    statusChangedAt: _statusChangedAt,
    ...draft
  } = item;
  return draft;
}

export function toDateKey(date: Date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function addDays(date: Date, days: number) {
  const next = new Date(date);
  next.setDate(next.getDate() + days);
  return next;
}

export function getActionBoardRouteState(
  routeParams: PaneParams | null | undefined,
) {
  return {
    filter: normalizeActionFilter(
      typeof routeParams?.filter === "string" ? routeParams.filter : undefined,
    ),
    routeProject:
      typeof routeParams?.project === "string" ? routeParams.project : "",
    routeProjectId:
      typeof routeParams?.projectId === "string" ? routeParams.projectId : "",
    search: typeof routeParams?.q === "string" ? routeParams.q : "",
    routeTrack:
      typeof routeParams?.track === "string" && routeParams.track
        ? (routeParams.track as ActionTrackTab)
        : ("all" as ActionTrackTab),
    view: normalizeActionView(
      typeof routeParams?.view === "string" ? routeParams.view : undefined,
    ),
  };
}

export function filterTitle(filter: ActionFilter) {
  const titles: Record<ActionFilter, string> = {
    all: "All",
    today: "Today",
    next7: "Next 7 Days",
    inbox: "Inbox",
    noproject: "No project",
    staging: "Unassigned",
    review: statusLabel("in_review"),
    agent: "Agent",
    human: "Human",
    linear: "Linear",
    done: statusLabel("done"),
  };
  return titles[filter];
}

function normalizeActionFilter(value: string | undefined): ActionFilter {
  const filters: ActionFilter[] = [
    "all",
    "today",
    "next7",
    "inbox",
    "noproject",
    "staging",
    "review",
    "agent",
    "human",
    "linear",
    "done",
  ];
  return filters.includes(value as ActionFilter)
    ? (value as ActionFilter)
    : "all";
}

/** A retired or unknown view (the old Projects view among them) opens the List. */
function normalizeActionView(value: string | undefined): ActionView {
  const views: ActionView[] = ["list", "kanban", "calendar", "ideas", "archived"];
  return views.includes(value as ActionView) ? (value as ActionView) : "list";
}

export function filterActionItems(
  items: ActionItem[],
  {
    filter,
    routeProject,
    routeProjectId,
    search,
    track = "all",
  }: {
    filter: ActionFilter;
    routeProject: string;
    routeProjectId: string;
    search: string;
    /** Applies only with a project selected; overview and all show every task. */
    track?: ActionTrackTab;
  },
) {
  const query = search.trim().toLowerCase();
  const today = toDateKey(new Date());
  const weekEnd = toDateKey(addDays(new Date(), 7));
  return items.filter((item) => {
    // The project id is authoritative: a task of that project matches whatever
    // display name it still carries (it keeps its old label after a rename).
    // Only a route without an id falls back to matching the stored name.
    if (routeProjectId) {
      if (item.egregoreProjectId !== routeProjectId) return false;
    } else if (routeProject && item.project !== routeProject) {
      return false;
    }
    if (routeProjectId && track === "none" && item.trackId) return false;
    if (
      routeProjectId &&
      track !== "all" &&
      track !== "overview" &&
      track !== "none" &&
      item.trackId !== track
    ) {
      return false;
    }
    if (filter === "today" && item.dueDate !== today) return false;
    if (
      filter === "next7" &&
      (!item.dueDate || item.dueDate < today || item.dueDate > weekEnd)
    ) {
      return false;
    }
    if (filter === "inbox" && item.project) return false;
    // Loose tasks: no linked project, whatever a stored project name says.
    if (filter === "noproject" && item.egregoreProjectId) return false;
    if (filter === "staging" && item.assignee.id) return false;
    if (filter === "review" && itemKind(item) !== "review") return false;
    if (
      filter === "agent" &&
      item.owner !== "agent" &&
      item.owner !== "mixed"
    ) {
      return false;
    }
    if (
      filter === "human" &&
      item.owner !== "human" &&
      item.owner !== "mixed"
    ) {
      return false;
    }
    if (filter === "linear" && item.source !== "linear") return false;
    if (filter === "done" && !isDone(item)) return false;
    if (!query) return true;
    return [
      item.ref ?? "",
      item.title,
      item.description,
      item.project,
      item.egregoreProjectId,
      assigneeLabel(item.assignee),
      waitingOnLabel(item),
      item.labels.join(" "),
      item.repo,
      item.repoUrl,
      item.branch,
      item.linkedFile,
      item.linkedPullRequest,
      item.linkedIssue,
      item.latestUpdate?.body,
      item.boardLinks?.filter(link => link.state === "active" && link.fromId === item.id)
        .map(link => link.toRef).join(" "),
      item.linearKey,
      item.linearUrl,
      item.jira?.state === "linked" ? item.jira.link.issueKey : "",
    ]
      .join(" ")
      .toLowerCase()
      .includes(query);
  });
}

export function groupActionItems(items: ActionItem[]) {
  const today = toDateKey(new Date());
  const tomorrow = toDateKey(addDays(new Date(), 1));
  const weekEnd = toDateKey(addDays(new Date(), 7));
  const groups = [
    { id: "overdue", label: "Overdue", items: [] as ActionItem[] },
    { id: "today", label: "Today", items: [] as ActionItem[] },
    { id: "tomorrow", label: "Tomorrow", items: [] as ActionItem[] },
    { id: "next7", label: "Next 7 Days", items: [] as ActionItem[] },
    { id: "later", label: "Later", items: [] as ActionItem[] },
    { id: "done", label: statusLabel("done"), items: [] as ActionItem[] },
  ];

  for (const item of items) {
    if (isDone(item)) {
      groups[5].items.push(item);
    } else if (item.dueDate && item.dueDate < today) {
      groups[0].items.push(item);
    } else if (item.dueDate === today) {
      groups[1].items.push(item);
    } else if (item.dueDate === tomorrow) {
      groups[2].items.push(item);
    } else if (item.dueDate && item.dueDate <= weekEnd) {
      groups[3].items.push(item);
    } else {
      groups[4].items.push(item);
    }
  }

  return groups.filter((group) => group.items.length > 0);
}

export function parseActionText(
  text: string,
  filter: ActionFilter,
  projects: ProjectMeta[],
): Partial<DraftAction> {
  const words = text.split(/\s+/);
  let title = text;
  const patch: Partial<DraftAction> = {
    title,
    dueDate: filter === "today" ? toDateKey(new Date()) : "",
  };

  const removeTokens: string[] = [];
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index];
    const lower = word.toLowerCase();
    if (lower === "@agent") {
      patch.owner = "agent";
      patch.executionMode = "run_in_background";
      removeTokens.push(word);
    } else if (lower === "@human") {
      patch.owner = "human";
      patch.executionMode = "manual";
      removeTokens.push(word);
    } else if (lower === "@mixed") {
      patch.owner = "mixed";
      patch.executionMode = "assist_in_chat";
      removeTokens.push(word);
    } else if (
      lower === "urgent" ||
      lower === "high" ||
      lower === "medium" ||
      lower === "low"
    ) {
      patch.priority = lower as ActionPriority;
      removeTokens.push(word);
    } else if (lower === "linear" && words[index + 1]) {
      patch.source = "linear";
      patch.linearKey = words[index + 1];
      patch.externalId = words[index + 1];
      removeTokens.push(word, words[index + 1]);
      index += 1;
    } else if ((lower === "due" || lower === "on") && words[index + 1]) {
      patch.dueDate = words[index + 1];
      removeTokens.push(word, words[index + 1]);
      index += 1;
    } else if (lower === "repo" && words[index + 1]) {
      patch.repo = words[index + 1];
      removeTokens.push(word, words[index + 1]);
      index += 1;
    } else if (lower === "branch" && words[index + 1]) {
      patch.branch = words[index + 1];
      removeTokens.push(word, words[index + 1]);
      index += 1;
    } else if (lower === "file" && words[index + 1]) {
      patch.linkedFile = words[index + 1];
      removeTokens.push(word, words[index + 1]);
      index += 1;
    } else if (word.startsWith("#") && word.length > 1) {
      const projectName = word.slice(1).replace(/_/g, " ");
      const project = projects.find(
        (candidate) =>
          candidate.name.toLowerCase() === projectName.toLowerCase(),
      );
      patch.project = project?.name ?? projectName;
      patch.egregoreProjectId = project?.id ?? "";
      removeTokens.push(word);
    }
  }

  title = words
    .filter((word) => !removeTokens.includes(word))
    .join(" ")
    .trim();
  patch.title = title || text;
  return patch;
}

export function parseJsonObjectFromText(
  content: string,
): Record<string, unknown> | null {
  const trimmed = content.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced?.[1]?.trim() ?? trimmed;
  try {
    const parsed = JSON.parse(candidate);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start < 0 || end <= start) return null;
    try {
      const parsed = JSON.parse(candidate.slice(start, end + 1));
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
}

/** A project's tracks (every state) in their stored order. */
export function projectTracks(tracks: readonly ActionTrack[], projectId: string): ActionTrack[] {
  return tracks
    .filter((track) => track.project_id === projectId)
    .sort((a, b) => a.position - b.position || a.created_at - b.created_at);
}

// Stories and subtasks (C37): `parent_id`, one level. A subtask is a ticket
// whose parent is a ticket on the board; one whose story is gone (a legacy
// edge) is shown and counted as its own ticket.

/** Each story's subtasks, keyed by the story's id. */
export function subtasksByStory(all: readonly ActionItem[]): Map<string, ActionItem[]> {
  const ids = new Set(all.map((item) => item.id));
  const stories = new Map<string, ActionItem[]>();
  for (const item of all) {
    if (!item.parent_id || !ids.has(item.parent_id)) continue;
    const list = stories.get(item.parent_id);
    if (list) list.push(item);
    else stories.set(item.parent_id, [item]);
  }
  return stories;
}

/**
 * The tickets a board shows as cards and every total counts: stories and
 * standalone tickets, never subtasks too. `all` is the whole board (a
 * filtered view still hides a subtask whose story is on the board).
 */
export function countedItems(items: readonly ActionItem[], all: readonly ActionItem[] = items): ActionItem[] {
  const ids = new Set(all.map((item) => item.id));
  return items.filter((item) => !item.parent_id || !ids.has(item.parent_id));
}

/**
 * The cards a filtered view shows: its stories and standalone tickets, and
 * the story of a subtask the filter kept without its story (a search that
 * matched only the subtask). Those stories are `revealed`: shown with their
 * subtasks open. Order follows `filtered`.
 */
export function storyCards(
  filtered: readonly ActionItem[],
  all: readonly ActionItem[] = filtered,
): { cards: ActionItem[]; revealed: Set<string> } {
  const byId = new Map(all.map((item) => [item.id, item]));
  const kept = new Set(filtered.map((item) => item.id));
  const cards: ActionItem[] = [];
  const shown = new Set<string>();
  const revealed = new Set<string>();
  for (const item of filtered) {
    // The card is the top of the item's tree, however deep the item sits (a repeat ends the climb).
    let story: ActionItem | undefined;
    const climbed = new Set([item.id]);
    for (let parent = item.parent_id ? byId.get(item.parent_id) : undefined; parent && !climbed.has(parent.id);
      parent = parent.parent_id ? byId.get(parent.parent_id) : undefined) {
      climbed.add(parent.id);
      story = parent;
    }
    const card = story ?? item;
    if (story && !kept.has(story.id)) revealed.add(story.id);
    if (shown.has(card.id)) continue;
    shown.add(card.id);
    cards.push(card);
  }
  return { cards, revealed };
}

/** Derived display progress: done out of not-dropped subtasks; null without subtasks. */
export function storyProgress(subtasks: readonly ActionItem[]): { done: number; total: number; allDropped: boolean } | null {
  if (!subtasks.length) return null;
  let done = 0;
  let total = 0;
  for (const item of subtasks) {
    const kind = itemKind(item);
    if (kind === "dropped") continue;
    total += 1;
    if (kind === "done") done += 1;
  }
  return { done, total, allDropped: total === 0 };
}

// The task tree an open task draws. `parent_id` is read as an association at
// any depth: a subtask is a ticket like any other and may have its own. The
// stored links are never trusted to be a tree (an item can be its own
// ancestor in a damaged store): every walk carries what it has seen.

const SUBTASK_ORDER: Record<ActionColumnKind, number> = { active: 0, review: 1, waiting: 2, not_started: 3, done: 4, dropped: 5 };

/**
 * The tickets whose parent is `id`, work in hand first and finished last
 * (stable within a kind). `ancestors` are the tickets already open above
 * `id`: none of them, nor `id` itself, is ever listed as its child.
 */
export function taskChildren(all: readonly ActionItem[], id: string, ancestors: ReadonlySet<string> = new Set()): ActionItem[] {
  return all
    .filter((item) => item.parent_id === id && item.id !== id && !ancestors.has(item.id))
    .map((item, index) => ({ item, index, rank: SUBTASK_ORDER[itemKind(item)] * 2 + (itemKind(item) === "not_started" && item.status === "backlog" ? 1 : 0) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.item);
}

/** The tickets above `item`, root first, parent last. Stops at a missing parent or a repeat. */
export function taskPath(all: readonly ActionItem[], item: ActionItem): ActionItem[] {
  const byId = new Map(all.map((entry) => [entry.id, entry]));
  const seen = new Set([item.id]);
  const path: ActionItem[] = [];
  for (let parent = item.parent_id ? byId.get(item.parent_id) : undefined; parent && !seen.has(parent.id);
    parent = parent.parent_id ? byId.get(parent.parent_id) : undefined) {
    seen.add(parent.id);
    path.unshift(parent);
  }
  return path;
}

/** When the ticket entered its column: the store's time, else (an older row) when it was done, else its last write. */
export function statusSince(item: Pick<ActionItem, "statusChangedAt" | "completedAt" | "updatedAt">): number {
  return item.statusChangedAt ?? item.completedAt ?? item.updatedAt;
}

/** O2: the obsolete hierarchy names never identify a ticket's kind. */
export const isLegacyHierarchyKind = (value: string) => /^(story|epic)$/i.test(value.trim());

/** Explicit ticket types take precedence over labels on older cards. */
export function taskType(item: Pick<ActionItem, "labels"> & Partial<Pick<ActionItem, "metadata">>): string {
  if (item.metadata?.workShape === "general") return "general";
  const declared = item.metadata?.ticketType;
  if (typeof declared === "string" && declared.trim() && !isLegacyHierarchyKind(declared)) {
    return declared.trim().toLowerCase();
  }
  const label = item.labels.find((entry) =>
    entry.startsWith("type:") && entry.length > 5 && !isLegacyHierarchyKind(entry.slice(5)));
  return label?.slice(5) ?? item.labels.find(entry => /^(bug|feature|improvement|chore)$/i.test(entry))?.toLowerCase() ?? "issue";
}

/** The acceptance criteria field as lines: list marks dropped, `[x]` read as met. */
export function criteriaLines(text: string): { text: string; done: boolean }[] {
  return text.split("\n").flatMap((raw) => {
    const line = raw.trim().replace(/^(?:[-*+]|\d+[.)])\s+/, "");
    const box = /^\[([ xX])\]\s*/.exec(line);
    const body = (box ? line.slice(box[0].length) : line).trim();
    return body ? [{ text: body, done: Boolean(box && box[1] !== " ") }] : [];
  });
}

/** Done over the track's tasks; cancelled tasks count in neither. */
export function trackProgress(
  items: readonly ActionItem[],
  trackId: string,
): { done: number; total: number } {
  let done = 0;
  let total = 0;
  for (const item of items) {
    if (item.trackId !== trackId || itemKind(item) === "dropped") continue;
    total += 1;
    if (isDone(item)) done += 1;
  }
  return { done, total };
}
