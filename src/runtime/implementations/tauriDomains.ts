import type { UnlistenFn } from "@tauri-apps/api/event";
import type {
  ProviderGroup,
  ScaffoldInfo,
} from "@/lib/types";
import { devJsonFallback } from "../transports/devFallback";
import { hasMobileBridge } from "../transports/mobile";
import {
  invokeBackend,
  invokeBackendWithDevFallback,
  PROFILE_COMMAND_TIMEOUT_MS,
} from "../transports/nativeBackend";
import { CHANNEL_WINDOW_EVENTS, listenWindowEvent } from "../lanes/coreLanes";
import { withProjectPageRefusals } from "../projectPages";
import type { ProjectDecisionBacklink } from "./projectDocs";
import type {
  InitResult,
  StoredCallMode,
} from "./tauriCommands";

export type LensChannel =
  | "agents_changed"
  | "action_items_changed"
  | "profiles_changed"
  | "sessions_changed"
  | "projects_changed"
  | "scaffold_profiles_changed"
  | "scaffold_configs_changed"
  | "instructions_changed"
  | "agent_settings_changed"
  | "display_shape_updated";

/** Listen for one kind of change. Changes arrive on bus lanes (or the agui
 * bridge for sessions and projects) and become window events; this listens to
 * the window event for `channel` (audit D4). Nothing emits these names
 * as raw native channels any more. */
export async function subscribe<T = unknown>(
  channel: LensChannel,
  handler: (payload: T) => void,
): Promise<UnlistenFn> {
  return listenWindowEvent<T>(CHANNEL_WINDOW_EVENTS[channel], handler);
}

// ----- Sessions ------------------------------------------------------------
//
// Sessions persist the running agent + its conversation across Lens
// restarts. The Python side auto-saves at the end of every send_message;
// these commands let the UI explicitly browse, rename, delete, switch
// between, and start fresh sessions.

export interface SessionMeta {
  id: string;
  title: string;
  provider: string;
  scaffolds: string[];
  created_at: number;
  updated_at: number;
  current_cycle?: number | null;
  total_input_tokens?: number | null;
  total_output_tokens?: number | null;
  total_tokens?: number | null;
  last_input_tokens?: number | null;
  last_output_tokens?: number | null;
  last_total_tokens?: number | null;
  parent_id?: string | null;
  branch_id?: string | null;
  parent_branch_id?: string | null;
  branch_kind?: "worker" | "auxiliary" | string | null;
  auxiliary_kind?: "overseer" | string | null;
  target_branch_id?: string | null;
  fork_ref?: Record<string, unknown> | null;
  project_id?: string | null;
  is_current: boolean;
  is_running?: boolean;
  active_task_id?: string | null;
  hydration_state?: string | null;
  archived_at?: number | null;
  provider_request_count?: number;
  provider_request_counts_by_turn?: Record<string, number>;
  outbound_ai_request_count?: number;
  outbound_ai_request_counts_by_turn?: Record<string, number>;
  outbound_ai_request_log?: Record<string, unknown>[];
  awaiting_assistant?: boolean;
  terminal_chat_kind?: string | null;
  terminal_chat_role?: string | null;
  terminal_tool_status?: string | null;
  profile_id?: string | null;
  profile_name?: string | null;
  agent_id?: string | null;
  agent_name?: string | null;
  runtime_source?: string | null;
  chat_head?: {
    message_count?: number | null;
    head_message_id?: string | null;
    head_message_role?: string | null;
  } | null;
}

export interface SessionListResult {
  sessions: SessionMeta[];
  current_session_id: string | null;
}

export interface SessionDetailsResult {
  session_id?: string | null;
  directory?: string | null;
  exists: boolean;
  meta?: Record<string, unknown> | null;
  raw_request_count?: number | null;
  raw_requests_path?: string | null;
}

export interface ProjectMeta {
  id: string;
  name: string;
  created_at: number;
  updated_at: number;
  session_count: number;
  description?: string;
  status?: string;
  status_revision?: number;
  color?: string | null;
  icon?: string | null;
  appearance?: Record<string, unknown> | null;
}

export interface ProjectListResult {
  projects: ProjectMeta[];
}

export interface ProjectTrustPolicy {
  default_resource_trust: string;
  allow_cross_resource_file_ops: boolean;
  allow_shell_in_trusted_repos: boolean;
  allow_network_connectors: boolean;
  require_review_for_external_write: boolean;
}

export interface Project {
  id: string;
  name: string;
  description: string;
  status: string;
  status_revision?: number;
  color?: string | null;
  icon?: string | null;
  created_at: number;
  updated_at: number;
  purpose: string;
  instructions: string;
  default_profile_id?: string | null;
  default_scaffold_profile_id?: string | null;
  trust_policy: ProjectTrustPolicy;
  metadata: Record<string, unknown>;
}

export interface ProjectResource {
  id: string;
  project_id: string;
  kind: string;
  label: string;
  uri: string;
  path?: string | null;
  external_source?: string | null;
  external_id?: string | null;
  role: string;
  trust_level: string;
  created_at: number;
  updated_at: number;
  metadata: Record<string, unknown>;
}

export interface ProjectResourceRelation {
  id: string;
  project_id: string;
  from_resource_id: string;
  to_resource_id: string;
  relation: string;
  created_at: number;
  metadata: Record<string, unknown>;
}

export interface ProjectRuntimeLink {
  id: string;
  project_id: string;
  kind: string;
  /** Where the target lives (e.g. a gateway URL); `null` on legacy rows. */
  source: string | null;
  target_id: string;
  role: string;
  created_at: number;
  updated_at: number;
  metadata: Record<string, unknown>;
  /** Host-stamped owner; `null` when the row is unstamped or legacy. */
  provider_id: string | null;
  integration_id: string | null;
}

export type ProjectRuntimeLinkMetadataValue = string | number | boolean | null;

/**
 * A runtime link write. `source` is a locator stored verbatim, never a
 * credential: tokens and cookies must not be placed in it. Omitted
 * `role`/`metadata` leave an existing link's values unchanged.
 */
export interface ProjectRuntimeLinkInput {
  kind: string;
  source: string;
  target_id: string;
  role?: string;
  metadata?: Record<string, ProjectRuntimeLinkMetadataValue>;
}

export interface ProjectRuntimeLinkOwner {
  provider_id: string;
  integration_id: string;
}

/** Bounded result of a scoped runtime link write. */
export interface ProjectRuntimeLinkReceipt {
  id: string;
  kind: string;
  source: string;
  targetId: string;
  role: string;
  createdAt: number;
  updatedAt: number;
}

// ----- Project manager designation (contract C41) --------------------------
//
// Trusted Projects host only: not part of the scoped provider door and never
// granted by `runtimeLinks.write`.

export type ProjectManagerPolicy = "auto" | "explicit" | "cleared";

/** Derived on read: `dangling` = stored reference whose row is gone or changed. */
export type ProjectManagerStatus = "set" | "unset" | "dangling";

/** A stored reference to one runtime link row and its exact identity. */
export interface ProjectManagerLinkRef {
  link_row_id: string;
  kind: string;
  source: string;
  target_id: string;
}

/**
 * Eligibility the host observed at preflight, before dispatch. It is not a
 * claim that the target is live at commit.
 */
export interface ProjectManagerEvidence {
  /** Integer epoch milliseconds. */
  observed_at: number;
  /** The source the provider resolved the candidate under: the link's own source. */
  source: string;
}

/** A link of the project the host validated through its provider. */
export interface ProjectManagerCandidate extends ProjectManagerLinkRef {
  evidence: ProjectManagerEvidence;
}

/** What the caller saw; re-checked in the write transaction. */
export interface ProjectManagerExpected {
  /** The designation revision (0 when the project has no designation row). */
  designation_revision: number;
  /** Ids of ALL runtime links of the project, of every kind; compared as a set. */
  link_set: readonly string[];
  /**
   * The trusted host's per-call PM-eligibility assertion: 1-16 unique link
   * kinds, order without meaning. Required by initialise, set and promotion;
   * never sent by clear or reset. It is not a verified registry version and
   * is never persisted. For an explicit selection the host captures the
   * integration's manifest-declared `projectManagerKind`.
   */
  eligible_kinds?: readonly string[];
}

/** A capture that carries the eligible scope (initialise, set, promotion). */
export type ProjectManagerScopedExpected = ProjectManagerExpected & {
  eligible_kinds: readonly string[];
};

/** Evidence for promoting R[0] when the PM's link is removed. */
export interface ProjectManagerPromotion {
  expected: ProjectManagerScopedExpected;
  candidate: ProjectManagerCandidate;
}

export interface ProjectManagerState {
  project_id: string;
  policy: ProjectManagerPolicy;
  revision: number;
  status: ProjectManagerStatus;
  link: ProjectManagerLinkRef | null;
  evidence: ProjectManagerEvidence | null;
  promoted_from_row_id: string | null;
  /** Epoch milliseconds. */
  promoted_at: number | null;
  /** Epoch milliseconds; `null` when the project has no designation row. */
  updated_at: number | null;
  /** The link removal that left the designation unset without a valid promotion. */
  vacated_from_row_id: string | null;
  /** Epoch milliseconds. */
  vacated_at: number | null;
  /**
   * Derived: no row, or `auto` with no reference, no vacated record and a
   * known removal history.
   */
  initialisable: boolean;
  /**
   * Derived: an upgraded `auto` row with no reference whose removal history
   * is unknown; it needs `resetManagerToAuto`, `setManager` or
   * `clearManager` before it can initialise.
   */
  reset_required: boolean;
  /** Ids of all the project's runtime links in association order (created_at, id). */
  link_set: string[];
}

export type ProjectManagerUnchangedCode = "already_current" | "not_initialisable";
export type ProjectManagerUnavailableCode = "no_candidate" | "not_first_link";
export type ProjectManagerConflictCode =
  | "stale_revision"
  | "stale_link_set"
  | "candidate_mismatch";

/** Every write result carries the current designation, read in its transaction. */
export type ProjectManagerWriteResult =
  | { status: "committed"; state: ProjectManagerState }
  | {
      status: "unchanged";
      code: ProjectManagerUnchangedCode;
      message: string;
      state: ProjectManagerState;
    }
  | {
      status: "unavailable";
      code: ProjectManagerUnavailableCode;
      message: string;
      state: ProjectManagerState;
    }
  | {
      status: "conflict";
      code: ProjectManagerConflictCode;
      message: string;
      state: ProjectManagerState;
    };

/** The `project_manager` fragment of a `projects_changed` payload. */
export interface ProjectManagerChange {
  change: "initialised" | "set" | "cleared" | "reset_to_auto" | "promoted" | "unset";
  revision: number;
}

export interface ProjectWorkLink {
  id: string;
  project_id: string;
  source: string;
  target_id: string;
  role: string;
  created_at: number;
  updated_at: number;
  metadata: Record<string, unknown>;
}

export interface ProjectDetail {
  project: Project;
  resources: ProjectResource[];
  resource_relations: ProjectResourceRelation[];
  runtime_links: ProjectRuntimeLink[];
  work_links: ProjectWorkLink[];
  sessions: SessionMeta[];
}

export interface ProjectStatusDigestResult {
  project_id: string;
  project_name: string;
  summary: string;
  running_sessions: number;
  idle_sessions: number;
  open_actions: number;
  in_progress_actions: number;
  waiting_on_user: number;
  draft_plans: number;
  open_plan_comments: number;
  updated_at: number;
  sessions: Array<Record<string, unknown>>;
  actions: Array<Record<string, unknown>>;
  docs: Array<Record<string, unknown>>;
}

export interface ProjectDocSummary {
  project_id: string;
  kind: string;
  slug: string;
  title: string;
  status: string;
  importance: string;
  category?: string | null;
  repo?: string | null;
  owner?: string | null;
  updated_at: number;
  path: string;
  wikilinks: string[];
  metadata: Record<string, unknown>;
  /** The header's date, depends_on and related (absent from older backends). */
  date?: string | null;
  depends_on?: string[];
  related?: string[];
  /** Every header key as written, in order; a list value is an array. */
  header?: Record<string, string | string[]>;
  /** Ticked and total Markdown task boxes in the body. */
  checklist_done?: number;
  checklist_total?: number;
  /** Short plain-text lead from the page's BottomLine or opening paragraph. */
  lead?: string | null;
  /** Approximate word count of the page body for reading-time estimates. */
  word_count?: number | null;
  /** Iteration 6: the page's section (its `section:` header, else plans/reports
   *  by folder; null for an unsectioned doc). */
  section?: string | null;
  /** SHA-256 of the file's bytes as read: pass it back as `expected_sha256`. */
  sha256?: string;
  /** Decision aliases ("D-112") the page cites, in order. */
  decision_refs?: string[];
  /** Who owns the page, by the file owner rule: the owner set in Lens, else
   *  (never set) the header `author`. Null when nobody, or once cleared. */
  contributors?: string[];
  last_author?: string | null;
  added?: number | null;
  removed?: number | null;
  page_owner?: string | null;
  /** Where page_owner came from; absent when the backend did not resolve it. */
  page_owner_source?: "record" | "page_author" | "mockup_owner" | "none" | null;
}

export interface ProjectDoc extends ProjectDocSummary {
  content: string;
  body: string;
  /** Set when read via a redirect from a previously renamed slug. */
  redirected_from?: string | null;
}

export interface ProjectDocsListResult {
  project_id: string;
  kind: string;
  docs: ProjectDocSummary[];
}

export interface ProjectDocIndexResult {
  project_id: string;
  generated_at: number;
  plans: ProjectDocSummary[];
  by_category: Record<string, ProjectDocSummary[]>;
  by_repo: Record<string, ProjectDocSummary[]>;
  links: Array<Record<string, string>>;
  /** Decision alias -> the pages citing it (absent from older backends). */
  decision_backlinks?: Record<string, ProjectDecisionBacklink[]>;
}

export interface ProjectDashboardLayoutResult {
  project_id: string;
  path: string;
  content: Record<string, unknown>;
  updated_at?: number | null;
}

export interface ProjectGitChange {
  path: string;
  absolute_path: string;
  status: string;
  additions: number;
  deletions: number;
  binary: boolean;
}

export interface ProjectGitChangesResult {
  repo_path: string;
  branch: string;
  base_ref?: string | null;
  changes: ProjectGitChange[];
  selected_path?: string | null;
  diff?: string | null;
  diff_truncated: boolean;
  error?: string | null;
  updated_at: number;
}

export interface ProjectPlanCommentAuthor {
  type: "user" | "agent" | string;
  id: string;
}

export interface ProjectPlanCommentReply {
  id: string;
  author: ProjectPlanCommentAuthor;
  body: string;
  round: number;
  created_at: number;
}

export interface ProjectPlanComment {
  id: string;
  quote: string;
  quote_offset?: number | null;
  anchor: string;
  body: string;
  author: ProjectPlanCommentAuthor;
  created_at: number;
  updated_at: number;
  round: number;
  resolved: boolean;
  resolved_round?: number | null;
  drifted: boolean;
  drifted_on_round?: number | null;
  replies: ProjectPlanCommentReply[];
}

export interface ProjectPlanCommentsResult {
  project_id: string;
  kind: string;
  slug: string;
  path: string;
  round: number;
  comments: ProjectPlanComment[];
  open_count: number;
}

/** The seven built-in column ids every board starts with (C37 "Columns"). */
export type BuiltInActionStatus =
  | "backlog"
  | "todo"
  | "in_progress"
  | "in_review"
  | "done"
  | "blocked"
  | "cancelled";

/** A column id of the ticket's scope: a built-in, or one the user added. */
export type ActionTicketStatus = BuiltInActionStatus | (string & {});

/** What a column means to Lens, whatever its name (C37 "Columns"). */
export type ActionColumnKind = "not_started" | "active" | "waiting" | "review" | "done" | "dropped";

/** A board column, keyed by (project_scope, id); `project_scope` "" = tickets with no project. */
export interface ActionColumn {
  id: string;
  project_scope: string;
  name: string;
  kind: ActionColumnKind;
  /** "" or a board colour token. */
  colour: string;
  position: number;
  /**
   * "Count in metrics": false leaves the column's tickets on the board and out
   * of every count (`countsInMetrics`). Absent (an older backend) = counted.
   */
  counts_in_metrics?: boolean;
}

export interface ActionColumnsResult {
  project_scope: string;
  columns: ActionColumn[];
  /** New tickets with no column go here; always of kind not_started. */
  fallback_id: string;
}

export interface ActionColumnCreateInput {
  name: string;
  kind: ActionColumnKind;
  colour?: string;
  counts_in_metrics?: boolean;
}

export interface ActionColumnUpdateInput {
  name?: string;
  kind?: ActionColumnKind;
  colour?: string;
  counts_in_metrics?: boolean;
}

/** Epic, story and ticket are one record with a kind (ruling 2). */
export type ActionItemKind = "epic" | "story" | "ticket";

export interface ActionItemsGroupIntoStoryInput {
  /** The story's project ("" = no project); every picked ticket is of it. */
  project_id: string;
  title: string;
  item_ids: string[];
  /** The story's column; empty = the board's start column. */
  status?: string;
  /** Each picked ticket's `updatedAt` as seen when picked: a ticket changed since is refused (a repeat submit included). */
  expected_updated_at?: Record<string, number>;
  /** Explicit intent to move a ticket out of its story: its current parent id. Without it, a ticket in a story is refused. */
  expected_parent_ids?: Record<string, string>;
}

export interface ActionItemsGroupIntoStoryResult {
  story: PersistedActionItem;
  items: PersistedActionItem[];
}

export type ActionTicketPriority = "urgent" | "high" | "medium" | "low" | "none";

export interface ActionItemAssignee {
  type: "user" | "profile" | "squad";
  id: string;
}

export interface ActionItemOrigin {
  type: "user" | "agent" | "plan" | "comment" | "autopilot";
  id: string;
}

export type ActionItemManualUpdateKind =
  | "started"
  | "sent_to_review"
  | "held"
  | "passed"
  | "shipped"
  | "blocked"
  | "note";

export type ActionItemAutoUpdateKind = "status_change" | "assignee_change";

export type ActionItemUpdateKind = ActionItemManualUpdateKind | ActionItemAutoUpdateKind;

export type ActionItemUpdateSource = "ui" | "cli" | "bus" | "auto";

export interface ActionItemLatestUpdate {
  id: string;
  kind: ActionItemUpdateKind;
  body: string;
  author: string;
  auto: boolean;
  createdAt: number;
}

export interface ActionItemUpdate {
  id: string;
  itemId: string;
  kind: ActionItemUpdateKind;
  body: string;
  findings: string[];
  author: string;
  source: ActionItemUpdateSource;
  auto: boolean;
  createdAt: number;
  busMessageId?: string | null;
}

export interface ActionItemUpdatesListResult {
  updates: ActionItemUpdate[];
}

export interface ActionItemUpdateAddInput {
  item_id: string;
  body: string;
  kind?: ActionItemManualUpdateKind;
  findings?: string[];
  author?: string;
  source?: Exclude<ActionItemUpdateSource, "auto">;
  bus_message_id?: string;
}

export interface PersistedActionItem {
  /** Read-only: the list left out this ticket's text and links. What is missing is not empty. */
  lean?: boolean;
  /** Read-only, batch-projected links touching this ticket. */
  boardLinks?: readonly BoardLink[];
  currentStep?: string | null;
  sortOrder?: number | null;
  id: string;
  /**
   * Display alias `T-<n>` of `id`, served by the store. Unique within this
   * Lens data root only; never changed or recycled. Ignored when sent.
   */
  ref?: string | null;
  title: string;
  description: string;
  /** Served: a column of the ticket's scope (an unknown or legacy stored value reads as one). */
  status: ActionTicketStatus;
  /** Output only: the stored status when it differs from the served one. */
  statusRaw?: string | null;
  owner: string;
  executionMode: string;
  priority: ActionTicketPriority;
  source: string;
  project: string;
  egregoreProjectId: string;
  /**
   * Optional track of `egregoreProjectId`; `null` or absent = no track.
   * The backend refuses a track of another project and clears it when the
   * item moves project, unless the same write names a track of the new one.
   */
  trackId?: string | null;
  assignee: ActionItemAssignee;
  activeReview?: {
    holdCount?: number;
    holdReasons?: string[];
    roundRef: string;
    round: number;
    reviewerId: string | null;
    pin?: string | null;
    verdict?: string | null;
    receipt?: string | null;
    repro?: string | null;
  } | null;
  /** Output only (D6): standing planned reviewer or project default before review. */
  plannedReviewerId?: string | null;
  plannedReviewerSource?: "ticket" | "project" | null;
  /** Only written: who will review a ticket (or who is asked when in review). */
  reviewerId?: string;
  acceptance_criteria: string;
  origin: ActionItemOrigin;
  parent_id?: string | null;
  /** Epic, story or ticket (one record, ruling 2). Absent (older rows) = ticket. */
  kind?: ActionItemKind;
  /** In Ideas: off the board and out of every count until promoted (ruling 3). */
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
   * When the ticket last changed column (epoch ms): its time in status.
   * Owned by the store; ignored when sent. Absent on an older backend.
   */
  statusChangedAt?: number | null;
  metadata: Record<string, string | number | boolean | null>;
  /** Output only: derived from linked tickets (unfinished `blocked_by`). */
  blocked?: boolean;
  /** Output only: count of unfinished `blocked_by` tickets. */
  blockedByCount?: number;
  /** Output only: refs of unfinished `blocked_by` tickets (e.g. `[""]`). */
  blockedByRefs?: string[];
  /** Output only: number of documents linked to this ticket. */
  documentCount?: number;
  /** Output only: number of ticket-to-ticket links on this ticket. */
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
  /** Output only: monotonic board-lane sequence number across action_items/board_items. */
  boardSeq?: number | null;
}

export type ActionItemDocumentKind = "file" | "url";

export type ActionItemLinkKind =
  | "relates_to"
  | "blocks"
  | "blocked_by"
  | "duplicates"
  | "duplicated_by"
  | "causes"
  | "caused_by"
  | "supersedes"
  | "superseded_by"
  | "regression_of"
  | "regressed_by";

export interface ActionItemDedupeResolution {
  action: "add_update" | "link_and_create" | "create_distinct";
  target_item_id?: string | null;
  link_kind?: ActionItemLinkKind | null;
  reason?: string;
}

export interface ActionItemDuplicateMatch {
  item_id: string;
  ref: string | null;
  title: string;
  status: string;
  status_kind: string;
  project_id: string;
  score: number;
  dense_score: number;
  lexical_score: number;
  anchor_bonus: number;
  classification: "strong_duplicate" | "possible_duplicate" | "possible_regression";
  shared_anchors: string[];
  snippet: string;
  archived: boolean;
  via_archived_id: string | null;
  via_archived_ref: string | null;
}

export interface ActionItemCheckDuplicatesInput {
  title: string;
  description?: string;
  labels?: string[];
  project_id?: string;
  exclude_item_id?: string | null;
  include_cross_project?: boolean;
  limit?: number;
}

export interface ActionItemCheckDuplicatesResult {
  mode: "hybrid" | "lexical_fallback";
  model_id: string;
  verdict: "clear" | "warn" | "block";
  blocked: boolean;
  strong_threshold: number;
  medium_threshold: number;
  matches: ActionItemDuplicateMatch[];
}

export interface ActionItemArchiveInput {
  id: string;
  reason: string;
  actor?: string;
  canonical_item_id?: string | null;
  link_kind?: "duplicates" | "supersedes";
  expected_project_id?: string | null;
}

export interface ActionItemRestoreInput {
  id: string;
  actor?: string;
  note?: string;
  expected_project_id?: string | null;
}

export interface ActionDedupeSweepInput {
  project_id?: string | null;
  dry_run?: boolean;
  max_open?: number;
  min_score?: number;
  actor?: string;
}

export interface ActionDedupeSweepCluster {
  cluster_hash: string;
  project_id: string;
  action_kind: "duplicate" | "superseded" | "related";
  canonical_item_id: string;
  canonical_ref: string | null;
  duplicate_item_ids: string[];
  duplicate_refs: string[];
  max_score: number;
  shared_anchors: string[];
  evidence: string;
  decision_id: string | null;
  decision_ref: string | null;
  skipped_reason: string | null;
}

export interface ActionDedupeSweepResult {
  mode: "hybrid" | "lexical_fallback";
  scanned_count: number;
  clusters_found: number;
  decisions_created: number;
  open_dedupe_decisions: number;
  skipped_decided: number;
  skipped_open: number;
  skipped_cap: number;
  clusters: ActionDedupeSweepCluster[];
}

export interface ActionDedupeSweepSchedule {
  paused: boolean;
  interval_secs: number;
  max_open: number;
  last_run_at_ms: number | null;
  next_run_at_ms: number | null;
  updated_by: string;
  updated_at_ms: number | null;
}

export interface ActionDedupeSweepScheduleSetInput {
  paused: boolean;
  interval_secs?: number;
  max_open?: number;
  actor?: string;
}

export interface ActionItemDocument {
  id: string;
  item_id: string;
  kind: ActionItemDocumentKind;
  target: string;
  label: string;
  file_name: string;
  location: string;
  exists: boolean;
  is_image: boolean;
  created_at: number;
  created_by: string;
}

export interface ActionItemLink {
  id: string;
  kind: ActionItemLinkKind;
  target_item_id: string;
  target_ref: string | null;
  target_title: string;
  target_status: ActionTicketStatus;
  target_status_kind: ActionColumnKind;
  target_assignee: ActionItemAssignee;
  target_project_id: string;
  created_at: number;
  created_by: string;
}

export interface ActionItemAssociationsResult {
  item_id: string;
  documents: ActionItemDocument[];
  links: ActionItemLink[];
  blocked: boolean;
  blocked_by_refs: string[];
}

export interface ActionItemDocumentImageResult {
  document_id: string;
  mime_type: string;
  byte_length: number;
  data_url: string;
}

export interface ActionItemsListResult {
  items: PersistedActionItem[];
  headSeq?: number;
}

export interface ActionBoardTombstone {
  key: string;
  lastSeq: number;
  deletedAt: number;
}

export interface ActionBoardChangesSinceResult {
  headSeq: number;
  fullReload: boolean;
  items: PersistedActionItem[];
  deletedItemIds: string[];
  tracks: ActionTrack[];
  deletedTrackIds: string[];
  columnScopes: ActionColumnsResult[];
  decisions: ActionDecision[];
  deletedDecisionIds: string[];
  updatedItemIds: string[];
  associatedItemIds: string[];
  tombstones: ActionBoardTombstone[];
}

export type ActionTrackState = "active" | "archived";

/** A track (epic/category) inside one project. Times are epoch ms. */
export interface ActionTrack {
  id: string;
  /** Display alias `TR-<n>`; unique within this Lens data root only. */
  ref: string;
  project_id: string;
  name: string;
  summary: string;
  position: number;
  state: ActionTrackState;
  created_at: number;
  updated_at: number;
}

export interface ActionTracksListResult {
  tracks: ActionTrack[];
}

export interface ActionTrackCreateInput {
  name: string;
  summary?: string;
}

/** Omitted fields keep their stored values. */
export interface ActionTrackUpdateInput {
  name?: string;
  summary?: string;
  state?: ActionTrackState;
}

// ----- Action Board decisions (C43) ---------------------------------------
//
// A question with frozen options, a state and an append-only answer history.
// The host assigns every id, alias (`D-<n>`), option key, state, revision and
// the asker; the bindings below send only their verbs' own fields. Times are
// epoch milliseconds.

export type ActionDecisionState = "open" | "decided" | "withdrawn";
/** `import` and `agent_door` are reserved names; only `local_user` is written. */
export type ActionDecisionOrigin = "local_user" | "import" | "agent_door";
export type ActionDecisionEventAction = "approve" | "change" | "reopen" | "withdraw" | "imported";

/** `key` is `a`..`h` by position, assigned by the host. */
export interface ActionDecisionOption {
  key: string;
  label: string;
  description: string;
}

/** Who asked or answered, stamped by the host. */
export interface ActionDecisionActor {
  type: "user" | "agent";
  id: string;
  label: string;
}

/** One immutable history row (an answer, a reopen or a withdrawal). */
export interface ActionDecisionEvent {
  id: string;
  decision_id: string;
  /** 1-based position in the decision's history. */
  number: number;
  action: ActionDecisionEventAction;
  option_key: string | null;
  /** A copy of the option's label at answer time. */
  option_label: string | null;
  text: string | null;
  note: string;
  by: ActionDecisionActor;
  source: ActionDecisionOrigin;
  /** The revision the decision reached with this row. */
  decision_revision: number;
  created_at: number;
}

export type ActionDecisionAsker = { kind: "person" | "agent" | "system"; id: string };

export interface ActionDecision {
  id: string;
  /** Display alias `D-<n>`; unique within this Lens data root only, never reused. */
  ref: string;
  project_id: string | null;
  track_id: string | null;
  title: string;
  context: string;
  area: string;
  options: ActionDecisionOption[];
  recommended_key: string | null;
  recommendation: string;
  state: ActionDecisionState;
  origin: ActionDecisionOrigin;
  asked_by: ActionDecisionActor;
  /** Descriptive metadata, independent of the authenticated writer. */
  asker?: ActionDecisionAsker | null;
  linked_ticket_id?: string | null;
  /** The current answer while `decided`, else `null`. */
  answer: ActionDecisionEvent | null;
  revision: number;
  created_at: number;
  updated_at: number;
  decided_at: number | null;
}

/** True totals per state for the list's project scope (never page sizes). */
export interface ActionDecisionCounts {
  open: number;
  decided: number;
  withdrawn: number;
}

/** `project_id` scopes the list; `state` filters the rows, never the counts. */
export interface ActionDecisionsListInput {
  project_id?: string;
  state?: ActionDecisionState;
  /** 1..100, default 50. */
  limit?: number;
  /** A previous page's `next_cursor`, passed back verbatim. */
  cursor?: string;
}

/** One page in `D-<n>` order; `next_cursor` is `null` exactly on the last page. */
export interface ActionDecisionsListResult {
  decisions: ActionDecision[];
  counts: ActionDecisionCounts;
  has_more: boolean;
  next_cursor: string | null;
}

/** A new open decision, asked by the local user. Option keys are assigned by position. */
export interface ActionDecisionCreateInput {
  project_id?: string;
  track_id?: string;
  title: string;
  context?: string;
  area?: string;
  options?: Array<{ label: string; description?: string }>;
  recommended_key?: string;
  recommendation?: string;
  asker?: ActionDecisionAsker | null;
  linked_ticket_id?: string | null;
}

export interface ActionDecisionMetadataInput {
  asker?: ActionDecisionAsker | null;
  linked_ticket_id?: string | null;
}

/**
 * `approve` selects the STORED recommended option and takes no option or
 * text; `change` takes exactly one stored option key or written text.
 */
export type ActionDecisionAnswerInput =
  | { via: "approve"; note?: string }
  | { via: "change"; option_key: string; note?: string }
  | { via: "change"; text: string; note?: string };

/**
 * `ok`: committed. `conflict`: `expected_revision` was stale; nothing was
 * written and `decision` is the current row.
 */
export interface ActionDecisionWriteResult {
  status: "ok" | "conflict";
  decision: ActionDecision;
}

/** One page of a decision's history in `number` order; `total` is the true count. */
export interface ActionDecisionEventsListResult {
  decision_id: string;
  events: ActionDecisionEvent[];
  total: number;
  has_more: boolean;
  next_cursor: string | null;
}

/** What a display alias names in this Lens data root. */
export interface RefLookupResult {
  ref: string;
  kind: "task" | "track" | "comment_thread" | "comment" | "decision";
  task: PersistedActionItem | null;
  track: ActionTrack | null;
  thread: CommentThread | null;
  comment: CommentEntry | null;
  decision: ActionDecision | null;
}

// ----- Comment threads (core `comments` domain) ---------------------------
//
// Threads about a typed subject, append-only comments, explicit recipients.
// Storing or listing never reads files, sends messages or edits anything.
// `id`s are immutable primary ids; `ref`s (`TH-<n>`, `TH-<n>#<m>`) are
// display aliases unique within this Lens data root only.

export interface CommentTaskSubject {
  kind: "task";
  v: 1;
  /** The task's stable primary id. */
  taskId: string;
}

/** An Action Board decision (C43); the thread takes the decision's own project. */
export interface CommentDecisionSubject {
  kind: "decision";
  v: 1;
  /** The decision's stable primary id. */
  decisionId: string;
}

/**
 * CodeMirror convention: 1-based lines, 0-based UTF-16 columns, start
 * inclusive, end exclusive. Without columns: whole lines, inclusive.
 */
export interface CommentFileRange {
  startLine: number;
  endLine: number;
  startColumn?: number;
  endColumn?: number;
}

/**
 * A captured reference to a span of a file: not permission to read the path
 * and not proof the file still matches. `path` is relative and normalised.
 */
export interface CommentFileRangeSubject {
  fileId?: string;
  kind: "file_range";
  v: 1;
  projectId?: string;
  resourceId?: string;
  path: string;
  range: CommentFileRange;
  quote: string;
  revision?: string;
  contentHash?: string;
  before?: string;
  after?: string;
  headingPath?: string[];
  language?: string;
}

/** What a file-reader comment points at. */
export type CommentFileBlock =
  | "paragraph"
  | "heading"
  | "list"
  | "list_item"
  | "table"
  | "code"
  | "image"
  | "blockquote"
  | "html"
  | "rule"
  | "math"
  | "block"
  | "component"
  | "file";

/**
 * A comment placed in the file reader (crit's model): 1-based inclusive
 * source lines, the full source text of those lines when placed (`anchor`)
 * and, for a highlight, the selected words (`quote`). `path` is absolute.
 * It is the placement as captured; `CommentThread.file_anchor` is where the
 * comment is now.
 */
export interface CommentFileRevision {
  commit: string;
  branch?: string;
}

export interface CommentFileSubject {
  fileId?: string;
  kind: "file";
  v: 1;
  path: string;
  startLine: number;
  endLine: number;
  block: CommentFileBlock;
  anchor: string;
  contentHash?: string;
  quote?: string;
  projectId?: string;
  revision?: CommentFileRevision;
}

/**
 * Something that a plugin shows. Whose it is and which one it is are for that plugin to know; the title and the
 * link are kept as they were when the thread was opened, for whoever reads it.
 */
export interface CommentElementSubject {
  kind: "element";
  v: 1;
  /** The plugin's id. */
  owner: string;
  elementId: string;
  projectId: string;
  title: string;
  /** A Lens link to it. */
  link: string;
}

export type CommentSubject =
  | CommentTaskSubject
  | CommentDecisionSubject
  | CommentFileRangeSubject
  | CommentFileSubject
  | CommentElementSubject;

/** The key fields that select a subject's threads. */
export type CommentSubjectFilter =
  | { kind: "task"; taskId: string }
  | { kind: "decision"; decisionId: string }
  | { kind: "element"; owner: string; elementId: string; projectId: string }
  | { kind: "file_range"; projectId?: string; path: string; fileId?: string }
  /** `earlier`: comments on this file that stayed with a project it has left, to read only. */
  | { kind: "file"; path: string; earlier?: { fileId: string; projectId: string } };

/** The file a list was read for, as the store knew it then. */
export interface CommentFileSeen {
  path: string;
  /** The project the file is in now. */
  project_id: string | null;
  /** Null until somebody comments on the file. */
  file_id: string | null;
  /** The place behind links, handed back with a new discussion. */
  target?: string;
  /** How often Lens itself renamed a file away from or to this place. Handed back as it is. */
  renames?: number;
  /** Its comments stayed with the project it was in before. */
  earlier?: { file_id: string; project_id: string; project_name: string };
}

/** Where a `file` thread's comment is now. */
export interface CommentFileAnchor {
  start_line: number;
  end_line: number;
  /** `placed`: the anchor text is here; `edited`: a rewrite of it is; `drifted`: it is gone. */
  state: "placed" | "edited" | "drifted" | string;
  change_id: string | null;
  /** `FC-<n>`: the change that last edited or drifted it. */
  change_ref: string | null;
  updated_at: number;
}

/** One comment a file change moved, edited or drifted. */
export interface CommentFileMoved {
  thread_id: string;
  thread_ref: string;
  state: string;
  from_start: number;
  from_end: number;
  to_start: number;
  to_end: number;
}

/** One observed change of a commented file: when, and a short diff. */
export interface CommentFileChange {
  id: string;
  /** `FC-<n>`. */
  ref: string;
  path: string;
  /** The file's modification time when known, else when Lens noticed. */
  changed_at: number;
  recorded_at: number;
  /** Only when actually known. */
  author: string | null;
  added: number;
  removed: number;
  diff: string;
  truncated: boolean;
  moved: CommentFileMoved[];
}

export interface CommentFileObserveResult {
  path: string;
  tracked: boolean;
  exists: boolean;
  changed: boolean;
  project_id: string | null;
  change: CommentFileChange | null;
}

export interface CommentFileChangesListResult {
  path: string;
  changes: CommentFileChange[];
  before: number | null;
}

export type CommentFileOwnerEndpoint = {
  provider_id: string;
  gateway_url: string;
  agent_id: string;
  node: string | null;
};

export interface CommentFileOwner {
  kind: "agent" | "human";
  id: string;
  label: string;
  recipient?: CommentRecipientIdentity | null;
  direct?: CommentFileOwnerEndpoint | null;
}

export interface CommentFileLastWriter {
  session_id: string;
  agent_id: string | null;
  agent_name: string | null;
  project_id: string | null;
}

export interface CommentFileOwnerResult {
  path: string;
  storage_kind: "record";
  owner: CommentFileOwner | null;
  source: "record" | "page_author" | "mockup_owner" | "none";
  project_id: string | null;
  explicitly_cleared?: boolean;
  last_writer?: CommentFileLastWriter | null;
}

export interface CommentFileUnsentItem {
  thread: CommentThread;
  entry: CommentEntry;
}

export interface CommentFileUnsentListResult {
  path: string;
  items: CommentFileUnsentItem[];
}

/** An opaque project runtime-link identity; stored verbatim, never resolved. */
export interface CommentRecipientIdentity {
  project_id: string;
  kind: string;
  source: string;
  target_id: string;
}

export interface CommentThreadRecipient {
  id: string;
  thread_id: string;
  recipient: CommentRecipientIdentity;
  added_at: number;
  /** Tombstone: removed recipients keep history and gain no new comments. */
  removed_at: number | null;
}

/** Evidence-backed delivery states. */
export type CommentReceiptState = "not_sent" | "accepted_by_bus" | "delivered" | "failed" | "unknown";

export interface CommentReceipt {
  id: string;
  entry_recipient_id: string;
  state: CommentReceiptState;
  provider_id: string | null;
  message_id: string | null;
  detail: string;
  recorded_at: number;
}

/** A mention in comment metadata revision 1. The label is display-only, never identity. */
export interface CommentMention {
  recipient: CommentRecipientIdentity;
  label: string;
}

/**
 * Closed, versioned comment metadata (revision 1), immutable with its comment. At most
 * 32 mentions; legacy comments read as `{ v: 1, mentions: [] }`.
 */
export interface CommentMetadata {
  v: 1;
  mentions: CommentMention[];
}

/**
 * Authorship provenance. `local_reply_door` is a reply accepted for a valid
 * local reply capability from a same-user peer under this data home; its
 * author is the capability's captured recipient. It is not broker-authenticated
 * proof of authorship.
 */
export type CommentEntrySource = "local_user" | "relay" | "local_reply_door" | "local_script";

/** `thread`: a thread recipient; `mention`: named by that comment only. */
export type CommentSnapshotOrigin = "thread" | "mention";

/** A recipient frozen into one comment's delivery snapshot. */
export interface CommentEntryRecipient {
  id: string;
  /** Schema revision 2; rows admitted before revision 2 read as `thread`. */
  origin?: CommentSnapshotOrigin;
  /** Set for `origin: "thread"`, null for a mention. */
  thread_recipient_id: string | null;
  /** The mention's 1-based position in the comment's metadata. */
  mention_ordinal?: number | null;
  /** The project runtime link a mention matched at admission (membership only). */
  link_id?: string | null;
  /** Frozen display label; null on rows admitted before revision 2. */
  label?: string | null;
  recipient: CommentRecipientIdentity;
  agent_id: string | null;
  session_id: string | null;
  admitted_at: number;
  delivery: CommentReceipt | null;
}

export interface CommentAuthor {
  type: "user" | "agent";
  id: string;
  label: string;
}

export type CommentKind = "note" | "ask" | "reply" | "system";
/** Kinds accepted by the user-facing append verb. */
export type CommentLocalKind = "note" | "ask" | "system";

/** Only the attachment service knows the current upload state. */
export type CommentAttachment = {
  attachment_id: string;
  name: string;
  type: string;
  size: number;
};

/** Append-only: body and authorship never change. */
export interface CommentEntry {
  attachments?: CommentAttachment[];
  id: string;
  /** Stable entry address in the shared store. Legacy entries have no address. */
  address?: string;
  ref: string;
  thread_id: string;
  number: number;
  kind: CommentKind;
  author: CommentAuthor;
  /** Authorship provenance (see `CommentEntrySource`). */
  source: CommentEntrySource;
  relay: { provider_id: string; message_id: string } | null;
  body: string;
  created_at: number;
  /** Immutable metadata revision 1; schema revision 2 always sends it. */
  metadata?: CommentMetadata;
  /** For a `local_reply_door` reply: the comment it answers. */
  reply_to_entry_id?: string | null;
  /** For a `local_reply_door` reply: the capability it consumed. */
  reply_capability_id?: string | null;
  /** The frozen delivery snapshot; empty until the comment is admitted. */
  recipients: CommentEntryRecipient[];
}

export interface CommentThread {
  id: string;
  ref: string;
  subject_kind: string;
  subject_key: string;
  subject: CommentSubject | Record<string, unknown>;
  /** `T-<n>` for task subjects, `D-<n>` for decision subjects. */
  subject_ref: string | null;
  /** Derived from the subject at creation; never changes. */
  project_id: string | null;
  title: string | null;
  state: "open" | "closed";
  created_at: number;
  closed_at: number | null;
  /** Why its ticket or decision closed it ("ticket done"); absent when open or closed by hand. */
  closed_reason?: string | null;
  entry_count: number;
  /** `file` subjects: where the comment is now. */
  file_anchor?: CommentFileAnchor | null;
}

export interface CommentThreadPage {
  /** Project surface preview pages omit full entries and delivery metadata. */
  latest?: CommentEntryPreview | null;
  is_project_page?: boolean;
  thread: CommentThread;
  entries: CommentEntry[];
  entries_before: number | null;
  recipients?: CommentThreadRecipient[] | null;
  repliers?: CommentReplier[] | null;
}

export interface CommentThreadsListResult {
  threads: CommentThreadPage[];
  threads_before: number | null;
  last_sent: CommentLastSent | null;
  /** Listed by a ticket or decision that is done, dropped, decided or withdrawn: why no discussion may start. */
  subject_closed?: string | null;
  /** For a file, from a store that names files by ID. */
  file?: CommentFileSeen;
}

export type CommentEntryPreview = Pick<CommentEntry,
  "id" | "address" | "created_at" | "kind" | "author" | "source" | "relay" | "reply_to_entry_id" | "reply_capability_id"
> & { preview: string };

export interface CommentTaskSummariesResult {
  summaries: { task_id: string; count: number; latest: CommentEntryPreview | null }[];
}

/** One decision with at least one comment thread (`comments.decision_summaries`). */
export interface CommentDecisionSummary {
  decision_id: string;
  /** The decision's `D-<n>` and question; null once the decision is gone. */
  ref?: string | null;
  title?: string | null;
  /** Every comment on every thread of the decision. */
  count: number;
  /** How many of its threads are open. */
  open_threads: number;
  /** The latest entry's thread state, else open when any thread is. */
  state: "open" | "closed";
  only_thread: { id: string; created_at: number } | null;
  latest: CommentEntryPreview | null;
}

export interface CommentDecisionSummariesResult {
  summaries: CommentDecisionSummary[];
  /** By project only: more discussed decisions than this read returns. */
  has_more?: boolean;
}

export interface CommentEntriesListResult {
  thread_id: string;
  entries: CommentEntry[];
  before: number | null;
}

/** Who replied on a thread: a suggestion source only (no identity binding). */
export interface CommentReplier {
  source: "relay" | "local_reply_door" | "local_script" | string;
  author_id: string;
  author_label: string;
  last_reply_at: number;
}

export interface CommentRecipientsListResult {
  thread_id: string;
  recipients: CommentThreadRecipient[];
  /** Newest reply first. */
  repliers: CommentReplier[];
}

/** The agent of the newest accepted comment send (any thread): a suggestion only. */
export interface CommentLastSent {
  recipient: CommentRecipientIdentity;
  label: string;
  sent_at: number;
}

export interface CommentAppendInput {
  requestId?: string;
  attachments?: CommentAttachment[];
  /** Omit to append at the top level of the discussion. */
  parent_address?: string;
  kind: CommentLocalKind;
  body: string;
  author?: { id: string; label: string };
  /** Mentions are allowed on `note` and `ask` only, naming the thread's project. */
  metadata?: CommentMetadata;
  /** Who gets it. Kept in the very write that saves the comment, so that it is sent whatever happens next. */
  deliver?: CommentSendInput;
}

/** Payload of the `comment_threads_changed` change event. */
export interface CommentThreadsChangedPayload {
  threadId: string | null;
  subjectKind: string;
  subjectKey: string;
  change:
    | "opened"
    | "appended"
    | "closed"
    | "reopened"
    | "recipient_added"
    | "recipient_removed"
    | "addressed"
    | "receipt"
    | "reply"
    | "subject_deleted"
    /** A ticket or decision entered or left done (threadId null): whether a discussion may start changed. */
    | "subject_state"
    /** A commented file changed on disk: its comments were relocated (threadId null). */
    | "file_changed";
  entryId?: string;
  recipientId?: string;
  threadCount?: number;
}


/** Deleting a track never deletes tasks; `cleared_task_count` became track-less. */
export interface ActionTrackDeleteResult {
  id: string;
  project_id: string;
  cleared_task_count: number;
}

export interface SaveSessionResult {
  session_id: string;
  meta: SessionMeta;
}

// The first desktop reads can queue behind Python startup. Preserve the
// ordinary deadline once each inventory has answered at least once.
let sessionsLoaded = false;
let projectsLoaded = false;

export async function listSessions(
  options: { fallback?: boolean } = {},
): Promise<SessionListResult> {
  const result = await invokeBackendWithDevFallback<SessionListResult>({
    command: "sessions.list_sessions",
    timeoutMs: sessionsLoaded || hasMobileBridge() ? 3000 : 10000,
    label: "list_sessions",
    fallback: options.fallback === false
      ? undefined
      : () => devJsonFallback<SessionListResult>("/__lens/sessions"),
    fallbackPolicy: "onlyWithoutBackend",
  });
  sessionsLoaded = true;
  return result;
}

export async function getSessionDetails(
  session_id?: string | null,
): Promise<SessionDetailsResult> {
  return invokeBackend<SessionDetailsResult>("sessions.get_session_details", {
    session_id: session_id ?? null,
  });
}

export async function saveSession(
  title?: string,
  session_id?: string | null,
): Promise<SaveSessionResult> {
  return invokeBackend<SaveSessionResult>("sessions.save_session", {
    title: title ?? null,
    session_id: session_id ?? null,
  });
}

export async function loadSession(
  session_id: string,
  navigation_epoch?: number,
  navigation_client_id?: string,
): Promise<InitResult> {
  return invokeBackend<InitResult>("sessions.load_session", {
    session_id,
    navigation_epoch: navigation_epoch ?? null,
    navigation_client_id: navigation_client_id ?? null,
  });
}

export async function clearCurrentSession(
  navigation_epoch?: number,
  navigation_client_id?: string,
): Promise<InitResult> {
  return invokeBackend<InitResult>("sessions.clear_current_session", {
    navigation_epoch: navigation_epoch ?? null,
    navigation_client_id: navigation_client_id ?? null,
  });
}

export async function newSession(
  provider: string,
  scaffolds: string[] = [],
  navigation_epoch?: number,
  navigation_client_id?: string,
  project_id?: string | null,
  profile_id?: string | null,
  bindAsCurrent: boolean = true,
): Promise<InitResult> {
  return invokeBackend<InitResult>("sessions.new_session", {
    provider,
    scaffolds,
    navigation_epoch: navigation_epoch ?? null,
    navigation_client_id: navigation_client_id ?? null,
    project_id: project_id ?? null,
    profile_id: profile_id ?? null,
    bind_as_current: bindAsCurrent,
  });
}

export async function reserveBranchSession(options: {
  branch_session_id: string;
  parent_session_id?: string | null;
  title?: string | null;
  provider?: string | null;
  scaffolds?: string[];
  branch_kind?: "worker" | "auxiliary" | string | null;
  auxiliary_kind?: "overseer" | string | null;
  target_branch_id?: string | null;
  fork_ref?: Record<string, unknown> | null;
}): Promise<SessionMeta> {
  return invokeBackend<SessionMeta>("sessions.reserve_branch_session", {
    branch_session_id: options.branch_session_id,
    parent_session_id: options.parent_session_id ?? null,
    title: options.title ?? null,
    provider: options.provider ?? null,
    scaffolds: options.scaffolds ?? [],
    branch_kind: options.branch_kind ?? null,
    auxiliary_kind: options.auxiliary_kind ?? null,
    target_branch_id: options.target_branch_id ?? null,
    fork_ref: options.fork_ref ?? null,
  });
}

export async function renameSession(session_id: string, title: string): Promise<SessionMeta> {
  return invokeBackend<SessionMeta>("sessions.rename_session", { session_id, title });
}

export async function generateSessionTitle(session_id: string): Promise<SessionMeta> {
  return invokeBackend<SessionMeta>("sessions.generate_session_title", { session_id });
}

export async function archiveSession(
  session_id: string,
  archived = true,
): Promise<SessionMeta> {
  return invokeBackend<SessionMeta>("sessions.archive_session", { session_id, archived });
}

export async function listProjects(): Promise<ProjectListResult> {
  const result = await invokeBackendWithDevFallback<ProjectListResult>({
    command: "projects.list_projects",
    // Phone bootstrap reads have their own bounded reconnect and RPC deadlines.
    timeoutMs: hasMobileBridge() ? undefined : projectsLoaded ? 3000 : 10000,
    label: "projects.list_projects",
    fallback: () => devJsonFallback<ProjectListResult>("/__lens/projects"),
    fallbackPolicy: "onlyWithoutBackend",
  });
  projectsLoaded = true;
  return result;
}

export interface ProjectSetupSuggestions {
  harnesses: string[];
  folders: string[];
}

export async function discoverProjectSetup(): Promise<ProjectSetupSuggestions> {
  if (hasMobileBridge()) throw new Error("Project suggestions are available on desktop.");
  return invokeBackend<ProjectSetupSuggestions>("projects.discover_project_setup", {});
}

export async function createProject(name: string, options?: {
  purpose?: string; color?: string; icon?: string; cover?: string;
}): Promise<ProjectMeta> {
  return invokeBackend<ProjectMeta>("projects.create_project", { ...options, name });
}

export async function getProject(project_id: string): Promise<ProjectDetail> {
  return invokeBackend<ProjectDetail>("projects.get_project", { project_id });
}

export async function listProjectDocs(
  project_id: string,
  kind: string,
): Promise<ProjectDocsListResult> {
  return invokeBackend<ProjectDocsListResult>("projects.project_docs_list", {
    project_id,
    kind,
  });
}

export async function readProjectDoc(
  project_id: string,
  kind: string,
  slug: string,
): Promise<ProjectDoc> {
  return invokeBackend<ProjectDoc>("projects.project_doc_read", {
    project_id,
    kind,
    slug,
  });
}

/**
 * Saves a project document. With `expected_sha256` (the `sha256` the editor
 * read), the save is refused with a ProjectPageRefusedError (`page_changed`,
 * carrying `currentSha256`, or `page_missing`) when the file changed since.
 */
export async function writeProjectDoc(
  project_id: string,
  kind: string,
  slug: string,
  content: string,
  options: {
    author?: string | null;
    session_id?: string | null;
    profile_id?: string | null;
    create_only?: boolean;
    expected_sha256?: string | null;
  } = {},
): Promise<ProjectDoc> {
  return withProjectPageRefusals(() =>
    invokeBackend<ProjectDoc>("projects.project_doc_write", {
      project_id,
      kind,
      slug,
      content,
      author: options.author ?? null,
      session_id: options.session_id ?? null,
      profile_id: options.profile_id ?? null,
      ...(options.create_only ? { create_only: true } : {}),
      expected_sha256: options.expected_sha256 ?? null,
    }),
  );
}

export async function renameProjectDoc(
  project_id: string,
  kind: string,
  slug: string,
  new_slug: string,
  options: {
    new_title?: string | null;
    author?: string | null;
    expected_sha256?: string | null;
  } = {},
): Promise<ProjectDoc> {
  return withProjectPageRefusals(() =>
    invokeBackend<ProjectDoc>("projects.project_doc_rename", {
      project_id,
      kind,
      slug,
      new_slug,
      new_title: options.new_title ?? null,
      author: options.author ?? null,
      expected_sha256: options.expected_sha256 ?? null,
    }),
  );
}

export async function promoteProjectDoc(
  project_id: string,
  slug: string,
  target_kind = "reports",
): Promise<ProjectDoc> {
  return invokeBackend<ProjectDoc>("projects.project_doc_promote", {
    project_id,
    slug,
    target_kind,
  });
}

export async function indexProjectDocs(project_id: string): Promise<ProjectDocIndexResult> {
  return invokeBackend<ProjectDocIndexResult>("projects.project_doc_index", { project_id });
}

export async function readProjectDashboardLayout(
  project_id: string,
): Promise<ProjectDashboardLayoutResult> {
  return invokeBackend<ProjectDashboardLayoutResult>(
    "projects.project_dashboard_layout_read",
    { project_id },
  );
}

export async function writeProjectDashboardLayout(
  project_id: string,
  content: Record<string, unknown>,
): Promise<ProjectDashboardLayoutResult> {
  return invokeBackend<ProjectDashboardLayoutResult>(
    "projects.project_dashboard_layout_write",
    { project_id, content },
  );
}

export interface ProjectWorkspaceResult {
  project_id: string;
  path: string;
}

export async function openProjectWorkspaceFolder(
  project_id: string,
): Promise<ProjectWorkspaceResult> {
  return invokeBackend<ProjectWorkspaceResult>("projects.open_project_workspace", {
    project_id,
  });
}

/** a project's own mock-ups folder (`<project home>/mockups`). Read-only; creates nothing. */
export interface ProjectMockupsPathResult {
  project_id: string;
  path: string;
  exists: boolean;
}

export async function readProjectMockupsPath(
  project_id: string,
): Promise<ProjectMockupsPathResult> {
  return invokeBackend<ProjectMockupsPathResult>("projects.project_mockups_path", {
    project_id,
  });
}

export async function projectGitChanges(input: {
  project_id?: string | null;
  resource_id?: string | null;
  repo_path: string;
  file_path?: string | null;
  session_id?: string | null;
}): Promise<ProjectGitChangesResult> {
  return invokeBackend<ProjectGitChangesResult>("projects.project_git_changes", {
    project_id: input.project_id ?? null,
    resource_id: input.resource_id ?? null,
    repo_path: input.repo_path,
    file_path: input.file_path ?? null,
    session_id: input.session_id ?? null,
  });
}

export async function projectStatusDigest(
  project_id: string,
): Promise<ProjectStatusDigestResult> {
  return invokeBackend<ProjectStatusDigestResult>("projects.project_status_digest", {
    project_id,
  });
}

export async function ensureProjectConciergeSession(
  project_id: string,
): Promise<SessionMeta> {
  return invokeBackend<SessionMeta>("projects.ensure_project_concierge_session", {
    project_id,
  });
}

export async function getProjectPlanComments(
  project_id: string,
  kind: string,
  slug: string,
): Promise<ProjectPlanCommentsResult> {
  return invokeBackend<ProjectPlanCommentsResult>("projects.plan_comments_get", {
    project_id,
    kind,
    slug,
  });
}

export async function addProjectPlanComment(
  project_id: string,
  kind: string,
  slug: string,
  input: {
    quote?: string;
    quote_offset?: number | null;
    anchor?: string;
    body: string;
    author?: ProjectPlanCommentAuthor;
    round?: number | null;
    session_id?: string | null;
  },
): Promise<ProjectPlanCommentsResult> {
  return invokeBackend<ProjectPlanCommentsResult>("projects.plan_comments_add", {
    project_id,
    kind,
    slug,
    quote: input.quote ?? "",
    quote_offset: input.quote_offset ?? null,
    anchor: input.anchor ?? "",
    body: input.body,
    author: input.author ?? { type: "user", id: "user" },
    round: input.round ?? null,
    session_id: input.session_id ?? null,
  });
}

export async function replyProjectPlanComment(
  project_id: string,
  kind: string,
  slug: string,
  comment_id: string,
  input: {
    body: string;
    author?: ProjectPlanCommentAuthor;
    round?: number | null;
    session_id?: string | null;
  },
): Promise<ProjectPlanCommentsResult> {
  return invokeBackend<ProjectPlanCommentsResult>("projects.plan_comments_reply", {
    project_id,
    kind,
    slug,
    comment_id,
    body: input.body,
    author: input.author ?? { type: "user", id: "user" },
    round: input.round ?? null,
    session_id: input.session_id ?? null,
  });
}

export async function resolveProjectPlanComment(
  project_id: string,
  kind: string,
  slug: string,
  comment_id: string,
  resolved = true,
  round?: number | null,
): Promise<ProjectPlanCommentsResult> {
  return invokeBackend<ProjectPlanCommentsResult>("projects.plan_comments_resolve", {
    project_id,
    kind,
    slug,
    comment_id,
    resolved,
    round: round ?? null,
  });
}

/** The phone's list leaves out the long parts (`lean`); `getActionItem` brings them for one ticket. */
export async function listActionItems(): Promise<ActionItemsListResult> {
  return invokeBackend<ActionItemsListResult>("board.items_list",
    { projection: "lens", ...(hasMobileBridge() ? { lean: true } : {}) });
}

/** Only the tickets a person owns, and only what one line of each shows. */
export async function listAssignedActionItems(): Promise<ActionItemsListResult> {
  return invokeBackend<ActionItemsListResult>("board.items_list", { projection: "lens", assigned: true });
}

/** One ticket as `listActionItems` would serve it, archived ones included. Accepts UUID or `T-<n>`. */
export async function getActionItem(idOrRef: string): Promise<PersistedActionItem> {
  const token = idOrRef.trim();
  if (/^T-[1-9]\d*$/i.test(token)) {
    return invokeBackend<PersistedActionItem>("board.item_get", { projection: "lens", ref: token.toUpperCase() });
  }
  return invokeBackend<PersistedActionItem>("board.item_get", { projection: "lens", id: token });
}

/** Hydrate a bounded batch of tickets by ID and/or `T-<n>` ref in one snapshot. */
export async function getActionItemsBatch(input: {
  ids?: readonly string[];
  refs?: readonly string[];
}): Promise<ActionItemsListResult> {
  return invokeBackend<ActionItemsListResult>("board.items_get", {
    projection: "lens",
    ids: input.ids ? [...input.ids] : [],
    refs: input.refs ? [...input.refs] : [],
  });
}

export interface ProjectItemLinksResult {
  projectId: string;
  linksByItemId: Record<string, BoardLink[]>;
  headSeq?: number;
}

/** Active `board_links` for one project, filtered to the link kinds a surface needs (e.g. mockups or worktrees). */
export async function listProjectItemLinks(
  projectId: string,
  kinds?: readonly string[],
): Promise<ProjectItemLinksResult> {
  return invokeBackend<ProjectItemLinksResult>("board.items_links", {
    projectId,
    ...(kinds ? { kinds: [...kinds] } : {}),
  });
}

export interface BoardSearchMatch {
  itemId: string;
  ref?: string | null;
  title?: string;
  status?: string;
  priority?: string;
  projectId?: string;
  score?: number;
  denseScore?: number;
  lexicalScore?: number;
  matchKind?: "exact_ref" | "hybrid" | "semantic" | "lexical";
  passage: string;
  highlight?: string;
}

export interface BoardSearchResult {
  matches: BoardSearchMatch[];
  mode?: "exact_ref" | "hybrid" | "lexical_fallback";
  modelId?: string;
  total?: number;
  elapsedMs?: number;
}

export async function searchBoardItems(args: {
  query: string;
  projectId?: string;
  limit: number;
}): Promise<BoardSearchResult> {
  return invokeBackend<BoardSearchResult>("projects.action_items_search", {
    query: args.query,
    ...(args.projectId !== undefined ? { project_id: args.projectId } : {}),
    include_closed: true,
    include_ideas: true,
    include_archived: false,
    limit: args.limit,
  });
}

export async function actionBoardChangesSince(afterSeq: number): Promise<ActionBoardChangesSinceResult> {
  return invokeBackend<ActionBoardChangesSinceResult>("projects.action_board_changes_since", {
    after_seq: afterSeq,
  });
}

export async function createActionItem(
  item: PersistedActionItem,
): Promise<PersistedActionItem> {
  return createBoardItemWithLinks(item, []);
}

export function createBoardItemWithLinks(
  item: PersistedActionItem,
  links: readonly ManualBoardLink[],
  dedupeResolution?: ActionItemDedupeResolution | null,
) {
  const parents = links.filter(link => link.kind === "sub_task_of");
  if (parents.length > 1 || (parents.length && item.parent_id && parents[0].toRef !== item.parent_id))
    throw new Error("Choose one parent ticket.");
  const manual = links.filter(link => link.kind !== "sub_task_of").map(link => ({
    ...link, origin: "manual", metadata: { ...link.metadata, origin: "manual" },
  }));
  return invokeBackend<PersistedActionItem>("board.item_create", {
    projection: "lens",
    item: {
      ...item,
      ...(parents.length ? { parent_id: parents[0].toRef } : {}),
    },
    ...(manual.length && { links: manual }),
    ...(dedupeResolution ? { dedupeResolution } : {}),
  });
}

export async function checkActionItemDuplicates(
  input: ActionItemCheckDuplicatesInput,
): Promise<ActionItemCheckDuplicatesResult> {
  return invokeBackend<ActionItemCheckDuplicatesResult>("projects.action_item_check_duplicates", { ...input });
}

export async function archiveActionItem(
  input: ActionItemArchiveInput,
): Promise<PersistedActionItem> {
  return invokeBackend<PersistedActionItem>("projects.action_item_archive", { ...input });
}

export async function restoreActionItem(
  input: ActionItemRestoreInput,
): Promise<PersistedActionItem> {
  return invokeBackend<PersistedActionItem>("projects.action_item_restore", { ...input });
}

export async function listArchivedActionItems(
  input: { project_id?: string | null; query?: string } = {},
): Promise<ActionItemsListResult> {
  return invokeBackend<ActionItemsListResult>("projects.action_items_archived_list", {
    project_id: input.project_id ?? null,
    query: input.query ?? "",
  });
}

export async function runActionDedupeSweep(
  input: ActionDedupeSweepInput = {},
): Promise<ActionDedupeSweepResult> {
  return invokeBackend<ActionDedupeSweepResult>("projects.action_dedupe_sweep", { ...input });
}

export async function getActionDedupeSweepSchedule(): Promise<ActionDedupeSweepSchedule> {
  return invokeBackend<ActionDedupeSweepSchedule>("projects.action_dedupe_sweep_schedule_get", {});
}

export async function setActionDedupeSweepSchedule(
  input: ActionDedupeSweepScheduleSetInput,
): Promise<ActionDedupeSweepSchedule> {
  return invokeBackend<ActionDedupeSweepSchedule>("projects.action_dedupe_sweep_schedule_set", { ...input });
}

export async function moveBoardPlanning(itemId: string, targetStatus: "backlog" | "todo",
  fence: { expectedUpdatedAt: number; expectedProjectId: string }) {
  const response = await invokeBackend<BoardResult<{item: PersistedActionItem}>>(
    "board.item_move_planning", { projection: "lens", itemId, targetStatus, ...fence });
  if (!response.ok) throw new Error(response.message);
  if (response.item.id !== itemId || response.item.status !== targetStatus)
    throw new Error("The ticket changed. Refresh the Board.");
  return response.item;
}

export function reorderBoardTodo(input: { orderedItemIds: string[]; projectId: string }) {
  return invokeBackend<BoardResult<{ orderedItemIds: string[] }>>("board.todo_reorder", input);
}

/**
 * `expectedProjectId` (optional, for project-scoped automations): the store
 * refuses the update, with `action_item_project_mismatch`, unless the item is
 * in exactly that project ("" for none), checked inside its write
 * transaction. Omitted, the door is unchanged (the board's own two-argument
 * writes).
 */
export async function updateActionItem(
  id: string,
  patch: Partial<PersistedActionItem>,
  options: {
    expectedProjectId?: string;
    expectedUpdatedAt?: number;
    updateNote?: string;
    deferDiscussionCloseMs?: number;
    requirePendingDiscussionClose?: boolean;
  } = {},
): Promise<PersistedActionItem> {
  if (patch.status === "done") throw new Error("Use Close on a Ready ticket.");
  const fields = { ...patch };
  delete fields.boardLinks;
  delete fields.sortOrder;
  delete fields.currentStep;
  return invokeBackend<PersistedActionItem>("board.item_update", { projection: "lens", id, patch: fields, ...options });
}

/**
 * Deleting an item that is the subject of comment threads is refused unless
 * `delete_threads` is true; then those threads go with it.
 */
export async function deleteActionItem(
  id: string,
  options: { delete_threads?: boolean } = {},
): Promise<boolean> {
  const result = await invokeBackend<BoardResult<{id:string; deleted:boolean}>>("board.item_delete", {
    id,
    ...(options.delete_threads !== undefined ? { deleteThreads: options.delete_threads } : {}),
  });
  if (!result.ok) throw new Error(result.message);
  return result.id === id && result.deleted;
}

export async function sharedDiscussionsEnabled(): Promise<boolean> {
  const enabled = await invokeBackend<unknown>("board.shared_discussions_enabled", {});
  if (typeof enabled !== "boolean") throw new Error("Invalid Board discussion mode");
  return enabled;
}

/** Shared Board deletion requires the host to retain an undo record. */
export async function deleteActionItemWithUndo(id: string, options: { delete_threads?: boolean } = {}) {
  const result = await invokeBackend<BoardResult<{ id: string; deleted: boolean; deletion: string }>>("board.item_delete", {
    id, requireUndo: true, ...(options.delete_threads !== undefined ? { deleteThreads: options.delete_threads } : {}),
  });
  if (!result.ok) throw Object.assign(new Error(result.message), { code: result.code });
  if (result.id !== id || result.deleted !== true || typeof result.deletion !== "string" || !result.deletion) {
    throw new Error("Missing ticket deletion receipt");
  }
  return { id, deletion: result.deletion };
}

export async function undoActionItemDelete({ id, deletion }: { id: string; deletion: string }) {
  const result = await invokeBackend<BoardResult<{ id: string; deletion: string; restored: boolean; skippedLinks: string[] }>>(
    "board.item_undo_delete", { id, deletion });
  if (!result.ok) {
    const parentRef = "parentRef" in result && typeof result.parentRef === "string" ? result.parentRef : undefined;
    throw Object.assign(new Error(result.message), { code: result.code, parentRef });
  }
  if (result.id !== id || result.deletion !== deletion || result.restored !== true
      || !Array.isArray(result.skippedLinks) || !result.skippedLinks.every(ref => typeof ref === "string" && ref.length > 0)) {
    throw new Error("Unexpected ticket restore receipt");
  }
  return { restored: true as const, skippedLinks: result.skippedLinks };
}

export async function listActionItemAssociations(
  item_id: string,
): Promise<ActionItemAssociationsResult> {
  return invokeBackend<ActionItemAssociationsResult>("projects.action_item_associations_list", {
    item_id,
  });
}

/** Board revision 2 links, review rounds and event facts. Its timestamps are epoch
 * seconds, unlike the legacy projects.action_item_updates_list projection. */
export interface BoardLink {
  id: string;
  origin?: "auto" | "manual";
  rule?: string;
  docState?: "draft" | "complete";
  removable?: boolean;
  fromId: string;
  kind: string;
  toType: string;
  toRef: string;
  toVersion: string | null;
  state: string;
  metadata: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

export type ManualBoardLink = Pick<BoardLink, "kind" | "toType" | "toRef"> & {
  toVersion?: string;
  metadata?: Record<string, string>;
};

export async function addBoardLink(input: Omit<ManualBoardLink, "metadata"> & {
  fromId: string; metadata?: Record<string, string | boolean>;
  expectedProjectId?: string; expectedUpdatedAt?: number;
}) {
  const result = await invokeBackend<BoardLink | { ok: false; message: string }>(
    "board.link_add", { ...input, origin: "manual" });
  if ("ok" in result) throw new Error(result.message);
  return result;
}

export interface BoardReviewRound {
  linkId: string;
  roundRef: string;
  round: number;
  reviewerId: string | null;
  verdict: string | null;
  pin: string | null;
  receipt: string | null;
  repro: string | null;
  state: string;
  body: string;
  createdAt: number;
  updatedAt: number;
}

export interface BoardEvent {
  id: string;
  type: string;
  key: string;
  payload: Record<string, unknown>;
  createdAt: number;
}

export interface ProjectSyncConfig {
  pluginId: string;
  mode: "local_only" | "egregore_sync" | "self_hosted";
  conflictsCount: number;
  lastSyncMs: number | null;
  replicaStatus: string | null;
}
export interface ProjectClosePolicy {
  oversightOnlyKinds: string[];
  pmAllowedKinds: string[];
  operatorCanCloseAnything: boolean;
}

export function getSyncConfig(pluginId: string) {
  return invokeBackend<BoardResult<ProjectSyncConfig>>("board.sync_config_get", { pluginId });
}
export function setSyncConfig(pluginId: string, mode: ProjectSyncConfig["mode"]) {
  return invokeBackend<BoardResult<ProjectSyncConfig>>("board.sync_config_set", { pluginId, mode });
}
async function closePolicyRequest(projectId: string, policy?: ProjectClosePolicy) {
  return invokeBackend<BoardResult<{ projectId: string; policy: ProjectClosePolicy }>>(
    policy ? "board.close_policy_set" : "board.close_policy_get",
    policy ? { projectId, policy } : { projectId },
  );
}

export function getClosePolicy(projectId: string) {
  return closePolicyRequest(projectId);
}
export function setClosePolicy(projectId: string, policy: ProjectClosePolicy) {
  return closePolicyRequest(projectId, policy);
}

/**
 * Action Board <-> Jira, one connection per Lens project
 * (`projectId` = egregoreProjectId; "" = the default board). Times are epoch
 * ms. The status read NEVER carries the API token; only `jira_connect` sends
 * one, and nothing here logs or keeps it.
 */
export type JiraAuthState = "ok" | "token_rejected";
export interface JiraWorkflowStatus {
  id: string;
  name: string;
  category: "new" | "indeterminate" | "done" | string;
}
export interface JiraStatusMappingError {
  lensStatus: string;
  jiraStatusId: string;
}
export interface JiraStatus {
  ok: boolean;
  connected: boolean;
  connectionId?: string;
  label?: string;
  tokenSet: boolean;
  siteUrl?: string;
  email?: string;
  accountName?: string;
  projectKey?: string;
  projectName?: string;
  lastSyncAt?: number;
  lastError?: string;
  polling: boolean;
  authState?: JiraAuthState;
  tokenRejected?: boolean;
  authError?: string;
  statusMapping?: Record<string, string>;
  statusMappingErrors?: JiraStatusMappingError[];
  pushedCount?: number;
  pulledCount?: number;
  lastPushedCount?: number;
  lastPulledCount?: number;
  linkedCount?: number;
  inboundEnabled?: boolean;
  inboundSinceAt?: number | null;
  inboundReceiver?: boolean;
  error?: string;
}
export interface JiraConnectionSummary {
  connectionId: string;
  label: string;
  siteUrl: string;
  email: string;
  accountName?: string;
  tokenSet: boolean;
  authState: JiraAuthState;
  tokenRejected: boolean;
  authError?: string;
  polling: boolean;
  lastSyncAt?: number;
  lastCheckAt?: number;
  lastSuccessfulCheckAt?: number;
  lastError?: string;
  linkedProjectsCount: number;
  pushedCount: number;
  pulledCount: number;
  linkedCount: number;
}
export interface JiraConnectionsResult {
  ok: boolean;
  connections: JiraConnectionSummary[];
  error?: string;
}
export interface JiraConnectInput {
  projectId?: string;
  connectionId?: string;
  label?: string;
  siteUrl?: string;
  email?: string;
  token?: string;
}
export interface JiraConnectResult {
  ok: boolean;
  connectionId?: string;
  label?: string;
  accountName?: string;
  siteUrl?: string;
  email?: string;
  error?: string;
}
export interface JiraProjectSummary { key: string; name: string }
export interface JiraListProjectsInput { projectId?: string; connectionId?: string }
export interface JiraListProjectsResult { ok: boolean; projects: JiraProjectSummary[]; error?: string }
export interface JiraProjectLinkRow {
  projectId: string;
  projectName: string;
  connectionId: string | null;
  connectionLabel: string | null;
  siteUrl: string | null;
  email: string | null;
  accountName: string | null;
  authState: JiraAuthState | null;
  tokenRejected: boolean;
  jiraProjectKey: string | null;
  jiraProjectName: string | null;
  statusMapping: Record<string, string>;
  statusMappingErrors: JiraStatusMappingError[];
  lastSyncAt: number | null;
  lastError: string | null;
  pushedCount: number;
  pulledCount: number;
  linkedCount: number;
  sharedJiraProjectWarning: boolean;
  sharedWithProjectIds: string[];
  inboundEnabled?: boolean;
  inboundSinceAt?: number | null;
  inboundReceiver?: boolean;
  sharedInboundReceiverProjectId?: string | null;
  needsInboundReceiverChoice?: boolean;
}
export interface JiraProjectLinksResult {
  ok: boolean;
  links: JiraProjectLinkRow[];
  error?: string;
}
export interface JiraLinkProjectInput {
  projectId: string;
  connectionId: string | null;
  jiraProjectKey: string | null;
  jiraProjectName?: string;
  inboundEnabled?: boolean;
  inboundReceiver?: boolean;
}
export interface JiraLinkProjectResult {
  ok: boolean;
  projectId?: string;
  linked?: boolean;
  connectionId?: string;
  jiraProjectKey?: string;
  jiraProjectName?: string;
  sharedJiraProjectWarning?: boolean;
  sharedWithProjectIds?: string[];
  inboundEnabled?: boolean;
  inboundSinceAt?: number | null;
  inboundReceiver?: boolean;
  sharedInboundReceiverProjectId?: string | null;
  needsInboundReceiverChoice?: boolean;
  error?: string;
}
export interface JiraSetInboundInput {
  projectId: string;
  inboundEnabled?: boolean;
  inboundReceiver?: boolean;
}
export interface JiraExternalReporter {
  source: "jira";
  site: string;
  accountId: string;
  displayName: string;
  avatarUrl?: string;
}
export interface JiraExternalAssignee {
  source: "jira";
  accountId: string;
  displayName: string;
  avatarUrl?: string;
}
export interface JiraAssignableUser {
  accountId: string;
  displayName: string;
  avatarUrl?: string;
}
export interface JiraListUsersInput {
  projectId?: string;
  connectionId?: string;
  jiraProjectKey?: string;
  query?: string;
}
export interface JiraListUsersResult {
  ok: boolean;
  users: JiraAssignableUser[];
  projectKey?: string;
  tokenRejected?: boolean;
  error?: string;
}
export interface ProjectPersonEntry {
  personId: string;
  name: string;
  kind: "contact" | "member";
  jiraLinked: boolean;
  jiraAccountId: string;
  jiraDisplayName: string;
  jiraAvatarUrl: string;
  createdAt?: number;
  updatedAt?: number;
}
export interface JiraListPeopleResult {
  ok: boolean;
  projectId: string;
  jiraConnected: boolean;
  connectionId: string | null;
  you: ProjectPersonEntry;
  people: ProjectPersonEntry[];
  error?: string;
}
export interface JiraUpsertPersonInput {
  projectId: string;
  personId?: string;
  name: string;
  kind?: "contact" | "member";
}
export interface JiraUpsertPersonResult extends Partial<JiraListPeopleResult> {
  ok: boolean;
  personId?: string;
  error?: string;
}
export interface JiraLinkPersonInput {
  projectId: string;
  personId?: string;
  jiraAccountId?: string | null;
  jiraDisplayName?: string;
  jiraAvatarUrl?: string;
  personName?: string;
  personKind?: "contact" | "member";
}
export interface JiraLinkPersonResult extends Partial<JiraListPeopleResult> {
  ok: boolean;
  personId?: string;
  error?: string;
}
export interface JiraConflictField {
  local: string;
  remote: string;
  localOwnerId?: string;
  remoteOwnerId?: string;
  remoteAccountId?: string;
}
export interface JiraSyncConflict {
  detectedAt: number;
  issueKey: string;
  fields: Record<string, JiraConflictField>;
}
export interface JiraResolveConflictInput {
  itemId: string;
  choices: "local" | "remote" | Record<string, "local" | "remote">;
}
export interface JiraResolveConflictResult {
  ok: boolean;
  resolved?: boolean;
  pushed?: boolean;
  error?: string;
}
export type JiraListStatusesInput =
  | { projectId: string; connectionId?: undefined; jiraProjectKey?: undefined }
  | { connectionId: string; jiraProjectKey: string; projectId?: undefined };
export interface JiraListStatusesResult { ok: boolean; statuses: JiraWorkflowStatus[]; error?: string }
export interface JiraSetProjectInput { projectId: string; projectKey: string; projectName?: string }
export interface JiraSetProjectResult { ok: boolean; connectionId?: string; projectKey?: string; projectName?: string; error?: string }
export interface JiraSetStatusMappingInput { projectId: string; statusMapping: Record<string, string> }
export interface JiraSetStatusMappingResult {
  ok: boolean;
  statusMapping?: Record<string, string>;
  statusMappingErrors?: JiraStatusMappingError[];
  error?: string;
}
export interface JiraDisconnectImpactResult {
  ok: boolean;
  connectionId?: string;
  projectIds?: string[];
  linkedTicketCount?: number;
  error?: string;
}
export interface JiraDisconnectInput { projectId?: string; connectionId?: string }
export interface JiraDisconnectResult {
  ok: boolean;
  connectionId?: string;
  unlinkedProjectIds?: string[];
  removedIssueLinks?: number;
  error?: string;
}
export interface JiraSyncNowInput {
  connectionId?: string;
  projectId?: string;
  itemId?: string;
  includeDone?: boolean;
  pullOnly?: boolean;
}
export interface JiraSyncNowResult {
  ok: boolean;
  pushed: number;
  pulled: number;
  errors: number;
  errorCount?: number;
  lastSyncAt?: number;
  perProject?: Array<JiraSyncNowResult & { projectId: string }>;
  error?: string;
}
/** `item.metadata.jira`; absent when the ticket is not linked. */
export interface JiraIssueLink {
  issueKey: string;
  url: string;
  syncState: "synced" | "pending" | "error";
  lastSyncedAt?: number;
  error?: string;
  conflict?: JiraSyncConflict;
  externalReporter?: JiraExternalReporter;
  externalReporterLabel?: string;
  externalAssignee?: JiraExternalAssignee;
}

export function listJiraConnections() {
  return invokeBackend<JiraConnectionsResult>("board.jira_connections", {});
}
export function getJiraStatus(input: { projectId: string }) {
  return invokeBackend<JiraStatus>("board.jira_status", { projectId: input.projectId });
}
export function connectJira(input: JiraConnectInput) {
  const { projectId, connectionId, label, siteUrl, email, token } = input;
  return invokeBackend<JiraConnectResult>("board.jira_connect", {
    ...(projectId !== undefined ? { projectId } : {}),
    ...(connectionId !== undefined ? { connectionId } : {}),
    ...(label !== undefined ? { label } : {}),
    ...(siteUrl !== undefined ? { siteUrl } : {}),
    ...(email !== undefined ? { email } : {}),
    ...(token !== undefined ? { token } : {}),
  });
}
export function listJiraProjects(input: JiraListProjectsInput) {
  const { projectId, connectionId } = input;
  return invokeBackend<JiraListProjectsResult>("board.jira_list_projects", {
    ...(connectionId !== undefined ? { connectionId } : {}),
    ...(projectId !== undefined ? { projectId } : {}),
  });
}
export function listJiraProjectLinks(input: { includeDefault?: boolean } = {}) {
  return invokeBackend<JiraProjectLinksResult>("board.jira_project_links", {
    ...(input.includeDefault !== undefined ? { includeDefault: input.includeDefault } : {}),
  });
}
export function linkJiraProject(input: JiraLinkProjectInput) {
  const { projectId, connectionId, jiraProjectKey, jiraProjectName, inboundEnabled, inboundReceiver } = input;
  return invokeBackend<JiraLinkProjectResult>("board.jira_link_project", {
    projectId,
    connectionId,
    jiraProjectKey,
    ...(jiraProjectName !== undefined ? { jiraProjectName } : {}),
    ...(inboundEnabled !== undefined ? { inboundEnabled } : {}),
    ...(inboundReceiver !== undefined ? { inboundReceiver } : {}),
  });
}
export function setJiraInbound(input: JiraSetInboundInput) {
  const { projectId, inboundEnabled, inboundReceiver } = input;
  return invokeBackend<JiraLinkProjectResult>("board.jira_set_inbound", {
    projectId,
    ...(inboundEnabled !== undefined ? { inboundEnabled } : {}),
    ...(inboundReceiver !== undefined ? { inboundReceiver } : {}),
  });
}
export function resolveJiraConflict(input: JiraResolveConflictInput) {
  return invokeBackend<JiraResolveConflictResult>("board.jira_resolve_conflict", {
    itemId: input.itemId,
    choices: input.choices,
  });
}
export function listJiraStatuses(input: JiraListStatusesInput) {
  if ("connectionId" in input && input.connectionId !== undefined) {
    return invokeBackend<JiraListStatusesResult>("board.jira_list_statuses", {
      connectionId: input.connectionId,
      jiraProjectKey: input.jiraProjectKey,
    });
  }
  return invokeBackend<JiraListStatusesResult>("board.jira_list_statuses", { projectId: input.projectId });
}
export function setJiraProject(input: JiraSetProjectInput) {
  const { projectId, projectKey, projectName } = input;
  return invokeBackend<JiraSetProjectResult>("board.jira_set_project", {
    projectId, projectKey, ...(projectName !== undefined ? { projectName } : {}),
  });
}
export function setJiraStatusMapping(input: JiraSetStatusMappingInput) {
  const { projectId, statusMapping } = input;
  return invokeBackend<JiraSetStatusMappingResult>("board.jira_set_status_mapping", {
    projectId,
    statusMapping,
  });
}
export function listJiraUsers(input: JiraListUsersInput) {
  const { projectId, connectionId, jiraProjectKey, query } = input;
  return invokeBackend<JiraListUsersResult>("board.jira_list_users", {
    ...(projectId !== undefined ? { projectId } : {}),
    ...(connectionId !== undefined ? { connectionId } : {}),
    ...(jiraProjectKey !== undefined ? { jiraProjectKey } : {}),
    ...(query !== undefined ? { query } : {}),
  });
}
export function listJiraPeople(input: { projectId: string }) {
  return invokeBackend<JiraListPeopleResult>("board.jira_list_people", {
    projectId: input.projectId,
  });
}
export function upsertJiraPerson(input: JiraUpsertPersonInput) {
  const { projectId, personId, name, kind } = input;
  return invokeBackend<JiraUpsertPersonResult>("board.jira_upsert_person", {
    projectId,
    ...(personId !== undefined ? { personId } : {}),
    name,
    ...(kind !== undefined ? { kind } : {}),
  });
}
export function linkJiraPerson(input: JiraLinkPersonInput) {
  const { projectId, personId, jiraAccountId, jiraDisplayName, jiraAvatarUrl, personName, personKind } = input;
  return invokeBackend<JiraLinkPersonResult>("board.jira_link_person", {
    projectId,
    ...(personId !== undefined ? { personId } : {}),
    ...(jiraAccountId !== undefined ? { jiraAccountId } : {}),
    ...(jiraDisplayName !== undefined ? { jiraDisplayName } : {}),
    ...(jiraAvatarUrl !== undefined ? { jiraAvatarUrl } : {}),
    ...(personName !== undefined ? { personName } : {}),
    ...(personKind !== undefined ? { personKind } : {}),
  });
}
export function getJiraDisconnectImpact(input: { connectionId: string }) {
  return invokeBackend<JiraDisconnectImpactResult>("board.jira_disconnect_impact", {
    connectionId: input.connectionId,
  });
}
export function disconnectJira(input: JiraDisconnectInput) {
  const { projectId, connectionId } = input;
  return invokeBackend<JiraDisconnectResult>("board.jira_disconnect", {
    ...(connectionId !== undefined ? { connectionId } : {}),
    ...(projectId !== undefined ? { projectId } : {}),
  });
}
export function syncJiraNow(input: JiraSyncNowInput = {}) {
  const { connectionId, projectId, itemId, includeDone, pullOnly } = input;
  return invokeBackend<JiraSyncNowResult>("board.jira_sync_now", {
    ...(connectionId !== undefined ? { connectionId } : {}),
    ...(projectId !== undefined ? { projectId } : {}),
    ...(itemId !== undefined ? { itemId } : {}),
    ...(includeDone !== undefined ? { includeDone } : {}),
    ...(pullOnly !== undefined ? { pullOnly } : {}),
  });
}

export function listBoardLinks(itemId: string) {
  return invokeBackend<{ links: BoardLink[] }>("board.links_list", { itemId });
}

export function listReviewRounds(itemId: string) {
  return invokeBackend<{ rounds: BoardReviewRound[] }>("board.review_rounds_list", { itemId });
}

export function listBoardEvents(itemId: string) {
  return invokeBackend<{ events: BoardEvent[] }>("board.events_list", { itemId, limit: 500 });
}

/** Condensed, redacted producer output; never a raw hook envelope. */
export interface BoardActivityEvent {
  eventId: string;
  timestampMs: number;
  agentId: string;
  kind: string;
  summary: string;
  detailLines?: string[];
  exitCode?: number;
  durationMs?: number;
  testTotals?: { passed: number; failed: number };
}

export interface BoardUnattributedItem {
  id: string;
  kind: string;
  label: string;
  pathOrRef: string;
  agentId: string;
  seenAtMs: number;
  reason: string;
}

export interface BoardStartConflict {
  itemId: string;
  ref: string;
  title: string;
  agentId: string;
}

export function listBoardActivity(input: { itemId: string; cursor?: string; limit?: number; kinds?: string[] }) {
  return invokeBackend<{ events: BoardActivityEvent[]; nextCursor: string | null }>("board.activity_list", input);
}

export function removeBoardLink(input: { itemId: string; linkId: string; suppressAuto?: boolean }) {
  return invokeBackend<{ removed: boolean; tombstone?: unknown }>("board.link_remove", input);
}

export function reattributeBoardLink(input: {
  toItemRef: string;
  linkId?: string;
  commitSha?: string;
  toRef?: string;
  fromItemRef?: string;
}) {
  return invokeBackend<BoardResult<{
    moved: boolean;
    oldLinkId?: string;
    linkId: string;
    fromItemId: string;
    toItemId: string;
    toType: string;
    toRef: string;
  }>>("board.link_reattribute", input);
}

type BoardResult<T = unknown> = ({ ok: true } & T) |
  { ok: false; code: string; message: string; conflict?: BoardStartConflict | null };

export function startBoardItem(input: { itemId: string; agentId?: string; parkCurrentItemId?: string }) {
  return invokeBackend<BoardResult>("board.item_start", input);
}

export function pauseBoardItem(input: { itemId: string; reason?: string }) {
  return invokeBackend<BoardResult>("board.item_pause", input);
}

export function closeBoardItem(input: {
  itemId: string;
  reason?: string;
  expectedUpdatedAt: number;
  expectedProjectId: string;
  deferDiscussionCloseMs?: number;
}) {
  return invokeBackend<BoardResult<{canonicalItem: ActionItemsListResult["items"][number] | null}>>("board.item_close", input);
}

export function requestBoardSwitch(input: { fromItemId: string; toItemId: string; agentId: string; reason?: string }) {
  return invokeBackend<unknown>("board.switch_request", input);
}

type NudgePause = { agentId: string; paused: boolean; untilMs: number | null; updatedAt: number | null };

export function getNudgePause(agentId: string) {
  return invokeBackend<NudgePause>("board.nudge_pause_get", { agentId });
}

export function setNudgePause(input: { agentId: string; paused: boolean; untilMs?: number }) {
  return invokeBackend<BoardResult<NudgePause>>("board.nudge_pause_set", input);
}

export function listBoardUnattributed(input: { includeWithinGrace?: boolean; limit?: number } = {}) {
  return invokeBackend<{ items: BoardUnattributedItem[] }>("board.unattributed_list", input);
}

export function resolveBoardUnattributed(input: { id: string } & (
  | { action: "link"; itemId: string }
  | { action: "dismiss"; itemId?: never }
)) {
  return invokeBackend<BoardResult>("board.unattributed_resolve", input);
}

/** Which plugins the person switched off: their tools answer as if they were not there. */
export async function setPluginsOff(pluginIds: readonly string[]): Promise<void> {
  await invokeBackend("plugins.off_set", { pluginIds });
}

export async function listActionItemUpdates(
  item_id: string,
  /** Forms of notes (with * for any text) that something else on the page shows. */
  without: readonly string[] = [],
): Promise<ActionItemUpdatesListResult> {
  return invokeBackend<ActionItemUpdatesListResult>("projects.action_item_updates_list", {
    item_id,
    ...(without.length ? { without } : {}),
  });
}

export async function addActionItemDocument(input: {
  item_id: string;
  kind: ActionItemDocumentKind;
  target: string;
  label?: string;
  created_by?: string;
}): Promise<ActionItemDocument> {
  return invokeBackend<ActionItemDocument>("projects.action_item_document_add", {
    item_id: input.item_id,
    kind: input.kind,
    target: input.target,
    ...(input.label !== undefined ? { label: input.label } : {}),
    ...(input.created_by !== undefined ? { created_by: input.created_by } : {}),
  });
}

export async function removeActionItemDocument(id: string): Promise<boolean> {
  return invokeBackend<boolean>("projects.action_item_document_remove", { id });
}

export async function readActionItemDocumentImage(
  document_id: string,
): Promise<ActionItemDocumentImageResult> {
  return invokeBackend<ActionItemDocumentImageResult>(
    "projects.action_item_document_read_image",
    { document_id },
  );
}

export async function addActionItemLink(input: {
  source_item_id: string;
  target_item_id: string;
  kind: ActionItemLinkKind;
  created_by?: string;
}): Promise<ActionItemLink> {
  return invokeBackend<ActionItemLink>("projects.action_item_link_add", {
    source_item_id: input.source_item_id,
    target_item_id: input.target_item_id,
    kind: input.kind,
    ...(input.created_by !== undefined ? { created_by: input.created_by } : {}),
  });
}

export async function updateActionItemLink(input: {
  id: string;
  kind: ActionItemLinkKind;
  item_id?: string;
}): Promise<ActionItemLink> {
  return invokeBackend<ActionItemLink>("projects.action_item_link_update", {
    id: input.id,
    kind: input.kind,
    ...(input.item_id !== undefined ? { item_id: input.item_id } : {}),
  });
}

export async function removeActionItemLink(id: string): Promise<boolean> {
  return invokeBackend<boolean>("projects.action_item_link_remove", { id });
}

export async function addActionItemUpdate(
  input: ActionItemUpdateAddInput,
): Promise<ActionItemUpdate> {
  return invokeBackend<ActionItemUpdate>("projects.action_item_update_add", {
    item_id: input.item_id,
    body: input.body,
    ...(input.kind !== undefined ? { kind: input.kind } : {}),
    ...(input.findings !== undefined ? { findings: input.findings } : {}),
    ...(input.author !== undefined ? { author: input.author } : {}),
    ...(input.source !== undefined ? { source: input.source } : {}),
    ...(input.bus_message_id !== undefined ? { bus_message_id: input.bus_message_id } : {}),
  });
}

/**
 * Resolve an exact display alias (`T-<n>`, `TR-<n>`, `TH-<n>`, `TH-<n>#<m>`,
 * `D-<n>`); case-sensitive and not trimmed. Rejects with "reference not
 * found" or "invalid reference".
 */
export async function lookupRef(ref: string): Promise<RefLookupResult> {
  return invokeBackend<RefLookupResult>("projects.ref_lookup", { ref });
}

export interface ProjectActivityEntry {
  batch_id?: string | null;
  batch_size?: number | null;
  id: string;
  source_kind: string;
  kind: string;
  auto: boolean;
  actor: string;
  summary: string;
  created_at: number;
  target_kind: "ticket" | "decision" | "thread" | "batch";
  target_id: string;
  target_ref: string | null;
  ticket_id: string | null;
  ticket_ref: string | null;
}

export interface ProjectActivityListInput {
  overview?: "key" | "everything";
  batch_id?: string | null;
  project_id: string;
  limit?: number;
  before_cursor?: string | null;
  actor?: string | null;
  kind?: string | null;
  include_facets?: boolean;
}

export interface ProjectActivityListResult {
  items: ProjectActivityEntry[];
  has_more: boolean;
  next_cursor: string | null;
  actors: string[];
  kinds: string[];
}

export async function listProjectActivity(
  input: ProjectActivityListInput,
): Promise<ProjectActivityListResult> {
  return invokeBackend<ProjectActivityListResult>("projects.project_activity_list", {
    project_id: input.project_id,
    ...(input.limit !== undefined ? { limit: input.limit } : {}),
    ...(input.before_cursor ? { before_cursor: input.before_cursor } : {}),
    ...(input.actor ? { actor: input.actor } : {}),
    ...(input.kind ? { kind: input.kind } : {}),
    ...(input.overview ? { overview: input.overview } : {}),
    ...(input.batch_id ? { batch_id: input.batch_id } : {}),
    ...(input.include_facets === false ? { include_facets: false } : {}),
  });
}

function actionTracksResult(result: unknown): ActionTracksListResult {
  const tracks = (result as Partial<ActionTracksListResult> | null)?.tracks;
  return { tracks: Array.isArray(tracks) ? tracks : [] };
}

/** One project's tracks in order, or every track when `project_id` is omitted. */
export async function listActionTracks(project_id?: string): Promise<ActionTracksListResult> {
  return actionTracksResult(
    await invokeBackend<ActionTracksListResult>(
      "projects.action_tracks_list",
      project_id === undefined ? {} : { project_id },
    ),
  );
}

export async function createActionTrack(
  project_id: string,
  input: ActionTrackCreateInput,
): Promise<ActionTrack> {
  return invokeBackend<ActionTrack>("projects.action_track_create", {
    project_id,
    name: input.name,
    ...(input.summary !== undefined ? { summary: input.summary } : {}),
  });
}

export async function updateActionTrack(
  id: string,
  patch: ActionTrackUpdateInput,
): Promise<ActionTrack> {
  return invokeBackend<ActionTrack>("projects.action_track_update", {
    id,
    ...(patch.name !== undefined ? { name: patch.name } : {}),
    ...(patch.summary !== undefined ? { summary: patch.summary } : {}),
    ...(patch.state !== undefined ? { state: patch.state } : {}),
  });
}

/** `track_ids` must list every track of the project exactly once. */
export async function reorderActionTracks(
  project_id: string,
  track_ids: string[],
): Promise<ActionTracksListResult> {
  return actionTracksResult(
    await invokeBackend<ActionTracksListResult>("projects.action_tracks_reorder", {
      project_id,
      track_ids,
    }),
  );
}

export async function deleteActionTrack(id: string): Promise<ActionTrackDeleteResult> {
  return invokeBackend<ActionTrackDeleteResult>("projects.action_track_delete", { id });
}

function actionColumnsResult(result: ActionColumnsResult): ActionColumnsResult {
  return {
    project_scope: String(result?.project_scope ?? ""),
    columns: Array.isArray(result?.columns) ? result.columns : [],
    fallback_id: String(result?.fallback_id ?? "todo"),
  };
}

/** One scope's columns, in board order ("" = tickets with no project). */
export async function listActionColumns(project_scope: string): Promise<ActionColumnsResult> {
  return actionColumnsResult(
    await invokeBackend<ActionColumnsResult>("projects.action_columns_list", { project_scope }),
  );
}

export async function createActionColumn(
  project_scope: string,
  input: ActionColumnCreateInput,
): Promise<ActionColumnsResult> {
  return actionColumnsResult(
    await invokeBackend<ActionColumnsResult>("projects.action_column_create", {
      project_scope,
      name: input.name,
      kind: input.kind,
      ...(input.colour !== undefined ? { colour: input.colour } : {}),
      ...(input.counts_in_metrics !== undefined ? { counts_in_metrics: input.counts_in_metrics } : {}),
    }),
  );
}

export async function updateActionColumn(
  project_scope: string,
  id: string,
  patch: ActionColumnUpdateInput,
): Promise<ActionColumnsResult> {
  return actionColumnsResult(
    await invokeBackend<ActionColumnsResult>("projects.action_column_update", {
      project_scope,
      id,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.kind !== undefined ? { kind: patch.kind } : {}),
      ...(patch.colour !== undefined ? { colour: patch.colour } : {}),
      ...(patch.counts_in_metrics !== undefined ? { counts_in_metrics: patch.counts_in_metrics } : {}),
    }),
  );
}

export async function reorderActionColumns(
  project_scope: string,
  column_ids: string[],
): Promise<ActionColumnsResult> {
  return actionColumnsResult(
    await invokeBackend<ActionColumnsResult>("projects.action_columns_reorder", { project_scope, column_ids }),
  );
}

/** Delete a column; its tickets move to `destination_id` (same scope) in the same write. */
export async function deleteActionColumn(
  project_scope: string,
  id: string,
  destination_id: string,
): Promise<ActionColumnsResult> {
  return actionColumnsResult(
    await invokeBackend<ActionColumnsResult>("projects.action_column_delete", { project_scope, id, destination_id }),
  );
}

/**
 * Group existing tickets into a new story in one write (C-107): the story is
 * created and every ticket becomes its subtask, keeping its id, alias and
 * history; any refusal writes nothing.
 */
export async function groupActionItemsIntoStory(
  input: ActionItemsGroupIntoStoryInput,
): Promise<ActionItemsGroupIntoStoryResult> {
  return invokeBackend<ActionItemsGroupIntoStoryResult>("projects.action_items_group_into_story", {
    project_id: input.project_id,
    title: input.title,
    item_ids: input.item_ids,
    ...(input.status ? { status: input.status } : {}),
    ...(input.expected_updated_at ? { expected_updated_at: input.expected_updated_at } : {}),
    ...(input.expected_parent_ids ? { expected_parent_ids: input.expected_parent_ids } : {}),
  });
}

export async function setActionColumnFallback(project_scope: string, id: string): Promise<ActionColumnsResult> {
  return actionColumnsResult(
    await invokeBackend<ActionColumnsResult>("projects.action_column_set_fallback", { project_scope, id }),
  );
}

const ACTION_DECISION_STATES: ReadonlySet<string> = new Set(["open", "decided", "withdrawn"]);
const ACTION_DECISION_EVENT_ACTIONS: ReadonlySet<string> = new Set([
  "approve",
  "change",
  "reopen",
  "withdraw",
  "imported",
]);
const ACTION_DECISION_REF = /^D-[1-9][0-9]*$/;

function decisionRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

/** The key fields a consumer acts on; the record itself is returned as given. */
function isActionDecision(value: unknown): value is ActionDecision {
  const record = decisionRecord(value);
  return (
    record !== null &&
    typeof record.id === "string" &&
    record.id !== "" &&
    typeof record.ref === "string" &&
    ACTION_DECISION_REF.test(record.ref) &&
    typeof record.state === "string" &&
    ACTION_DECISION_STATES.has(record.state) &&
    isPositiveInteger(record.revision) &&
    Array.isArray(record.options)
  );
}

function isActionDecisionEvent(value: unknown): value is ActionDecisionEvent {
  const record = decisionRecord(value);
  return (
    record !== null &&
    typeof record.id === "string" &&
    record.id !== "" &&
    isPositiveInteger(record.number) &&
    typeof record.action === "string" &&
    ACTION_DECISION_EVENT_ACTIONS.has(record.action)
  );
}

/** `has_more` and `next_cursor` agree: a cursor exactly when more rows follow. */
function isPageEnd(record: Record<string, unknown>): boolean {
  return record.has_more === true
    ? typeof record.next_cursor === "string" && record.next_cursor !== ""
    : record.has_more === false && record.next_cursor === null;
}

function actionDecisionsPage(raw: unknown): ActionDecisionsListResult {
  const record = decisionRecord(raw);
  const counts = decisionRecord(record?.counts);
  if (
    record === null ||
    !Array.isArray(record.decisions) ||
    !record.decisions.every(isActionDecision) ||
    counts === null ||
    !isCount(counts.open) ||
    !isCount(counts.decided) ||
    !isCount(counts.withdrawn) ||
    !isPageEnd(record)
  ) {
    throw new Error("invalid action decisions page");
  }
  return {
    decisions: record.decisions,
    counts: { open: counts.open, decided: counts.decided, withdrawn: counts.withdrawn },
    has_more: record.has_more as boolean,
    next_cursor: record.next_cursor as string | null,
  };
}

function actionDecisionWriteResult(raw: unknown): ActionDecisionWriteResult {
  const record = decisionRecord(raw);
  if (
    record === null ||
    (record.status !== "ok" && record.status !== "conflict") ||
    !isActionDecision(record.decision)
  ) {
    throw new Error("invalid action decision result");
  }
  return { status: record.status, decision: record.decision };
}

function actionDecisionEventsPage(raw: unknown): ActionDecisionEventsListResult {
  const record = decisionRecord(raw);
  if (
    record === null ||
    typeof record.decision_id !== "string" ||
    !Array.isArray(record.events) ||
    !record.events.every(isActionDecisionEvent) ||
    !isCount(record.total) ||
    !isPageEnd(record)
  ) {
    throw new Error("invalid action decision events page");
  }
  return {
    decision_id: record.decision_id,
    events: record.events,
    total: record.total,
    has_more: record.has_more as boolean,
    next_cursor: record.next_cursor as string | null,
  };
}

export async function getActionDecision(id: string): Promise<ActionDecision> {
  const decision = await invokeBackend<unknown>("projects.action_decision_get", { id });
  if (!isActionDecision(decision) || decision.id !== id ||
      (decision.project_id !== null && typeof decision.project_id !== "string")) {
    throw new Error("invalid action decision result");
  }
  return decision;
}

export async function getActionDecisionsBatch(input: {
  ids?: readonly string[];
  refs?: readonly string[];
}): Promise<{ decisions: ActionDecision[] }> {
  const raw = await invokeBackend<unknown>("projects.action_decisions_get", {
    ids: input.ids ? [...input.ids] : [],
    refs: input.refs ? [...input.refs] : [],
  });
  const record = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
  const list = Array.isArray(record?.decisions) ? record.decisions.filter(isActionDecision) : [];
  return { decisions: list };
}

/** One page of decisions in `D-<n>` order with true per-state totals (C43). */
export async function listActionDecisions(
  input: ActionDecisionsListInput = {},
): Promise<ActionDecisionsListResult> {
  return actionDecisionsPage(
    await invokeBackend<unknown>(
      "projects.action_decisions_list",
      definedArgs({
        project_id: input.project_id,
        state: input.state,
        limit: input.limit,
        cursor: input.cursor,
      }),
    ),
  );
}

/**
 * Insert one open decision asked by the local user. Insert-only: the host
 * assigns the id, alias, option keys, state, revision and asker.
 */
export async function createActionDecision(input: ActionDecisionCreateInput): Promise<ActionDecision> {
  const created = await invokeBackend<unknown>(
    "projects.action_decision_create",
    definedArgs({
      project_id: input.project_id,
      track_id: input.track_id,
      title: input.title,
      context: input.context,
      area: input.area,
      options: input.options?.map((option) =>
        definedArgs({ label: option.label, description: option.description }),
      ),
      recommended_key: input.recommended_key,
      recommendation: input.recommendation,
      asker: input.asker,
      linked_ticket_id: input.linked_ticket_id,
    }),
  );
  if (!isActionDecision(created)) throw new Error("invalid action decision result");
  return created;
}

/** Revision-checked descriptive metadata only; never edits the frozen question. */
export async function updateActionDecisionMetadata(id: string, expectedRevision: number, input: ActionDecisionMetadataInput): Promise<ActionDecisionWriteResult> {
  return actionDecisionWriteResult(await invokeBackend<unknown>("projects.action_decision_metadata_update", definedArgs({
    id, expected_revision: expectedRevision, asker: input.asker, linked_ticket_id: input.linked_ticket_id,
  })));
}


/**
 * Answer an open decision at `expected_revision`. A stale revision resolves
 * with `conflict` and the current row; refusals reject with the backend's
 * words (a decided decision must be reopened first).
 */
export async function answerActionDecision(
  id: string,
  expected_revision: number,
  answer: ActionDecisionAnswerInput,
): Promise<ActionDecisionWriteResult> {
  const given = answer as { via: string; option_key?: string; text?: string; note?: string };
  return actionDecisionWriteResult(
    await invokeBackend<unknown>(
      "projects.action_decision_answer",
      definedArgs({
        id,
        expected_revision,
        via: given.via,
        option_key: given.option_key,
        text: given.text,
        note: given.note,
      }),
    ),
  );
}

/** Reopen a decided or withdrawn decision; its current answer is cleared, history kept. */
export async function reopenActionDecision(
  id: string,
  expected_revision: number,
  note?: string,
): Promise<ActionDecisionWriteResult> {
  return actionDecisionWriteResult(
    await invokeBackend<unknown>(
      "projects.action_decision_reopen",
      definedArgs({ id, expected_revision, note }),
    ),
  );
}

/** Withdraw an open decision. */
export async function withdrawActionDecision(
  id: string,
  expected_revision: number,
  note?: string,
): Promise<ActionDecisionWriteResult> {
  return actionDecisionWriteResult(
    await invokeBackend<unknown>(
      "projects.action_decision_withdraw",
      definedArgs({ id, expected_revision, note }),
    ),
  );
}

/** One page of a decision's history in `number` order, with its true total. */
export async function listActionDecisionEvents(
  id: string,
  options: { limit?: number; cursor?: string } = {},
): Promise<ActionDecisionEventsListResult> {
  return actionDecisionEventsPage(
    await invokeBackend<unknown>(
      "projects.action_decision_events_list",
      definedArgs({ id, limit: options.limit, cursor: options.cursor }),
    ),
  );
}

// ---------------------------------------------------------------------------
// Needs-you cross-project attention queue
// ---------------------------------------------------------------------------

export type NeedsYouItemType = "decision" | "conversation" | "action";
export type NeedsYouItemStatus = "open" | "resolved" | "dismissed";
export type NeedsYouActionKind = "command" | "sign_in" | "general";
export type NeedsYouVerificationStatus = "verified" | "failed" | "unverified" | "skipped";

export interface NeedsYouVerificationResult {
  status: NeedsYouVerificationStatus;
  detail: string;
  checker: string;
  checked_at: number;
}

export interface NeedsYouDecisionPayload {
  id: string;
  ref: string;
  context: string;
  area: string;
  options: ActionDecisionOption[];
  recommended_key: string | null;
  recommendation: string;
  revision: number;
}

export interface NeedsYouAskUserOption {
  label: string;
  description: string | null;
  recommended: boolean;
}

export interface NeedsYouAskUserQuestion {
  id: string;
  header: string;
  question: string;
  multi_select: boolean;
  options: NeedsYouAskUserOption[];
}

export interface NeedsYouAskUserSet {
  set_id: string;
  mode: "interactive" | "sterile";
  questions: NeedsYouAskUserQuestion[];
  expires_at: number | null;
}

export interface NeedsYouConversationPayload {
  agent_id: string;
  agent_name: string;
  session_id: string | null;
  message_id: string | null;
  gateway_url: string | null;
  link: string;
  ask_user: NeedsYouAskUserSet | null;
  ask_user_set_id: string | null;
}

export interface NeedsYouActionPayload {
  action_kind: NeedsYouActionKind;
  command: string | null;
  cwd: string | null;
  sign_in_url: string | null;
  gateway_url?: string | null;
  link: string;
  verification_status?: NeedsYouVerificationStatus | null;
  verification_detail?: string;
}

export interface NeedsYouItem {
  id: string;
  ref: string;
  type: NeedsYouItemType;
  status: NeedsYouItemStatus;
  project_id: string | null;
  project_name: string | null;
  agent_id: string;
  agent_name: string;
  reason: string;
  detail: string;
  link: string;
  dedupe_key: string;
  version_key: string;
  created_at: number;
  updated_at: number;
  revision: number;
  request_count: number;
  resolved_at: number | null;
  resolved_by: string | null;
  resolution_reason: string;
  decision: NeedsYouDecisionPayload | null;
  conversation: NeedsYouConversationPayload | null;
  action: NeedsYouActionPayload | null;
  metadata: Record<string, unknown>;
}

export interface NeedsYouCounts {
  total: number;
  decision: number;
  conversation: number;
  action: number;
}

export interface NeedsYouListInput {
  project_id?: string;
  types?: NeedsYouItemType[];
  include_resolved?: boolean;
  limit?: number;
}

export interface NeedsYouListResult {
  items: NeedsYouItem[];
  counts: NeedsYouCounts;
  has_more: boolean;
  limit: number;
}

export interface NeedsYouRequestInput {
  type: NeedsYouItemType;
  reason: string;
  link?: string;
  detail?: string;
  project_id?: string | null;
  agent_id: string;
  agent_name?: string;
  dedupe_key?: string;
  version_key?: string;
  action_kind?: NeedsYouActionKind;
  command?: string;
  cwd?: string;
  sign_in_url?: string;
  session_id?: string;
  message_id?: string;
  gateway_url?: string;
  ask_user?: Record<string, unknown>;
  ask_user_set_id?: string;
  metadata?: Record<string, unknown>;
}

export interface NeedsYouRequestResult {
  item: NeedsYouItem;
  created: boolean;
  updated: boolean;
  deduplicated: boolean;
  superseded: boolean;
  notified: boolean;
}

export interface NeedsYouResolveInput {
  id?: string;
  dedupe_key?: string;
  dismiss?: boolean;
  resolved_by?: string;
  resolution_reason?: string;
  verify?: boolean;
  force?: boolean;
  notify_agent?: boolean;
}

export interface NeedsYouResolveResult {
  cleared: boolean;
  item: NeedsYouItem | null;
  verification: NeedsYouVerificationResult | null;
  agent_notified: boolean;
  agent_notify_error: string | null;
}

export interface NeedsYouPushVapidKeyResult {
  public_key: string;
  subscription_count: number;
}

export interface NeedsYouPushSubscribeInput {
  endpoint: string;
  p256dh: string;
  auth: string;
  label?: string;
}

export interface NeedsYouPushSubscribeResult {
  ok: boolean;
  subscription_count: number;
}

export interface NeedsYouPushUnsubscribeInput {
  endpoint: string;
}

export interface NeedsYouPushUnsubscribeResult {
  ok: boolean;
  removed: boolean;
  subscription_count: number;
}

/** Single pushed cross-project Projects badge count. */
export interface ProjectsNeedsBadgeCountResult {
  count: number;
  decisions: number;
  tickets: number;
  revision: number;
}

/** One lightweight cross-project badge count read for mount and reconnect gap resync. */
export async function getProjectsNeedsBadgeCount(): Promise<ProjectsNeedsBadgeCountResult> {
  return invokeBackend<ProjectsNeedsBadgeCountResult>("projects.needs_badge_count", {});
}

/** One oldest-first cross-project Needs-you list (decisions, conversations, actions). */
export async function listNeedsYou(
  input: NeedsYouListInput = {},
): Promise<NeedsYouListResult> {
  return invokeBackend<NeedsYouListResult>(
    "projects.needs_you_list",
    definedArgs({
      project_id: input.project_id,
      types: input.types,
      include_resolved: input.include_resolved,
      limit: input.limit,
    }),
  );
}

/** Raise or refresh a Needs-you attention item with dedupe and per-agent rate limits. */
export async function requestNeedsYou(
  input: NeedsYouRequestInput,
): Promise<NeedsYouRequestResult> {
  return invokeBackend<NeedsYouRequestResult>(
    "projects.needs_you_request",
    definedArgs({
      type: input.type,
      reason: input.reason,
      link: input.link,
      detail: input.detail,
      project_id: input.project_id,
      agent_id: input.agent_id,
      agent_name: input.agent_name,
      dedupe_key: input.dedupe_key,
      version_key: input.version_key,
      action_kind: input.action_kind,
      command: input.command,
      cwd: input.cwd,
      sign_in_url: input.sign_in_url,
      session_id: input.session_id,
      message_id: input.message_id,
      gateway_url: input.gateway_url,
      ask_user: input.ask_user,
      ask_user_set_id: input.ask_user_set_id,
      metadata: input.metadata,
    }),
  );
}

/** Idempotently resolve or dismiss an open Needs-you item by id or dedupe_key. */
export async function resolveNeedsYou(
  input: NeedsYouResolveInput,
): Promise<NeedsYouResolveResult> {
  return invokeBackend<NeedsYouResolveResult>(
    "projects.needs_you_resolve",
    definedArgs({
      id: input.id,
      dedupe_key: input.dedupe_key,
      dismiss: input.dismiss,
      resolved_by: input.resolved_by,
      resolution_reason: input.resolution_reason,
      verify: input.verify,
      force: input.force,
      notify_agent: input.notify_agent,
    }),
  );
}

/** Return the desktop's VAPID public key for phone Web Push registration. */
export async function getNeedsYouPushVapidKey(): Promise<NeedsYouPushVapidKeyResult> {
  return invokeBackend<NeedsYouPushVapidKeyResult>(
    "projects.needs_you_push_vapid_key",
    {},
  );
}

/** Save or refresh the phone PWA's Web Push subscription on the desktop host. */
export async function subscribeNeedsYouPush(
  input: NeedsYouPushSubscribeInput,
): Promise<NeedsYouPushSubscribeResult> {
  return invokeBackend<NeedsYouPushSubscribeResult>(
    "projects.needs_you_push_subscribe",
    definedArgs({
      endpoint: input.endpoint,
      p256dh: input.p256dh,
      auth: input.auth,
      label: input.label,
    }),
  );
}

/** Remove a phone PWA's Web Push subscription from the desktop host. */
export async function unsubscribeNeedsYouPush(
  input: NeedsYouPushUnsubscribeInput,
): Promise<NeedsYouPushUnsubscribeResult> {
  return invokeBackend<NeedsYouPushUnsubscribeResult>(
    "projects.needs_you_push_unsubscribe",
    definedArgs({
      endpoint: input.endpoint,
    }),
  );
}

function definedArgs(values: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(values).filter((entry) => entry[1] !== undefined));
}

/** Threads by subject and/or project, newest first (at least one filter). */
export async function listCommentThreads(
  filter: { subject?: CommentSubjectFilter; project_id?: string },
  options: { entry_limit?: number; thread_limit?: number; threads_before?: number; surface_previews?: boolean } = {},
): Promise<CommentThreadsListResult> {
  const result = (await invokeBackend<CommentThreadsListResult>("comments.threads_list", {
    ...definedArgs(filter),
    ...definedArgs(options),
  })) as Partial<CommentThreadsListResult> | null;
  return {
    threads: Array.isArray(result?.threads) ? result.threads : [],
    threads_before: typeof result?.threads_before === "number" ? result.threads_before : null,
    last_sent: result?.last_sent && typeof result.last_sent === "object" ? result.last_sent : null,
    subject_closed: typeof result?.subject_closed === "string" && result.subject_closed ? result.subject_closed : null,
    ...(result?.file ? { file: result.file } : {}),
  };
}

/** Counts and bounded latest previews across all threads of the requested tasks. */
export function listCommentTaskSummaries(task_ids: readonly string[]): Promise<CommentTaskSummariesResult> {
  return invokeBackend<CommentTaskSummariesResult>("comments.task_summaries", { task_ids });
}

/** The same summaries for 1-200 decisions, with each one's open-thread count. */
export function listCommentDecisionSummaries(
  decision_ids: readonly string[],
): Promise<CommentDecisionSummariesResult> {
  return invokeBackend<CommentDecisionSummariesResult>("comments.decision_summaries", { decision_ids });
}

/** A project's decisions that have a comment thread, latest activity first (bounded; `has_more`). */
export function listProjectCommentDecisionSummaries(project_id: string): Promise<CommentDecisionSummariesResult> {
  return invokeBackend<CommentDecisionSummariesResult>("comments.decision_summaries", { project_id });
}

export function getCommentReplyStatus(): Promise<{ available: boolean; reason: string }> {
  return invokeBackend("comments.reply_status", {});
}

export async function latestCommentEntryId(): Promise<string | null> {
  const { id } = await invokeBackend<{ id: string | null }>("comments.latest_entry_id", {});
  return id;
}

/** Older comments of a thread: the newest `limit` numbered below `before`. */
export async function listCommentEntries(
  thread_id: string,
  options: { before?: number; limit?: number } = {},
): Promise<CommentEntriesListResult> {
  const result = (await invokeBackend<CommentEntriesListResult>("comments.entries_list", {
    thread_id,
    ...definedArgs(options),
  })) as Partial<CommentEntriesListResult> | null;
  return {
    thread_id: result?.thread_id ?? thread_id,
    entries: Array.isArray(result?.entries) ? result.entries : [],
    before: typeof result?.before === "number" ? result.before : null,
  };
}

/**
 * `recipients` is the caller's explicit selection (copied, never a live alias).
 * `expect_project_id`: the project the caller shows the subject in; the open
 * is refused, before anything is written, when the stored subject's project
 * is another one.
 */
export async function openCommentThread(
  subject: CommentSubject,
  options: { title?: string; recipients?: CommentRecipientIdentity[]; expect_project_id?: string | null;
    /** The file that was shown, null if nobody had commented on it. Only for a store that names files by ID. */
    expect_file_id?: string | null;
    /** The place behind links that the list was read for. */
    expect_file_target?: string;
    /** The count of renames that the list gave. */
    expect_file_renames?: number } = {},
): Promise<CommentThread> {
  return invokeBackend<CommentThread>("comments.thread_open", {
    subject,
    ...definedArgs(options),
  });
}

/** Append a local comment; the backend refuses `reply` and any authorship override. */
export async function appendComment(
  thread_id: string,
  input: CommentAppendInput,
): Promise<CommentEntry> {
  return invokeBackend<CommentEntry>("comments.entry_append", {
    thread_id,
    kind: input.kind,
    body: input.body,
    ...definedArgs({ author: input.author, metadata: input.metadata, parent_address: input.parent_address }),
  });
}

/**
 * Prefix of the error every comments call fails with while this process's
 * comment store is unavailable (a refused schema; other Lens features keep
 * working). The backend code is `comment_store_unavailable`.
 */
export const COMMENT_STORE_UNAVAILABLE = "comment store unavailable";

/** True when a comments call failed because the comment store is unavailable. */
export function isCommentStoreUnavailableError(error: unknown): boolean {
  const message =
    error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return message.includes(COMMENT_STORE_UNAVAILABLE);
}

export async function closeCommentThread(thread_id: string): Promise<CommentThread> {
  return invokeBackend<CommentThread>("comments.thread_close", { thread_id });
}

export async function reopenCommentThread(thread_id: string): Promise<CommentThread> {
  return invokeBackend<CommentThread>("comments.thread_reopen", { thread_id });
}

export async function listCommentRecipients(
  thread_id: string,
  options: { include_removed?: boolean } = {},
): Promise<CommentRecipientsListResult> {
  const result = (await invokeBackend<CommentRecipientsListResult>("comments.recipients_list", {
    thread_id,
    ...definedArgs(options),
  })) as Partial<CommentRecipientsListResult> | null;
  return {
    thread_id: result?.thread_id ?? thread_id,
    recipients: Array.isArray(result?.recipients) ? result.recipients : [],
    repliers: Array.isArray(result?.repliers) ? result.repliers : [],
  };
}

/**
 * The thread's recipients as the caller proved them (exact active ids; the
 * removed ids when known, else `null`): the store refuses a write whose
 * thread differs, inside its transaction (`comment_membership_changed`).
 */
export interface CommentExpectedMembership {
  active: string[];
  removed: string[] | null;
}

/**
 * One runtime link chosen at the click: its row id and exact identity. The
 * store refuses a write (`comment_link_changed`), inside its transaction,
 * unless that id is still the project's current link for that identity.
 */
export interface CommentExpectedLink {
  link_id: string;
  recipient: CommentRecipientIdentity;
}

export async function addCommentRecipient(
  thread_id: string,
  recipient: CommentRecipientIdentity,
  expected_membership?: CommentExpectedMembership,
  expected_links?: CommentExpectedLink[],
): Promise<CommentThreadRecipient> {
  return invokeBackend<CommentThreadRecipient>("comments.recipient_add", {
    thread_id,
    recipient,
    ...(expected_membership ? { expected_membership } : {}),
    ...(expected_links ? { expected_links } : {}),
  });
}

/** Tombstones the recipient; history is kept. */
export async function removeCommentRecipient(
  thread_id: string,
  recipient_id: string,
): Promise<CommentThreadRecipient> {
  return invokeBackend<CommentThreadRecipient>("comments.recipient_remove", {
    thread_id,
    recipient_id,
  });
}

/** The serialized discussion message and its captured recipient. */
export interface CommentDeliveryRecipient {
  snapshot_id: string;
  /** The number of this comment's send to this recipient. The same for every try. */
  dispatch_key?: string;
  /** When the try that is under way began. */
  tried?: number;
  /** When its first try began. */
  first_tried?: number;
  agent_id?: string | null;
  recipient: CommentRecipientIdentity;
  label: string;
  /** The recipient's latest receipt state, or `null` when none was recorded. */
  delivery_state: CommentReceiptState | string | null;
  message: string;
}

export interface CommentEntryAddressResult {
  entry_id: string;
  /** `TH-<n>#<m>`. */
  entry_ref: string;
  /** In request order, one per distinct recipient. */
  recipients: CommentDeliveryRecipient[];
}

/** The provider's returned evidence for one snapshot recipient. */
export type CommentReceiptInput = { dispatch_key?: string } & (
  | { state: "accepted_by_bus"; provider_id: string; message_id: string; detail?: string }
  | { state: "delivered"; provider_id: string; message_id: string; detail?: string }
  | { state: "not_sent"; detail?: string; provider_id?: string }
  | { state: "failed" | "unknown"; detail?: string; provider_id?: string; message_id?: string }
);

/** One agent a comment is addressed to, as the renderer resolved it from live data at Send. */
export interface CommentAddressRecipient {
  recipient: CommentRecipientIdentity;
  label: string;
  agent_id?: string;
}

/** To whom a comment goes. Lens's main process hands it to Nexus and notes what Nexus says. */
export interface CommentSendInput {
  recipients: CommentAddressRecipient[];
  voice_context?: { before: string; selection: string; after: string; cue: "sorry" };
}

/** `sent`: Nexus has it. `refused`: it certainly has not. `unknown`: Lens asks Nexus by itself. */
export interface CommentSendResult {
  recipients: { recipient: CommentRecipientIdentity; label: string; state: "sent" | "refused" | "unknown"; message_id?: string; detail?: string }[];
}

/**
 * Record who a saved local comment is sent to and get each one's message
 * (`comments.entry_address`). The renderer hands the committed messages to Nexus.
 */
export async function addressComment(
  entry_id: string,
  recipients: CommentAddressRecipient[],
): Promise<CommentEntryAddressResult> {
  const result = (await invokeBackend<CommentEntryAddressResult>("comments.entry_address", {
    entry_id,
    recipients: recipients.map((item) => ({
      recipient: item.recipient,
      label: item.label,
      ...(item.agent_id ? { agent_id: item.agent_id } : {}),
    })),
  })) as Partial<CommentEntryAddressResult> | null;
  return {
    entry_id: result?.entry_id ?? entry_id,
    entry_ref: typeof result?.entry_ref === "string" ? result.entry_ref : "",
    recipients: Array.isArray(result?.recipients) ? result.recipients : [],
  };
}

/** Record one provider answer for one snapshot recipient (`comments.receipt_record`). */
export async function recordCommentReceipt(
  entry_recipient_id: string,
  receipt: CommentReceiptInput,
): Promise<CommentReceipt> {
  return invokeBackend<CommentReceipt>("comments.receipt_record", {
    entry_recipient_id,
    ...definedArgs(receipt as Record<string, unknown>),
  });
}

/**
 * Compare a commented file on disk with its baseline. A change relocates its
 * comments by anchor text and records one change entry. A file without
 * comment threads is never read.
 */
export function observeCommentFile(path: string): Promise<CommentFileObserveResult> {
  return invokeBackend<CommentFileObserveResult>("comments.file_observe", { path });
}

/** A commented file's change entries, newest first; `before` is an `FC` number. */
export async function listCommentFileChanges(
  path: string,
  options: { limit?: number; before?: number } = {},
): Promise<CommentFileChangesListResult> {
  const result = (await invokeBackend<CommentFileChangesListResult>("comments.file_changes_list", {
    path,
    ...definedArgs(options),
  })) as Partial<CommentFileChangesListResult> | null;
  return {
    path: result?.path ?? path,
    changes: Array.isArray(result?.changes) ? result.changes : [],
    before: typeof result?.before === "number" ? result.before : null,
  };
}

/** Read a file's synthetic owner from Lens's store (with read-only legacy .mockup-owner fallback). */
export function getCommentFileOwner(path: string): Promise<CommentFileOwnerResult> {
  return invokeBackend<CommentFileOwnerResult>("comments.file_owner_get", { path });
}

/** Assign or clear a file's synthetic owner in Lens's store (never mutates files on disk). */
export function setCommentFileOwner(
  path: string,
  owner: CommentFileOwner | null,
): Promise<CommentFileOwnerResult> {
  return invokeBackend<CommentFileOwnerResult>("comments.file_owner_set", {
    path,
    owner,
  });
}

/** Enumerate all unsent open local user comments for a file (including earlier drafts on multi-entry threads). */
export function listCommentFileUnsent(
  path: string,
  options: { limit?: number } = {},
): Promise<CommentFileUnsentListResult> {
  return invokeBackend<CommentFileUnsentListResult>("comments.file_unsent_list", {
    path,
    ...definedArgs(options),
  });
}

export async function updateProject(
  project_id: string,
  patch: Partial<
    Pick<
      Project,
      | "name"
      | "description"
      | "status"
      | "color"
      | "icon"
      | "purpose"
      | "instructions"
      | "default_profile_id"
      | "default_scaffold_profile_id"
      | "trust_policy"
      | "metadata"
    >
  > & { expected_status_revision?: number; expected_metadata?: Project["metadata"] },
): Promise<Project> {
  return invokeBackend<Project>("projects.update_project", { project_id, ...patch });
}

export type ProjectAssetSlot = "cover" | "icon";

export interface ProjectAssetData {
  slot: ProjectAssetSlot;
  file: string;
  mime: string;
  sha256: string;
  data_url: string;
}

export interface SaveProjectAssetResult {
  project: Project;
  asset: ProjectAssetData;
}

export async function saveProjectAsset(
  project_id: string,
  slot: ProjectAssetSlot,
  data_base64: string,
  options?: { expected_status_revision?: number; expected_metadata?: Project["metadata"] },
): Promise<SaveProjectAssetResult> {
  return invokeBackend<SaveProjectAssetResult>("projects.save_project_asset", {
    project_id,
    slot,
    data_base64,
    ...(options?.expected_metadata !== undefined ? { expected_metadata: options.expected_metadata } : {}),
    ...(options?.expected_status_revision !== undefined ? { expected_status_revision: options.expected_status_revision } : {}),
  });
}

export async function readProjectAsset(
  project_id: string,
  slot: ProjectAssetSlot,
): Promise<ProjectAssetData | null> {
  return invokeBackend<ProjectAssetData | null>("projects.read_project_asset", { project_id, slot });
}

export async function clearProjectAsset(
  project_id: string,
  slot: ProjectAssetSlot,
  options?: { expected_status_revision?: number; expected_metadata?: Project["metadata"] },
): Promise<Project> {
  return invokeBackend<Project>("projects.clear_project_asset", {
    project_id,
    slot,
    ...(options?.expected_metadata !== undefined ? { expected_metadata: options.expected_metadata } : {}),
    ...(options?.expected_status_revision !== undefined ? { expected_status_revision: options.expected_status_revision } : {}),
  });
}

export async function addProjectResource(
  project_id: string,
  input: Omit<ProjectResource, "id" | "project_id" | "created_at" | "updated_at">,
): Promise<ProjectResource> {
  return invokeBackend<ProjectResource>("projects.add_project_resource", { project_id, ...input });
}

/**
 * `linked`: a new row. `already_linked`: the same directory (by real path)
 * was linked to this project already; `resource` is that row (C44).
 */
export interface ProjectFolderLinkResult {
  status: "linked" | "already_linked";
  resource: ProjectResource;
  detail: ProjectDetail;
}

function projectFolderLinkResult(raw: unknown): ProjectFolderLinkResult {
  const record = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
  const resource =
    record?.resource && typeof record.resource === "object"
      ? (record.resource as Record<string, unknown>)
      : null;
  if (
    !record ||
    (record.status !== "linked" && record.status !== "already_linked") ||
    !resource ||
    typeof resource.id !== "string" ||
    resource.id === "" ||
    (resource.kind !== "repo" && resource.kind !== "folder") ||
    !record.detail ||
    typeof record.detail !== "object"
  ) {
    throw new Error("invalid project folder link result");
  }
  return {
    status: record.status,
    resource: record.resource as ProjectResource,
    detail: record.detail as ProjectDetail,
  };
}

/**
 * Link a local directory to a project (C44). The host validates the path
 * (absolute, existing, a directory) and records a directory with a `.git`
 * entry as a repo; this sends only the project and the path.
 */
export async function linkProjectFolder(
  project_id: string,
  path: string,
): Promise<ProjectFolderLinkResult> {
  return projectFolderLinkResult(
    await invokeBackend<unknown>("projects.link_project_folder", { project_id, path }),
  );
}

/**
 * An agent the user assigned to a linked repo or folder (C44): a user
 * statement, not detection. `link_kind`/`source`/`target_id` are the stable
 * identity copied from the project's runtime link; `link_id` is the
 * project's CURRENT link with that identity, or null when the agent is no
 * longer linked (stale).
 */
export interface ProjectWorkspaceOwner {
  link_kind: string;
  source: string;
  target_id: string;
  name: string;
  assigned_at: number;
  link_id: string | null;
}

export interface ProjectRepoBranch {
  name: string;
  commit: string;
  /** Epoch ms of the head commit's committer date. */
  committed_at: number;
  /** The head commit's author name (never the email). */
  author_name: string;
  /** Checked out in the linked directory itself. */
  is_head: boolean;
  /** Relative to the default branch; null when not computed. */
  ahead: number | null;
  behind: number | null;
}

/** One `git worktree list --porcelain` entry of the repo. */
export interface ProjectRepoWorktree {
  path: string;
  name: string;
  branch: string | null;
  commit: string | null;
  detached: boolean;
  bare: boolean;
  locked: boolean;
  prunable: boolean;
  missing: boolean;
  is_main: boolean;
  is_self: boolean;
  /** The project's linked resource at this directory, if linked. */
  resource_id: string | null;
  assigned: ProjectWorkspaceOwner | null;
}

/** Another linked directory of the project that is a separate clone of this repo. */
export interface ProjectRepoClone {
  path: string;
  name: string;
  resource_id: string;
  branch: string | null;
  commit: string | null;
  detached: boolean;
  assigned: ProjectWorkspaceOwner | null;
}

export interface ProjectRepoBranchesResult {
  project_id: string;
  resource_id: string;
  path: string;
  default_branch: string | null;
  head_branch: string | null;
  head_commit: string | null;
  branches: ProjectRepoBranch[];
  truncated: boolean;
  branch_limit: number;
  ahead_behind_partial: boolean;
  worktrees: ProjectRepoWorktree[];
  clones: ProjectRepoClone[];
  /** Set when this directory is a worktree of another linked repo of the project. */
  worktree_of: { resource_id: string; label: string } | null;
  assigned: ProjectWorkspaceOwner | null;
  read_at: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function projectRepoBranchesResult(raw: unknown, resourceId: string): ProjectRepoBranchesResult {
  if (
    !isRecord(raw) ||
    raw.resource_id !== resourceId ||
    typeof raw.path !== "string" ||
    !Array.isArray(raw.branches) ||
    !Array.isArray(raw.worktrees) ||
    !Array.isArray(raw.clones) ||
    typeof raw.truncated !== "boolean" ||
    typeof raw.branch_limit !== "number" ||
    !raw.branches.every((row) => isRecord(row) && typeof row.name === "string") ||
    !raw.worktrees.every((row) => isRecord(row) && typeof row.path === "string") ||
    !raw.clones.every((row) => isRecord(row) && typeof row.path === "string" && typeof row.resource_id === "string")
  ) {
    throw new Error("invalid repo branches result");
  }
  return raw as unknown as ProjectRepoBranchesResult;
}

/**
 * A linked repo's local branches, its worktrees, the project's linked clones
 * of it and their assigned agents (C44). Read-only on the host: it runs
 * fixed read-only git commands in the stored directory and writes nothing.
 */
export async function projectRepoBranches(
  project_id: string,
  resource_id: string,
): Promise<ProjectRepoBranchesResult> {
  return projectRepoBranchesResult(
    await invokeBackend<unknown>("projects.repo_branches", { project_id, resource_id }),
    resource_id,
  );
}

export interface ProjectWorkspaceOwnerResult {
  status: "assigned" | "cleared" | "unchanged";
  resource: ProjectResource;
  assigned: ProjectWorkspaceOwner | null;
}

/**
 * Assign one of the project's linked agents (by runtime link id) to a
 * linked repo or folder, with the display name to store, or clear it with
 * `null` (C44). Sends exactly `{project_id, resource_id, link_id, name?}`.
 */
export async function setProjectWorkspaceOwner(
  project_id: string,
  resource_id: string,
  agent: Readonly<{ linkId: string; name: string }> | null,
): Promise<ProjectWorkspaceOwnerResult> {
  const raw = await invokeBackend<unknown>(
    "projects.set_workspace_owner",
    agent
      ? { project_id, resource_id, link_id: agent.linkId, name: agent.name }
      : { project_id, resource_id, link_id: null },
  );
  if (
    !isRecord(raw) ||
    (raw.status !== "assigned" && raw.status !== "cleared" && raw.status !== "unchanged") ||
    !isRecord(raw.resource) ||
    raw.resource.id !== resource_id ||
    (raw.assigned !== null && raw.assigned !== undefined && !isRecord(raw.assigned)) ||
    (raw.status === "assigned" && !isRecord(raw.assigned)) ||
    (raw.status === "cleared" && raw.assigned)
  ) {
    throw new Error("invalid workspace owner result");
  }
  return {
    status: raw.status,
    resource: raw.resource as unknown as ProjectResource,
    assigned: (raw.assigned ?? null) as ProjectWorkspaceOwner | null,
  };
}

export async function updateProjectResource(
  resource_id: string,
  patch: Partial<
    Omit<ProjectResource, "id" | "project_id" | "created_at" | "updated_at">
  >,
): Promise<ProjectResource> {
  return invokeBackend<ProjectResource>("projects.update_project_resource", {
    resource_id,
    ...patch,
  });
}

export async function removeProjectResource(resource_id: string): Promise<boolean> {
  return invokeBackend<boolean>("projects.remove_project_resource", { resource_id });
}

function runtimeLinkArgs(input: ProjectRuntimeLinkInput): Record<string, unknown> {
  return {
    kind: input.kind,
    source: input.source,
    target_id: input.target_id,
    ...(input.role !== undefined ? { role: input.role } : {}),
    ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
  };
}

/** Trusted Projects path: the link is stored without an owner stamp. */
export async function addProjectRuntimeLink(
  project_id: string,
  input: ProjectRuntimeLinkInput,
): Promise<ProjectDetail> {
  return invokeBackend<ProjectDetail>("projects.add_project_runtime_link", {
    project_id,
    ...runtimeLinkArgs(input),
  });
}

/**
 * Trusted Projects path: removes any link of the project by id. `promotion`
 * (sent only when given) is the host's evidence for promoting R[0], the first
 * remaining eligible link on the stored source, when this link is the project
 * manager; without valid evidence the project manager becomes unset and the
 * removal is recorded as vacated (C41).
 */
export async function removeProjectRuntimeLink(
  project_id: string,
  link_id: string,
  options: { promotion?: ProjectManagerPromotion } = {},
): Promise<ProjectDetail> {
  return invokeBackend<ProjectDetail>("projects.remove_project_runtime_link", {
    project_id,
    link_id,
    ...(options.promotion !== undefined
      ? { promotion: projectManagerPromotionArgs(options.promotion) }
      : {}),
  });
}

/** Scoped provider path: stamps `owner`; refuses links owned by anyone else. */
export async function addScopedProjectRuntimeLink(
  project_id: string,
  owner: ProjectRuntimeLinkOwner,
  input: ProjectRuntimeLinkInput,
): Promise<ProjectRuntimeLinkReceipt> {
  return invokeBackend<ProjectRuntimeLinkReceipt>("projects.add_scoped_project_runtime_link", {
    project_id,
    owner,
    ...runtimeLinkArgs(input),
  });
}

/** Scoped provider path: removes only when project, id and owner all match. */
export async function removeScopedProjectRuntimeLink(
  project_id: string,
  owner: ProjectRuntimeLinkOwner,
  link_id: string,
): Promise<ProjectRuntimeLinkReceipt> {
  return invokeBackend<ProjectRuntimeLinkReceipt>(
    "projects.remove_scoped_project_runtime_link",
    { project_id, owner, link_id },
  );
}

/** What changed on the Board and still has to follow in the discussions in Nexus. Lens keeps trying. */
export async function waitingDiscussions(): Promise<{ projects: string[]; decisions: string[] }> {
  const [relinks, outcomes] = await Promise.all([
    invokeBackend<{ former: { project_id: string } }[]>("board.discussion_relinks", {}),
    invokeBackend<{ kind: string; key: string }[]>("board.discussion_outcomes", {}),
  ]);
  return { projects: relinks.map(({ former }) => former.project_id), decisions: outcomes.flatMap(({ kind, key }) => (kind === "decision" ? [key] : [])) };
}

/** Heal a runtime link's target_id in place when a linked agent relaunched under a new id. */
export async function relinkProjectRuntimeLink(
  project_id: string,
  link_id: string,
  expected_target_id: string,
  new_target_id: string,
  expected_manager_revision?: number,
): Promise<{ updated: boolean; link: ProjectRuntimeLink | null }> {
  return invokeBackend<{ updated: boolean; link: ProjectRuntimeLink | null }>(
    "projects.relink_project_runtime_link",
    {
      project_id,
      link_id,
      expected_target_id,
      new_target_id,
      ...(typeof expected_manager_revision === "number"
        ? { expected_manager_revision }
        : {}),
    },
  );
}

// Project manager designation (C41). Arguments are rebuilt from the known
// fields only, so extra properties never reach the backend.

function projectManagerExpectedArgs(expected: ProjectManagerExpected): Record<string, unknown> {
  return {
    designation_revision: expected.designation_revision,
    link_set: [...expected.link_set],
  };
}

function projectManagerScopedExpectedArgs(
  expected: ProjectManagerScopedExpected,
): Record<string, unknown> {
  return {
    ...projectManagerExpectedArgs(expected),
    eligible_kinds: [...expected.eligible_kinds],
  };
}

function projectManagerCandidateArgs(candidate: ProjectManagerCandidate): Record<string, unknown> {
  return {
    link_row_id: candidate.link_row_id,
    kind: candidate.kind,
    source: candidate.source,
    target_id: candidate.target_id,
    evidence: { observed_at: candidate.evidence.observed_at, source: candidate.evidence.source },
  };
}

function projectManagerPromotionArgs(promotion: ProjectManagerPromotion): Record<string, unknown> {
  return {
    expected: projectManagerScopedExpectedArgs(promotion.expected),
    candidate: projectManagerCandidateArgs(promotion.candidate),
  };
}

const PROJECT_MANAGER_POLICIES: ReadonlySet<string> = new Set(["auto", "explicit", "cleared"]);
const PROJECT_MANAGER_STATUSES: ReadonlySet<string> = new Set(["set", "unset", "dangling"]);
const PROJECT_MANAGER_RESULT_CODES: Readonly<Record<string, ReadonlySet<string>>> = {
  unchanged: new Set(["already_current", "not_initialisable"]),
  unavailable: new Set(["no_candidate", "not_first_link"]),
  conflict: new Set(["stale_revision", "stale_link_set", "candidate_mismatch"]),
};

function projectManagerRecord(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`invalid project manager ${what}`);
  }
  return value as Record<string, unknown>;
}

function projectManagerText(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function projectManagerNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function normaliseProjectManagerState(raw: unknown, project_id: string): ProjectManagerState {
  const value = projectManagerRecord(raw, "state");
  const policy = value.policy;
  const status = value.status;
  const revision = value.revision;
  if (typeof policy !== "string" || !PROJECT_MANAGER_POLICIES.has(policy)) {
    throw new Error("invalid project manager policy");
  }
  if (typeof status !== "string" || !PROJECT_MANAGER_STATUSES.has(status)) {
    throw new Error("invalid project manager status");
  }
  if (typeof revision !== "number" || !Number.isInteger(revision) || revision < 0) {
    throw new Error("invalid project manager revision");
  }
  if (typeof value.initialisable !== "boolean") {
    throw new Error("invalid project manager initialisable");
  }
  if (typeof value.reset_required !== "boolean") {
    throw new Error("invalid project manager reset_required");
  }
  const link = value.link == null ? null : projectManagerRecord(value.link, "link");
  const evidence = value.evidence == null ? null : projectManagerRecord(value.evidence, "evidence");
  return {
    project_id: projectManagerText(value.project_id) ?? project_id,
    policy: policy as ProjectManagerPolicy,
    revision,
    status: status as ProjectManagerStatus,
    link: link
      ? {
          link_row_id: String(link.link_row_id ?? ""),
          kind: String(link.kind ?? ""),
          source: String(link.source ?? ""),
          target_id: String(link.target_id ?? ""),
        }
      : null,
    evidence: evidence
      ? {
          observed_at: projectManagerNumber(evidence.observed_at) ?? 0,
          source: String(evidence.source ?? ""),
        }
      : null,
    promoted_from_row_id: projectManagerText(value.promoted_from_row_id),
    promoted_at: projectManagerNumber(value.promoted_at),
    updated_at: projectManagerNumber(value.updated_at),
    vacated_from_row_id: projectManagerText(value.vacated_from_row_id),
    vacated_at: projectManagerNumber(value.vacated_at),
    initialisable: value.initialisable,
    reset_required: value.reset_required,
    link_set: Array.isArray(value.link_set)
      ? value.link_set.filter((id): id is string => typeof id === "string")
      : [],
  };
}

function normaliseProjectManagerWriteResult(
  raw: unknown,
  project_id: string,
): ProjectManagerWriteResult {
  const value = projectManagerRecord(raw, "result");
  const state = normaliseProjectManagerState(value.state, project_id);
  const status = value.status;
  if (status === "committed") return { status, state };
  const codes = typeof status === "string" ? PROJECT_MANAGER_RESULT_CODES[status] : undefined;
  if (codes === undefined) throw new Error("invalid project manager result status");
  const code = value.code;
  if (typeof code !== "string" || !codes.has(code)) {
    throw new Error("invalid project manager result code");
  }
  return {
    status,
    code,
    message: projectManagerText(value.message) ?? "",
    state,
  } as ProjectManagerWriteResult;
}

/** The stored designation; a read never selects, promotes, repairs or writes. */
export async function getProjectManager(project_id: string): Promise<ProjectManagerState> {
  const raw = await invokeBackend<unknown>("projects.project_manager_get", { project_id });
  return normaliseProjectManagerState(raw, project_id);
}

/**
 * Persist the auto selection: only while `initialisable` (never initialised
 * or reset to auto), and only when `candidate` is the first link of the
 * declared eligible kinds in association order. Otherwise `unavailable` (no
 * later link is taken) or `not_initialisable`.
 */
export async function initialiseProjectManager(
  project_id: string,
  expected: ProjectManagerScopedExpected,
  candidate?: ProjectManagerCandidate,
): Promise<ProjectManagerWriteResult> {
  const raw = await invokeBackend<unknown>("projects.project_manager_initialise", {
    project_id,
    expected: projectManagerScopedExpectedArgs(expected),
    ...(candidate !== undefined ? { candidate: projectManagerCandidateArgs(candidate) } : {}),
  });
  return normaliseProjectManagerWriteResult(raw, project_id);
}

/** Store an explicit choice of one of the project's links of an eligible kind. */
export async function setProjectManager(
  project_id: string,
  expected: ProjectManagerScopedExpected,
  candidate: ProjectManagerCandidate,
): Promise<ProjectManagerWriteResult> {
  const raw = await invokeBackend<unknown>("projects.project_manager_set", {
    project_id,
    expected: projectManagerScopedExpectedArgs(expected),
    candidate: projectManagerCandidateArgs(candidate),
  });
  return normaliseProjectManagerWriteResult(raw, project_id);
}

/** Store `cleared`: no project manager, and initialisation never overrides it. */
export async function clearProjectManager(
  project_id: string,
  expected: ProjectManagerExpected,
): Promise<ProjectManagerWriteResult> {
  const raw = await invokeBackend<unknown>("projects.project_manager_clear", {
    project_id,
    expected: projectManagerExpectedArgs(expected),
  });
  return normaliseProjectManagerWriteResult(raw, project_id);
}

/**
 * Store `auto` with no selection and no vacated record: the explicit action
 * that reopens initialisation (a real commit after a vacating removal).
 */
export async function resetProjectManagerToAuto(
  project_id: string,
  expected: ProjectManagerExpected,
): Promise<ProjectManagerWriteResult> {
  const raw = await invokeBackend<unknown>("projects.project_manager_reset_to_auto", {
    project_id,
    expected: projectManagerExpectedArgs(expected),
  });
  return normaliseProjectManagerWriteResult(raw, project_id);
}

/** Associates a session with a project. The backend acknowledges with `true`
 *  (and emits `projects_changed`); it returns no session meta. */
export async function setSessionProject(
  session_id: string,
  options: { project_id?: string | null; project_name?: string | null },
): Promise<boolean> {
  return invokeBackend<boolean>("projects.set_session_project", {
    session_id,
    project_id: options.project_id ?? null,
    project_name: options.project_name ?? null,
  });
}

export async function deleteSession(session_id: string): Promise<boolean> {
  return invokeBackend<boolean>("sessions.delete_session", { session_id });
}

// ----- Scaffold config (Settings panel) ------------------------------------
//
// Settings panel exposes per-scaffold __init__ params introspected on the
// backend. Each field has a kind (int/float/bool/str/select/json) so the
// UI can render the right input. Applying changes requires rebuilding
// scaffolds (they're constructor-immutable) — the backend rebuilds the
// agent and reloads the current session's history to preserve the
// conversation across the swap.

export type ScaffoldFieldKind =
  | "int"
  | "float"
  | "bool"
  | "str"
  | "select"
  | "json";

export interface ScaffoldField {
  name: string;
  kind: ScaffoldFieldKind;
  default: unknown;
  description: string;
  optional: boolean;
  choices: string[] | null;
}

// Agent-level settings — mutable config on the running Agent
// (max_tool_hops, max_tool_executions, tool_retention, token_budget,
// reasoning, reasoning_effort, api_call_delay, instructions). Per-scaffold params live separately
// in get_scaffold_schemas / update_scaffold_configs.
export interface AgentSettingsResult {
  settings: Record<string, unknown>;
  mutable_fields: string[];
}

export async function getAgentSettings(): Promise<AgentSettingsResult> {
  return invokeBackend<AgentSettingsResult>("scaffolds.get_agent_settings", {});
}

export async function updateAgentSettings(
  updates: Record<string, unknown>,
): Promise<AgentSettingsResult> {
  return invokeBackend<AgentSettingsResult>("scaffolds.update_agent_settings", { updates });
}

export interface ScaffoldSchema {
  scaffold_id: string;
  label: string;
  description: string;
  fields: ScaffoldField[];
  // @operation method names. Used by SettingsPanel to render
  // disabled_operations as a checkbox picker (not a JSON textarea).
  operations: string[];
  // Field names hoisted out of per-scaffold rendering and into a
  // global "Agent" section in the Settings UI (e.g. operation_ttl,
  // operation_retention). Still applied per-scaffold on save.
  agent_section_fields: string[];
}

export interface ScaffoldSchemasResult {
  scaffolds: ScaffoldSchema[];
}

export interface ScaffoldConfigsResult {
  configs: Record<string, Record<string, unknown>>;
}

export interface ScaffoldProfileMeta {
  id: string;
  name: string;
  scaffolds: string[];
  instruction_profile_name?: string | null;
  created_at: number;
  updated_at: number;
  builtin: boolean;
}

export interface ScaffoldProfileBundle {
  id: string;
  name: string;
  scaffolds: string[];
  scaffold_configs: Record<string, Record<string, unknown>>;
  instruction_profile_name?: string | null;
  instructions?: string;
  builtin: boolean;
  created_at: number;
  updated_at: number;
}

export interface ActiveScaffoldProfileResult {
  profile_id: string;
  bundle: ScaffoldProfileBundle;
}

export interface ScaffoldProfileListResult {
  profiles: ScaffoldProfileMeta[];
}

export interface ScaffoldProfileBundleInput {
  name: string;
  scaffolds: string[];
  scaffold_configs: Record<string, Record<string, unknown>>;
  instruction_profile_name?: string | null;
  instructions?: string;
  profile_id?: string | null;
}

export async function getScaffoldSchemas(): Promise<ScaffoldSchemasResult> {
  return invokeBackend<ScaffoldSchemasResult>("scaffolds.get_scaffold_schemas", {});
}

export async function getScaffoldConfigs(): Promise<ScaffoldConfigsResult> {
  return invokeBackend<ScaffoldConfigsResult>("scaffolds.get_scaffold_configs", {});
}

export async function updateScaffoldConfigs(
  configs: Record<string, Record<string, unknown>>,
): Promise<InitResult> {
  return invokeBackend<InitResult>("scaffolds.update_scaffold_configs", { configs });
}

export async function listScaffoldProfiles(): Promise<ScaffoldProfileListResult> {
  return invokeBackend<ScaffoldProfileListResult>("scaffolds.list_scaffold_profiles", {});
}

export async function getActiveScaffoldProfile(): Promise<ActiveScaffoldProfileResult> {
  return invokeBackend<ActiveScaffoldProfileResult>("scaffolds.get_active_scaffold_profile", {});
}

export async function getScaffoldProfile(
  profile_id: string,
): Promise<ScaffoldProfileBundle> {
  return invokeBackend<ScaffoldProfileBundle>("scaffolds.get_scaffold_profile", { profile_id });
}

export async function saveScaffoldProfileBundle(
  bundle: ScaffoldProfileBundleInput,
): Promise<ScaffoldProfileMeta> {
  return invokeBackend<ScaffoldProfileMeta>("scaffolds.save_scaffold_profile_bundle", {
    name: bundle.name,
    scaffolds: bundle.scaffolds,
    scaffold_configs: bundle.scaffold_configs,
    instruction_profile_name: bundle.instruction_profile_name ?? null,
    instructions: bundle.instructions ?? "",
    profile_id: bundle.profile_id ?? null,
  });
}

export async function deleteScaffoldProfile(profile_id: string): Promise<boolean> {
  return invokeBackend<boolean>("scaffolds.delete_scaffold_profile", { profile_id });
}

export async function applyScaffoldProfile(profile_id: string): Promise<InitResult> {
  return invokeBackend<InitResult>("scaffolds.apply_scaffold_profile", { profile_id });
}

// ----- Instructions panel --------------------------------------------------
//
// System instructions live in the current profile's markdown body. The
// Instructions panel reads the current content and writes back through the
// backend so the running agent picks up edits immediately.

export interface InstructionsResult {
  content: string;
  path: string;
}

export async function getInstructions(): Promise<InstructionsResult> {
  return invokeBackend<InstructionsResult>("scaffolds.get_instructions", {});
}

export async function updateInstructions(content: string): Promise<InstructionsResult> {
  return invokeBackend<InstructionsResult>("scaffolds.update_instructions", { content });
}

// ----- Profiles ------------------------------------------------------------
//
// A profile is a reusable agent boot bundle: model, system instructions,
// scaffolds + their configs. Apply = parameterized new_session — fresh
// agent built from the bundle, conversation starts clean. Profiles live
// at $XDG_DATA_HOME/egregore-lens/profiles/{id}.json.

// Who owns a profile (provenance). Only "user" profiles are user-selectable in
// the picker; "extension"/"system" are machine-owned. Mirrors Python ProfileOrigin.
export type ProfileOrigin = "user" | "extension" | "system";

// Typed provenance stamped on a profile, stored under the bundle's `extra`.
// Mirrors Python ProfileProvenance; `org` is filled by the backend when omitted.
export interface ProfileProvenance {
  org?: string;
  origin: ProfileOrigin;
  owner?: string | null;
}

export interface ProfileMeta {
  id: string;
  name: string;
  provider: string;
  scaffold_profile_id: string | null;
  scaffolds: string[];
  origin: ProfileOrigin;
  created_at: number;
  updated_at: number;
}

// Full profile shape — what the editor reads/writes via get_profile /
// save_profile_bundle / get_active_profile. Mirrors the Python
// ProfileBundle pydantic model.
export interface ProfileBundle {
  id: string;
  source_profile_id?: string | null;
  name: string;
  provider: string;
  scaffold_profile_id: string | null;
  instructions: string;
  scaffolds: string[];
  scaffold_configs: Record<string, Record<string, unknown>>;
  call_mode: StoredCallMode;
  // Mutable agent settings (max_tool_hops, tool_retention, etc.).
  // Empty {} = use LensAgent defaults.
  agent_settings: Record<string, unknown>;
  // True for the auto-bootstrapped default profile. UI hides destructive
  // actions when set.
  builtin: boolean;
  created_at: number;
  updated_at: number;
}

// Editor sends this to save (no id = create, id present = overwrite).
export interface ProfileBundleInput {
  name: string;
  provider: string;
  scaffold_profile_id?: string | null;
  instructions: string;
  scaffolds: string[];
  scaffold_configs: Record<string, Record<string, unknown>>;
  call_mode: StoredCallMode;
  agent_settings: Record<string, unknown>;
  profile_id?: string | null;
  session_id?: string | null;
  // Set by extension/system creators (the Action Board assistant passes
  // origin="extension"); omitted by the user editor (→ a user profile).
  provenance?: ProfileProvenance | null;
}

// `get_active_profile` returns whichever profile the running agent was
// last booted from. Used by the unified Settings panel to know which
// profile its draft state is editing.
export interface ActiveProfileResult {
  profile_id: string;
  bundle: ProfileBundle;
  source_profile_id?: string | null;
  matched_profile_id?: string | null;
  is_saved_match?: boolean;
}

export interface ProfileListResult {
  profiles: ProfileMeta[];
}

export interface ProfileManagerSnapshotResult {
  active: ActiveProfileResult;
  profiles: ProfileMeta[];
  scaffold_profiles: ScaffoldProfileMeta[];
  provider_groups: ProviderGroup[];
  agents: AgentMeta[];
  scaffolds: ScaffoldInfo[];
  scaffold_schemas: ScaffoldSchema[];
}

export interface AgentDirective {
  id: string;
  label: string;
  text: string;
  enabled: boolean;
}

export interface AgentDefinition {
  id: string;
  name: string;
  short_code: string;
  description: string;
  profile_id: string;
  status: string;
  instructions: string;
  directives: AgentDirective[];
  tool_overrides: Record<string, unknown>;
  auxiliary_overrides: Record<string, unknown>;
  io: Record<string, unknown>;
  created_at: number;
  updated_at: number;
}

export interface AgentMeta {
  id: string;
  name: string;
  short_code: string;
  description: string;
  profile_id: string;
  status: string;
  created_at: number;
  updated_at: number;
  source?: "saved" | "runtime" | string;
  session_id?: string | null;
  session_title?: string | null;
  provider?: string | null;
  is_running?: boolean;
  active_task_id?: string | null;
  hydration_state?: string | null;
  runtime_source?: string | null;
}

export interface AgentListResult {
  agents: AgentMeta[];
}

export interface AgentResolvedRuntime {
  agent: AgentDefinition;
  profile: ProfileBundle;
  tools: Array<Record<string, unknown>>;
  auxiliaries: Array<Record<string, unknown>>;
  directives: Array<Record<string, unknown>>;
  composed_instructions: string;
  composed_profile: Record<string, unknown>;
}

export type AgentDefinitionInput = Omit<
  AgentDefinition,
  "id" | "created_at" | "updated_at"
> & {
  id?: string | null;
};

export async function listAgents(): Promise<AgentListResult> {
  return invokeBackend<AgentListResult>("agents.list_agents", {});
}

export async function getAgent(agent_id: string): Promise<AgentDefinition> {
  return invokeBackend<AgentDefinition>("agents.get_agent", { agent_id });
}

export async function saveAgent(agent: AgentDefinitionInput): Promise<AgentMeta> {
  return invokeBackend<AgentMeta>("agents.save_agent", {
    id: agent.id ?? null,
    name: agent.name,
    short_code: agent.short_code,
    description: agent.description,
    profile_id: agent.profile_id,
    status: agent.status,
    instructions: agent.instructions,
    directives: agent.directives,
    tool_overrides: agent.tool_overrides,
    auxiliary_overrides: agent.auxiliary_overrides,
    io: agent.io,
  });
}

export async function deleteAgent(agent_id: string): Promise<boolean> {
  return invokeBackend<boolean>("agents.delete_agent", { agent_id });
}

export async function resolveAgent(
  agent_id?: string | null,
  draft?: Partial<AgentDefinition> | null,
): Promise<AgentResolvedRuntime> {
  return invokeBackend<AgentResolvedRuntime>("agents.resolve_agent", {
    agent_id: agent_id ?? null,
    draft: draft ?? null,
  });
}

export async function listProfiles(): Promise<ProfileListResult> {
  return invokeBackendWithDevFallback<ProfileListResult>({
    command: "profile.list",
    timeoutMs: PROFILE_COMMAND_TIMEOUT_MS,
    label: "list_profiles",
    fallback: () => devJsonFallback<ProfileListResult>("/__lens/profiles"),
    fallbackPolicy: "onlyWithoutBackend",
  });
}

export async function getProfileManagerSnapshot(): Promise<ProfileManagerSnapshotResult> {
  return invokeBackendWithDevFallback<ProfileManagerSnapshotResult>({
    command: "profile.get_profile_manager_snapshot",
    timeoutMs: PROFILE_COMMAND_TIMEOUT_MS,
    label: "get_profile_manager_snapshot",
    fallback: async () => {
      const [active, profiles] = await Promise.all([
        devJsonFallback<ActiveProfileResult>("/__lens/active-profile"),
        devJsonFallback<ProfileListResult>("/__lens/profiles"),
      ]);
      return {
        active,
        profiles: profiles.profiles,
        scaffold_profiles: [],
        provider_groups: [],
        agents: [],
        scaffolds: [],
        scaffold_schemas: [],
      };
    },
    fallbackPolicy: "onlyWithoutBackend",
  });
}

export async function saveProfile(name: string, profile_id?: string): Promise<ProfileMeta> {
  return invokeBackend<ProfileMeta>("profile.save_profile", { name, profile_id: profile_id ?? null });
}

export async function saveProfileBundle(bundle: ProfileBundleInput): Promise<ProfileMeta> {
  return invokeBackend<ProfileMeta>("profile.save_profile_bundle", {
    name: bundle.name,
    provider: bundle.provider,
    scaffold_profile_id: bundle.scaffold_profile_id ?? null,
    instructions: bundle.instructions,
    scaffolds: bundle.scaffolds,
    scaffold_configs: bundle.scaffold_configs,
    call_mode: bundle.call_mode,
    agent_settings: bundle.agent_settings,
    profile_id: bundle.profile_id ?? null,
    provenance: bundle.provenance ?? null,
  });
}

export async function saveCurrentProfileBundle(bundle: ProfileBundleInput): Promise<ActiveProfileResult> {
  return invokeBackend<ActiveProfileResult>("profile.save_current_profile_bundle", {
    name: bundle.name,
    provider: bundle.provider,
    scaffold_profile_id: bundle.scaffold_profile_id ?? null,
    instructions: bundle.instructions,
    scaffolds: bundle.scaffolds,
    scaffold_configs: bundle.scaffold_configs,
    call_mode: bundle.call_mode,
    agent_settings: bundle.agent_settings,
    profile_id: bundle.profile_id ?? null,
    session_id: bundle.session_id ?? null,
  });
}

export async function getProfile(profile_id: string): Promise<ProfileBundle> {
  return invokeBackendWithDevFallback<ProfileBundle>({
    command: "profile.get",
    args: { profile_id },
    timeoutMs: PROFILE_COMMAND_TIMEOUT_MS,
    label: "get_profile",
    fallback: () => devJsonFallback<ProfileBundle>(
      `/__lens/profile/${encodeURIComponent(profile_id)}`,
    ),
    fallbackPolicy: "onlyWithoutBackend",
  });
}

export async function getActiveProfile(): Promise<ActiveProfileResult> {
  return invokeBackendWithDevFallback<ActiveProfileResult>({
    command: "profile.get_active_profile",
    timeoutMs: PROFILE_COMMAND_TIMEOUT_MS,
    label: "get_active_profile",
    fallback: () => devJsonFallback<ActiveProfileResult>("/__lens/active-profile"),
    fallbackPolicy: "onlyWithoutBackend",
  });
}

export async function applyProfile(
  profile_id: string,
  session_id?: string | null,
): Promise<InitResult> {
  return invokeBackendWithDevFallback<InitResult>({
    command: "profile.apply_profile",
    args: {
      profile_id,
      session_id: session_id ?? null,
    },
    timeoutMs: PROFILE_COMMAND_TIMEOUT_MS,
    label: "apply_profile",
    fallback: () => devJsonFallback<InitResult>(
      `/__lens/apply-profile/${encodeURIComponent(profile_id)}`,
      { method: "POST" },
    ),
    fallbackPolicy: "onlyWithoutBackend",
  });
}

export async function renameProfile(profile_id: string, name: string): Promise<ProfileMeta> {
  return invokeBackend<ProfileMeta>("profile.rename", { profile_id, name });
}

export async function deleteProfile(profile_id: string): Promise<boolean> {
  return invokeBackend<boolean>("profile.delete_profile", { profile_id });
}

export interface UsageBucket {
  label: string;
  utilization_pct: number | null;
  resets_at: string | null;
}

export interface UsageExtra {
  is_enabled: boolean;
  monthly_limit: number | null;
  used_credits: number | null;
  utilization_pct: number | null;
  currency: string | null;
}

export interface UsageResult {
  available: boolean;
  provider: string | null;
  plan: string | null;
  buckets: UsageBucket[];
  extra: UsageExtra | null;
  fetched_at: string | null;
  error: string | null;
}

export async function getSubscriptionUsage(
  providerId?: string | null,
): Promise<UsageResult> {
  return invokeBackend<UsageResult>("usage.get_subscription_usage", {
    provider_id: providerId ?? null,
  });
}

// ---------------------------------------------------------------------------
// Themes (Obsidian-style community theming: css-consolidation-plan.md 5.5)
// ---------------------------------------------------------------------------

export type ThemeMeta = {
  id: string;
  name: string;
  version?: string | null;
  author?: string | null;
  min_lens_version?: string | null;
  builds_on?: string | null;
  /** Place in Lens, and the TypeScript file in the theme that draws it. */
  views?: Record<string, string>;
  /** Comes with Lens, or the person agreed that this installation draws parts of Lens. */
  allowed?: boolean;
  /** Names this very installation. Another theme in the same folder gets another one. */
  installation?: string;
  /** Where a theme of the person lies on this computer. */
  folder?: string | null;
};

export type SnippetMeta = { id: string; name: string };
export type PaletteMeta = { id: string; name: string; /** Up to three colours it is known by. */ swatches?: string[] };
/** A font file the person brought. */
export type FontMeta = { id: string; name: string };
/** The files a look is made of. The theme it builds on comes first. */
export type ThemeLook = { themes: { id: string; /** theme.json as it stands there. */ said: string | null; css: string }[]; palette: string | null };

/** One entry of <config>/themes/presets.json (community presets) — same
 * shape as the bundled lineup in settings/bundledThemes.json. */
export type ThemePresetMeta = {
  kind: "theme" | "appearance";
  id: string;
  name: string;
  desc?: string | null;
  swatches?: string[];
  theme_id?: string | null;
  settings?: Record<string, string | number | boolean> | null;
};

export type ThemeListResult = {
  themes: ThemeMeta[];
  snippets: SnippetMeta[];
  palettes?: PaletteMeta[];
  fonts?: FontMeta[];
  root: string;
  presets?: ThemePresetMeta[];
};

export async function listThemes(): Promise<ThemeListResult> {
  return invokeBackend<ThemeListResult>("themes.discover", {});
}

export async function readThemeLook(themeId: string | null, paletteId: string | null): Promise<ThemeLook> {
  return invokeBackend<ThemeLook>("themes.read_look", { theme_id: themeId, palette_id: paletteId });
}

/** Null when the theme has no such file. */
export async function readThemeView(themeId: string, path: string, installation: string): Promise<string | null> {
  return (await invokeBackend<{ source: string | null }>("themes.read_view", { theme_id: themeId, path, installation })).source;
}

export async function allowThemeViews(themeId: string, installation: string): Promise<void> {
  await invokeBackend("themes.allow_views", { theme_id: themeId, installation });
}

export async function readSnippetCss(snippetId: string): Promise<string> {
  const result = await invokeBackend<{ css: string }>("themes.read_snippet", {
    asset_id: snippetId,
  });
  return result.css;
}

/** The file of a font, in base64. */
export async function readFontFile(fontId: string): Promise<string> {
  return (await invokeBackend<{ data: string }>("themes.read_font", { font_id: fontId })).data;
}

export async function addFontFile(name: string, data: string): Promise<FontMeta> {
  return invokeBackend<FontMeta>("themes.add_font", { name, data });
}

export async function openThemesFolder(): Promise<string> {
  const result = await invokeBackend<{ path: string }>(
    "themes.open_folder",
    {},
  );
  return result.path;
}

// ---------------------------------------------------------------------------
// Runtime logs
// ---------------------------------------------------------------------------

export interface LogIndexCapabilities {
  driver_available: boolean;
  vector_available: boolean;
  semantic_available: boolean;
  reason?: string | null;
}

export interface LogSourceInfo {
  id: string;
  label: string;
  path?: string | null;
  kind: string;
  available: boolean;
  live: boolean;
  error?: string | null;
}

export interface RuntimeLogLine {
  id: string;
  source_id: string;
  source_path?: string | null;
  line_number?: number | null;
  byte_offset?: number | null;
  raw: string;
  raw_hash: string;
  content_hash?: string | null;
  message: string;
  level?: string | null;
  component?: string | null;
  logger?: string | null;
  session_id?: string | null;
  agent_id?: string | null;
  task_id?: string | null;
  branch_id?: string | null;
  timestamp_text?: string | null;
  timestamp_sort?: string | null;
  sent_at?: string | null;
  seen_at: string;
  event?: string | null;
  trace_id?: string | null;
  outcome?: string | null;
  duration_ms?: number | null;
}

export interface RuntimeLogChunk {
  id: string;
  session_id?: string | null;
  source_id: string;
  start_line_id: string;
  end_line_id: string;
  text: string;
  redaction_version: number;
  embedding_model?: string | null;
  embedded_at?: string | null;
}

export interface RuntimeLogSourcesResult {
  sources: LogSourceInfo[];
  capabilities: LogIndexCapabilities;
}

export interface RuntimeLogIngestInput {
  source?: string | null;
  max_bytes?: number | null;
  session_id?: string | null;
  include_session_pact?: boolean | null;
}

export interface RuntimeLogIngestResult {
  indexed_lines: number;
  indexed_chunks: number;
  capabilities: LogIndexCapabilities;
  errors: string[];
}

export interface RuntimeLogInteractionEntry {
  t: number;
  at?: string | null;
  category: string;
  message: string;
  details?: Record<string, unknown> | null;
  session_id?: string | null;
  agent_id?: string | null;
  task_id?: string | null;
  branch_id?: string | null;
}

export interface RuntimeLogAppendInteractionsInput {
  entries: RuntimeLogInteractionEntry[];
}

export interface RuntimeLogAppendInteractionsResult {
  appended: number;
  path: string;
}

export interface RuntimeLogDataEntry {
  t: number;
  at?: string | null;
  mono?: number | null;
  dir: string;
  channel: string;
  corr?: string | null;
  seq?: number | null;
  payload?: unknown;
  session_id?: string | null;
  agent_id?: string | null;
  task_id?: string | null;
  branch_id?: string | null;
}

export interface RuntimeLogAppendDataInput {
  entries: RuntimeLogDataEntry[];
}

export interface RuntimeLogAppendDataResult {
  appended: number;
  path: string;
}

export interface RuntimeLogRendererEvent {
  t: number;
  at?: string | null;
  level?: string | null;
  component?: string | null;
  message: string;
  details?: Record<string, unknown> | null;
  session_id?: string | null;
  agent_id?: string | null;
  task_id?: string | null;
  branch_id?: string | null;
}

export interface RuntimeLogAppendRendererEventsInput {
  entries: RuntimeLogRendererEvent[];
}

export interface RuntimeLogAppendRendererEventsResult {
  appended: number;
  path: string;
}

export type RuntimePerfMarkKind =
  | "cold_open"
  | "chat_switch"
  | "refresh"
  | "pane_first_paint"
  | "interaction_paint"
  | "history_load"
  | "lifecycle_ready"
  | "ui_stall";

export interface RuntimeLogPerfMarkEntry {
  schemaVersion: 1;
  ts_ms: number;
  kind: RuntimePerfMarkKind;
  duration_ms: number;
  target_ms: number;
  within_target: boolean;
  source?: string;
  renderer?: string;
  trace_id?: string;
  agent?: string;
  session_id?: string;
  details?: Record<string, unknown>;
}

export interface RuntimeLogAppendPerfMarksInput {
  entries: RuntimeLogPerfMarkEntry[];
}

export interface RuntimeLogAppendPerfMarksResult {
  appended: number;
  path: string;
}

export interface RuntimeLogColumnFilters {
  sources?: string[];
  levels?: string[];
  components?: string[];
  agents?: string[];
  events?: string[];
  trace_id?: string | null;
  outcomes?: string[];
  time_from?: string | null;
  time_to?: string | null;
}

export interface RuntimeLogSearchInput {
  pattern: string;
  flags?: string;
  scope?: string | null;
  source?: string | null;
  session_id?: string | null;
  since?: string | null;
  limit?: number;
  filters?: RuntimeLogColumnFilters | null;
}

export interface RuntimeLogSearchResult {
  lines: RuntimeLogLine[];
  truncated: boolean;
  error?: string | null;
  capabilities?: LogIndexCapabilities | null;
  fallback_scope?: string | null;
}

export interface RuntimeLogSemanticSearchInput {
  query: string;
  scope?: string | null;
  source?: string | null;
  session_id?: string | null;
  limit?: number;
  filters?: RuntimeLogColumnFilters | null;
}

export interface RuntimeLogSemanticSearchHit {
  chunk: RuntimeLogChunk;
  lines: RuntimeLogLine[];
  distance: number;
}

export interface RuntimeLogSemanticSearchResult {
  hits: RuntimeLogSemanticSearchHit[];
  capabilities: LogIndexCapabilities;
  unavailable_reason?: string | null;
  fallback_scope?: string | null;
}

export interface RuntimeLogWindowInput {
  source_id: string;
  line_number: number;
  scope?: string;
  session_id?: string | null;
  before?: number;
  after?: number;
}

export interface RuntimeLogWindowResult {
  lines: RuntimeLogLine[];
  error?: string | null;
  fallback_scope?: string | null;
}

export interface RuntimeLogFacetInput {
  session_id?: string | null;
  source?: string | null;
  scope?: string | null;
}

export interface RuntimeLogFacetResult {
  sources: string[];
  levels: string[];
  components: string[];
  agents?: string[];
  events?: string[];
  outcomes?: string[];
  min_time?: string | null;
  max_time?: string | null;
}

function stripNullish<T extends object>(input: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(input).filter(([, value]) => value !== null && value !== undefined),
  ) as Partial<T>;
}

export async function listLogSources(): Promise<RuntimeLogSourcesResult> {
  return invokeBackend<RuntimeLogSourcesResult>("logs.sources", {});
}

export async function ingestLogs(
  input: RuntimeLogIngestInput = {},
): Promise<RuntimeLogIngestResult> {
  return invokeBackend<RuntimeLogIngestResult>("logs.ingest", stripNullish(input));
}

export async function appendLogInteractions(
  input: RuntimeLogAppendInteractionsInput,
): Promise<RuntimeLogAppendInteractionsResult> {
  return invokeBackend<RuntimeLogAppendInteractionsResult>("logs.append_interactions", {
    entries: input.entries,
  });
}

export async function appendLogData(
  input: RuntimeLogAppendDataInput,
): Promise<RuntimeLogAppendDataResult> {
  return invokeBackend<RuntimeLogAppendDataResult>("logs.append_data", {
    entries: input.entries,
  });
}

export async function appendLogRendererEvents(
  input: RuntimeLogAppendRendererEventsInput,
): Promise<RuntimeLogAppendRendererEventsResult> {
  return invokeBackend<RuntimeLogAppendRendererEventsResult>(
    "logs.append_renderer_events",
    {
      entries: input.entries,
    },
  );
}

export async function appendLogPerfMarks(
  input: RuntimeLogAppendPerfMarksInput,
): Promise<RuntimeLogAppendPerfMarksResult> {
  return invokeBackend<RuntimeLogAppendPerfMarksResult>(
    "logs.append_perf_marks",
    {
      entries: input.entries,
    },
  );
}

export async function searchLogs(
  input: RuntimeLogSearchInput,
): Promise<RuntimeLogSearchResult> {
  return invokeBackend<RuntimeLogSearchResult>("logs.search", stripNullish(input));
}

export async function semanticSearchLogs(
  input: RuntimeLogSemanticSearchInput,
): Promise<RuntimeLogSemanticSearchResult> {
  return invokeBackend<RuntimeLogSemanticSearchResult>(
    "logs.semantic_search",
    stripNullish(input),
  );
}

export async function facetsLogs(
  input: RuntimeLogFacetInput = {},
): Promise<RuntimeLogFacetResult> {
  return invokeBackend<RuntimeLogFacetResult>("logs.facets", stripNullish(input));
}

export async function readLogWindow(
  input: RuntimeLogWindowInput,
): Promise<RuntimeLogWindowResult> {
  return invokeBackend<RuntimeLogWindowResult>("logs.window", { ...input });
}


export interface DecisionOutcome {
  id: string; decision_id: string; answer_id: string;
  recipient: { project_id: string; kind: string; source: string; target_id: string };
  body: string; delivery_key: string;
  status: "pending" | "accepted_by_bus" | "failed" | "unknown";
  provider_id: string | null; message_id: string | null; detail: string;
}
function decisionOutcome(raw: unknown): DecisionOutcome {
  const row = decisionRecord(raw), recipient = decisionRecord(row?.recipient);
  const states = new Set(["pending", "accepted_by_bus", "failed", "unknown"]);
  if (!row || !recipient || !["id", "decision_id", "answer_id", "body", "delivery_key"].every(key => typeof row[key] === "string" && row[key] !== "") ||
      !["project_id", "kind", "source", "target_id"].every(key => typeof recipient[key] === "string" && recipient[key] !== "") ||
      typeof row.status !== "string" || !states.has(row.status) ||
      (row.status === "accepted_by_bus" && !(typeof row.provider_id === "string" && row.provider_id && typeof row.message_id === "string" && row.message_id))) {
    throw new Error("Invalid decision notification receipt");
  }
  return raw as DecisionOutcome;
}
export async function prepareDecisionOutcome(id: string, expectedRevision: number, recipient: DecisionOutcome["recipient"], answerId?: string): Promise<DecisionOutcome> {
  const result = decisionOutcome(await invokeBackend<unknown>("projects.action_decision_outcome_prepare", definedArgs({id, expected_revision: expectedRevision, recipient, answer_id: answerId})));
  if (result.decision_id !== id || Object.keys(recipient).some(key => result.recipient[key as keyof typeof recipient] !== recipient[key as keyof typeof recipient])) throw new Error("Decision notification target changed");
  return result;
}
export async function recordDecisionOutcome(id: string, receipt: {status: "accepted_by_bus" | "failed" | "unknown"; provider_id?: string; message_id?: string; detail?: string}): Promise<DecisionOutcome> {
  const result = decisionOutcome(await invokeBackend<unknown>("projects.action_decision_outcome_receipt", {id, ...receipt}));
  if (result.id !== id) throw new Error("Decision notification receipt changed");
  return result;
}
