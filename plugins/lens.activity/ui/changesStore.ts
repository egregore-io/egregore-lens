import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { PluginContext } from "@lens/plugin";

export type GateKind = "review" | "tests" | "install" | "done" | "custom";

export type GateDef = Readonly<{
  id: string;
  name: string;
  hint: string;
  kind: GateKind;
}>;

export type TargetBranchOption = Readonly<{
  name: string;
  oid: string;
  readyCount?: number;
}>;

export type RepoLineSummary = Readonly<{
  id: string;
  label: string;
  defaultBranch: string;
  lineRef: string | null;
  lineOid: string | null;
  lineConfigured: boolean;
  targetBranches?: readonly TargetBranchOption[];
}>;

export type MergeApprovalProof = Readonly<{
  messageId: string;
  text: string;
  sender: string;
  recipient: string;
  at: number | null;
}>;

export type ChangeMergeApproval = Readonly<{
  kind: "checked_by_you" | "approved_no_review" | "approved_via_agent";
  label: string;
  batchId: string;
  repoId: string;
  targetBranch: string;
  mergeOid: string;
  actorName: string;
  createdAt: number | null;
  proof: MergeApprovalProof | null;
}>;

export type ChangeMergeBatch = Readonly<{
  batchId: string;
  projectId: string;
  repoId: string;
  targetBranch: string;
  beforeOid: string;
  afterOid: string;
  mode: string;
  actorName: string;
  changeKeys: readonly string[];
  checkedKeys: readonly string[];
  mergeCommitOids: Readonly<Record<string, string>>;
  createdAt: number | null;
  undoneAt: number | null;
  canUndo?: boolean;
  proof: MergeApprovalProof | null;
}>;

export type MergeQueueResponse = Readonly<{
  projectId: string;
  repoId: string;
  repoLabel: string;
  targetBranch: string;
  targetOid: string;
  targetBranches: readonly TargetBranchOption[];
  ready: readonly ChangeSummary[];
  recentBatches: readonly ChangeMergeBatch[];
  recentMerged: readonly ChangeSummary[];
}>;

export type MergeExecuteResponse = Readonly<{
  status:
    | "merged"
    | "conflict"
    | "branch_moved"
    | "change_moved"
    | "not_ready"
    | "pin_required"
    | "worktree_dirty"
    | "empty"
    | "error";
  targetBranch: string;
  mergedCount?: number;
  batch?: ChangeMergeBatch;
  approvals?: readonly ChangeMergeApproval[];
  expectedTargetOid?: string;
  currentTargetOid?: string;
  conflictingChangeKey?: string | null;
  conflictingTitle?: string | null;
  conflictingFiles?: readonly string[];
  movedChangeKey?: string | null;
  notReadyChangeKeys?: readonly string[];
  worktreePath?: string | null;
  message?: string;
  queue?: MergeQueueResponse;
}>;

export type MergeUndoResponse = Readonly<{
  status: "undone" | "branch_moved" | "worktree_dirty" | "error";
  targetBranch: string;
  beforeOid?: string;
  afterOid?: string;
  currentTargetOid?: string;
  worktreePath?: string | null;
  batch?: ChangeMergeBatch;
  message?: string;
  queue?: MergeQueueResponse;
}>;

export type ChangeAgent = Readonly<{
  id: string;
  name: string;
  avatarSeed?: string;
}>;

export type ChangeTicket = Readonly<{
  itemId: string;
  ref: string;
  title: string;
  status: string;
}>;

export type ChangeProof = Readonly<{
  id: string;
  kind: "test_flip" | "metric" | "run" | "picture";
  label: string;
  by: string;
  byName: string;
  attachedAt: number;
  before?: string;
  now?: string;
  passed?: number;
  total?: number;
  path?: string;
  tall?: boolean;
}>;

export type ChangeVerdictTicketEffectEntry = Readonly<{
  itemId?: string;
  ref: string;
  isChild?: boolean;
  previousStatus?: string;
  closedStatus?: string;
  newStatus?: string;
  closedUpdatedAt?: number;
}>;

export type ChangeGateEvent = Readonly<{
  at: number;
  by: string;
  byName: string;
  note?: string;
  manual?: boolean;
  oid?: string;
}>;

export type ChangeVerdictTicketEffects = Readonly<{
  action: "pass" | "stop" | "withdraw" | "merge";
  handled?: boolean;
  stopped?: boolean;
  at?: number;
  coreStatus?: "clear" | "none" | "ambiguous";
  coreRef?: string | null;
  closed?: readonly ChangeVerdictTicketEffectEntry[];
  reopened?: readonly ChangeVerdictTicketEffectEntry[];
  keptOpen?: readonly Readonly<{ ref: string; otherCount?: number; message: string }>[];
  skipped?: readonly Readonly<{ ref: string; reason: string }>[];
  refused?: readonly Readonly<{ ref: string; message?: string; reason?: string }>[];
  note?: string | null;
}>;

export type ReviewChecklistItem = Readonly<{
  id: string;
  number: number;
  title: string;
  prompt: string;
}>;

export type ReviewChecklistAnswer = Readonly<{
  id: string;
  title?: string;
  answer: "yes" | "no" | "not_checked";
  detail?: string | null;
}>;

export type ChangeRuleCheck = Readonly<{
  rule: string;
  link?: string | null;
  status?: string | null;
  departure?: string | null;
}>;

export type ChangePlanSnapshot = Readonly<{
  title?: string | null;
  summary?: string | null;
  before?: string | null;
  now?: string | null;
  diagram?: string | null;
  steps?: readonly Readonly<{ title: string; text: string; files: readonly string[]; diagram?: string }>[];
  existingUsed?: readonly string[];
  rulesChecked?: readonly ChangeRuleCheck[];
  changesArchitecture?: boolean | null;
  architectureNote?: string | null;
  importance?: "critical" | "normal" | "light" | null;
  tags?: readonly string[];
  headOid?: string | null;
  writtenBy?: string | null;
  writtenByName?: string | null;
  role?: string | null;
  writtenAt?: number | null;
}>;

export type ChangeRevision = Readonly<{
  by?: string | null;
  byName?: string | null;
  role?: string | null;
  headOid?: string | null;
  fields?: readonly string[];
  at?: number | null;
}>;

export type ChangeDocumentAdditionKind = "note" | "better_way" | "existing_code" | "forgotten" | "reply";

export type ChangeDocumentAddition = Readonly<{
  id: string;
  kind: ChangeDocumentAdditionKind;
  text: string;
  by?: string | null;
  byName?: string | null;
  role?: string | null;
  at?: number | null;
  planRevision?: number | null;
}>;

export type ChangeArchitectureApproval = Readonly<{
  decision: "approved" | "rejected";
  by?: string | null;
  byName?: string | null;
  note?: string | null;
  at?: number | null;
  planRevision?: number | null;
}>;

export type ChangeVerdict = Readonly<{
  actorId: string;
  actorName: string;
  verdict: "pass" | "stop" | "withdrawn";
  reason: string | null;
  commentId: string | null;
  commentCount: number;
  fromBefore?: boolean;
  ticketEffects?: ChangeVerdictTicketEffects | null;
  checklist?: readonly ReviewChecklistAnswer[];
  ruleRef?: string | null;
  suggestedRule?: string | null;
  /** What this reviewer said before, oldest first. */
  earlier?: readonly Readonly<{
    verdict: "pass" | "stop";
    reason: string | null;
    commentId?: string | null;
    commentCount?: number;
    checklist?: readonly ReviewChecklistAnswer[];
    ruleRef?: string | null;
    suggestedRule?: string | null;
    updatedAt: number;
  }>[];
  updatedAt: number;
}>;

export type ChangePassPlan = Readonly<{
  coreStatus: "clear" | "none" | "ambiguous";
  coreTicket: Readonly<{
    itemId: string;
    ref: string;
    title: string;
    status: string;
    updatedAt?: number;
  }> | null;
  ambiguousRefs: readonly string[];
  willClose: readonly Readonly<{
    itemId: string;
    ref: string;
    previousStatus?: string;
    isChild: boolean;
  }>[];
  keptOpen: readonly Readonly<{
    ref: string;
    otherCount: number;
    message: string;
  }>[];
  buttonLabel: string;
  note: string | null;
}>;

export type ChangeGateState = Readonly<{
  gateId: string;
  gateName: string;
  stopped: boolean;
  stoppedBy: string | null;
  reason: string;
  turn: string;
  turnAvatarSeed?: string | null;
  waitingForAnswer?: boolean;
  formerStopNote?: string | null;
  passedGateIds: readonly string[];
}>;

export type ChangeNeedsYouDecisionOption = Readonly<{
  key: string;
  label: string;
  description: string;
  recommended: boolean;
}>;

export type ChangeNeedsYouDecision = Readonly<{
  id: string;
  ref: string;
  options: readonly ChangeNeedsYouDecisionOption[];
  recommendedKey: string | null;
  recommendation: string;
  revision: number;
}>;

export type ChangeNeedsYouItem = Readonly<{
  id: string;
  type: "decision" | "conversation" | "action";
  reason: string;
  detail: string;
  agentId: string;
  agentName: string;
  avatarSeed?: string;
  link: string;
  createdAt: number;
  decisionRef?: string | null;
  decision?: ChangeNeedsYouDecision | null;
}>;

export type ChangeAnswerNeedsYouResult = Readonly<{
  cleared: boolean;
  agentNotified: boolean;
  agentNotifyError: string | null;
  decisionRef?: string | null;
}>;

export type ChangeBuild = Readonly<{
  id: string;
  key: string;
  label: string;
  state: "running" | "passed" | "failed" | "not_run";
  by?: string;
  byName?: string;
  startedAt: number;
  finishedAt: number | null;
  durationS: number | null;
  logPath?: string | null;
  commit?: string | null;
}>;

export type ChangeMergedAnotherWay = Readonly<{
  method: "cherry" | "noop_merge" | "manual";
  viaOid: string | null;
  viaShortOid: string | null;
  viaChangeKey: string | null;
  viaTitle: string | null;
  reason: string | null;
  by: string | null;
  byName: string | null;
  at: number | null;
}>;

export type ChangeNotNeeded = Readonly<{
  reason: string;
  by: string | null;
  byName: string | null;
  at: number | null;
}>;

export type ChangeSummary = Readonly<{
  kind: "merge" | "branch" | "commit";
  changeKey: string;
  repoId: string;
  repoLabel: string;
  oid: string;
  shortOid: string;
  baseOid: string | null;
  headOid: string;
  branchTipOid: string | null;
  branch: string | null;
  merged: boolean;
  mergedAnotherWay?: ChangeMergedAnotherWay | null;
  mergeCheckStatus?: "pending" | null;
  notNeeded?: ChangeNotNeeded | null;
  mergeApproval?: ChangeMergeApproval | null;
  historical: boolean;
  inProgress?: boolean;
  readyForReview?: boolean;
  builderChosen?: boolean;
  reviewerChosen?: boolean;
  reviewerId?: string | null;
  reviewerName?: string | null;
  reviewerAvatarSeed?: string | null;
  plannedReviewerId?: string | null;
  plannedReviewerName?: string | null;
  plannedReviewerAvatarSeed?: string | null;
  subject: string;
  body: string;
  title: string;
  startedAt: number;
  endedAt: number | null;
  filesCount: number | null;
  additions: number | null;
  deletions: number | null;
  agents: readonly ChangeAgent[];
  makers: readonly string[];
  tickets: readonly ChangeTicket[];
  explained: boolean;
  summary?: string | null;
  explanation: string | null;
  before: string | null;
  now: string | null;
  diagram?: string | null;
  existingUsed?: readonly string[];
  rulesChecked?: readonly ChangeRuleCheck[];
  changesArchitecture?: boolean | null;
  architectureNote?: string | null;
  planRevision?: number | null;
  architectureApproval?: ChangeArchitectureApproval | null;
  implications: Readonly<Record<string, string>>;
  steps: readonly Readonly<{ title: string; text: string; files: readonly string[]; diagram?: string }>[];
  proofs: readonly ChangeProof[];
  importance?: "critical" | "normal" | "light" | null;
  tag: "critical" | "normal" | "light" | null;
  tagReason: string | null;
  tags?: readonly string[];
  builderNote?: string | null;
  builderNoteBy?: string | null;
  builderNoteByName?: string | null;
  writtenBy: string | null;
  writtenByName: string | null;
  writtenByRole?: string | null;
  initialPlan?: ChangePlanSnapshot | null;
  revisions?: readonly ChangeRevision[];
  documentAdditions?: readonly ChangeDocumentAddition[];
  verdicts: readonly ChangeVerdict[];
  builds: readonly ChangeBuild[];
  needsYou?: readonly ChangeNeedsYouItem[];
  gateEvents?: Readonly<Record<string, ChangeGateEvent>>;
  mergeCloseEffects?: ChangeVerdictTicketEffects | null;
  gate: ChangeGateState | null;
}>;

export type ChangeFileMeta = Readonly<{
  path: string;
  name: string;
  directory: string;
  oldPath: string | null;
  additions: number | null;
  deletions: number | null;
  binary: boolean;
  isTest: boolean;
}>;

export type ChangeDetail = ChangeSummary & Readonly<{
  repoPath?: string | null;
  commitsCount?: number;
  commitOids?: readonly string[];
  beganAt?: number;
  filesLoaded?: boolean;
  files: readonly ChangeFileMeta[];
  filesTruncated: boolean;
  filesNextCursor?: string | null;
  children: readonly ChangeSummary[];
  gates: readonly GateDef[];
  reviewChecklist?: readonly ReviewChecklistItem[];
  passPlan?: ChangePassPlan | null;
  passPlanError?: string | null;
  /** Commits that came after the explanation was written. */
  newerThanWords?: number;
  /** What of it the running program has. Null: it does not come from this repository. */
  release?: Readonly<{ state: "all" | "part" | "none"; newer: number }> | null;
}>;

export type ChangeFilesResponse = Readonly<{
  changeKey: string;
  headOid: string;
  baseOid: string | null;
  filesLoaded: boolean;
  files: readonly ChangeFileMeta[];
  filesCount: number;
  filesTruncated: boolean;
  nextCursor: string | null;
  additions: number;
  deletions: number;
  children: readonly ChangeSummary[];
  passPlan: ChangePassPlan | null;
  passPlanError?: string | null;
}>;

export type DiffLineKind = "context" | "add" | "del" | "moved_from" | "moved_to";

export type DiffLine = Readonly<{
  kind: DiffLineKind;
  oldLine: number | null;
  newLine: number | null;
  text: string;
  changedSpan?: readonly [number, number];
  movedCount?: number;
  movedToLine?: number | null;
}>;

export type DiffHunk = Readonly<{
  oldStart: number;
  newStart: number;
  lines: readonly DiffLine[];
  truncated: boolean;
}>;

export type FileDiff = Readonly<{
  path: string;
  name: string;
  directory: string;
  isTest: boolean;
  binary?: boolean;
  hunks: readonly DiffHunk[];
  movedLines: number;
  truncated: boolean;
}>;

export type ChangeDiffResponse = Readonly<{
  changeKey: string;
  baseOid?: string | null;
  headOid?: string;
  files: readonly FileDiff[];
  truncated: boolean;
}>;

export type ChangesListResponse = Readonly<{
  projectId: string;
  enabledAt: number;
  live: boolean;
  gates: readonly GateDef[];
  repos: readonly RepoLineSummary[];
  merges: readonly ChangeSummary[];
  totalMerges?: number;
  mergesNextCursor?: string;
  branches: readonly ChangeSummary[];
  branchesNextCursor?: string;
  totalBranches: number;
  totalInProgress?: number;
  olderBranchesCount: number;
  olderBranches?: readonly ChangeSummary[];
  olderBranchesNextCursor?: string;
}>;

export type TicketCommitRow = Readonly<{
  oid: string;
  at: number;
  text: string;
  repo: string;
}>;

export type TicketChangesResponse = Readonly<{
  changes: readonly ChangeSummary[] | null;
  commits?: readonly TicketCommitRow[] | null;
  commitsMore?: boolean;
  incomplete?: boolean;
  projectId?: string;
}>;

export type CommitPartOf = Readonly<{
  changeKey: string;
  repoId: string;
  oid: string;
  branch: string | null;
  merged: boolean;
  title: string;
  inYourLens: boolean | null;
}>;

export type CommitWindowDetail = Readonly<{
  projectId: string;
  repoId: string;
  repoLabel: string;
  repoPath: string;
  oid: string;
  shortOid: string;
  baseOid: string | null;
  subject: string;
  title: string;
  body: string;
  committedAt: number;
  agents: readonly ChangeAgent[];
  makers: readonly string[];
  tickets: readonly ChangeTicket[];
  files: ChangeDetail["files"];
  diffs: readonly FileDiff[];
  filesCount: number;
  filesTruncated: boolean;
  truncated: boolean;
  additions: number;
  deletions: number;
  partOf: CommitPartOf | null;
}>;

export type ProjectChangesSnapshot = Readonly<{
  status: "loading" | "ready" | "error";
  refreshing: boolean;
  loadingMoreMerges: boolean;
  loadingMoreBranches: boolean;
  loadingOlderBranches: boolean;
  error: string | null;
  enabledAt: number;
  live: boolean;
  gates: readonly GateDef[];
  repos: readonly RepoLineSummary[];
  merges: readonly ChangeSummary[];
  totalMerges: number | null;
  mergesNextCursor: string | null;
  branches: readonly ChangeSummary[];
  branchesNextCursor: string | null;
  totalBranches: number;
  totalInProgress: number | null;
  olderBranchesCount: number;
  olderBranches: readonly ChangeSummary[] | null;
  olderBranchesNextCursor: string | null;
}>;

const CHANGES_LANE = "lens.activity/changes";
const DEFAULT_LIMIT = 30;

const EMPTY_SNAPSHOT: ProjectChangesSnapshot = Object.freeze({
  status: "loading",
  refreshing: false,
  loadingMoreMerges: false,
  loadingMoreBranches: false,
  loadingOlderBranches: false,
  error: null,
  enabledAt: 0,
  live: true,
  gates: [],
  repos: [],
  merges: [],
  totalMerges: null,
  mergesNextCursor: null,
  branches: [],
  branchesNextCursor: null,
  totalBranches: 0,
  totalInProgress: null,
  olderBranchesCount: 0,
  olderBranches: null,
  olderBranchesNextCursor: null,
});

function mergeUniqueChanges(
  head: readonly ChangeSummary[],
  tail: readonly ChangeSummary[],
): readonly ChangeSummary[] {
  const seen = new Set(head.map((item) => item.changeKey));
  const out = [...head];
  for (const item of tail) {
    if (!seen.has(item.changeKey)) {
      seen.add(item.changeKey);
      out.push(item);
    }
  }
  return out;
}

/**
 * Merges a refreshed first page with already-loaded deeper pages when the two overlap.
 * If the user never paged deeper, or the refreshed first page no longer overlaps the
 * loaded rows (for example after a long absence or force-push), the old tail is dropped
 * and the new first page's cursor is adopted so no gap is hidden.
 */
function mergeRefreshedHead(
  fresh: readonly ChangeSummary[],
  freshNextCursor: string | null,
  existing: readonly ChangeSummary[],
  existingNextCursor: string | null,
  paged: boolean,
): { items: readonly ChangeSummary[]; nextCursor: string | null; paged: boolean } {
  if (!paged || existing.length === 0) {
    return { items: fresh, nextCursor: freshNextCursor, paged: false };
  }
  const existingIndex = new Map<string, number>();
  existing.forEach((item, idx) => existingIndex.set(item.changeKey, idx));
  let lastOverlapIdx = -1;
  for (const item of fresh) {
    const idx = existingIndex.get(item.changeKey);
    if (idx !== undefined && idx > lastOverlapIdx) {
      lastOverlapIdx = idx;
    }
  }
  if (lastOverlapIdx === -1) {
    return { items: fresh, nextCursor: freshNextCursor, paged: false };
  }
  const freshKeys = new Set(fresh.map((item) => item.changeKey));
  const tail = existing
    .slice(lastOverlapIdx + 1)
    .filter((item) => !freshKeys.has(item.changeKey));
  return {
    items: [...fresh, ...tail],
    nextCursor: existingNextCursor,
    paged: true,
  };
}

export function countWaitingForYou(snapshot: ProjectChangesSnapshot): number | null {
  if (snapshot.status !== "ready") return null;
  let count = 0;
  for (const item of snapshot.branches) {
    if (!item.historical && !item.inProgress && item.gate?.gateId === "review" && item.gate.turn === "You") {
      count += 1;
    }
  }
  for (const item of snapshot.merges) {
    if (!item.historical && item.gate?.gateId === "review" && item.gate.turn === "You") {
      count += 1;
    }
  }
  return count;
}

type ProjectChannel = {
  projectId: string;
  active: boolean;
  listStarted: boolean;
  /** When the first page last came. */
  readAt: number;
  generation: number;
  snapshot: ProjectChangesSnapshot;
  listeners: Set<() => void>;
  eventListeners: Set<() => void>;
  laneSub: { close(): void } | null;
  inFlightGeneration: number | null;
  pendingReloadGeneration: number | null;
  mergesPaged: boolean;
  branchesPaged: boolean;
  olderBranchesPaged: boolean;
  olderLoaded: boolean;
};

/**
 * Event-driven store for a project's Changes tab.
 *
 * Uses zero timers and zero polling: reads on open and refreshes from the
 * `lens.activity/changes` event lane. Multiple rapid ref events while a read
 * is already in flight coalesce into at most one follow-up read when it ends.
 */
export function createChangesStore({ backend, lanes }: Pick<PluginContext, "backend" | "lanes">) {
  const channels = new Map<string, ProjectChannel>();

  function emit(channel: ProjectChannel) {
    for (const listener of [...channel.listeners]) listener();
  }

  function setSnapshot(channel: ProjectChannel, patch: Partial<ProjectChangesSnapshot>) {
    channel.snapshot = Object.freeze({ ...channel.snapshot, ...patch });
    emit(channel);
  }

  function getOrCreate(projectId: string): ProjectChannel {
    let channel = channels.get(projectId);
    if (!channel) {
      channel = {
        projectId,
        active: false,
        listStarted: false,
        readAt: 0,
        generation: 0,
        snapshot: EMPTY_SNAPSHOT,
        listeners: new Set(),
        eventListeners: new Set(),
        laneSub: null,
        inFlightGeneration: null,
        pendingReloadGeneration: null,
        mergesPaged: false,
        branchesPaged: false,
        olderBranchesPaged: false,
        olderLoaded: false,
      };
      channels.set(projectId, channel);
    }
    return channel;
  }

  function requestReload(channel: ProjectChannel) {
    if (!channel.active || !channel.listeners.size) return;
    if (channel.inFlightGeneration === channel.generation) {
      // Remember a single follow-up read for this generation.
      channel.pendingReloadGeneration = channel.generation;
      return;
    }
    void runFirstPageRead(channel);
  }

  async function runFirstPageRead(channel: ProjectChannel) {
    const mine = channel.generation;
    channel.inFlightGeneration = mine;
    if (channel.snapshot.status === "ready") {
      setSnapshot(channel, { refreshing: true });
    }
    try {
      const response = await backend.invoke<ChangesListResponse>(
        "changes_list",
        {
          projectId: channel.projectId,
          limit: DEFAULT_LIMIT,
          includeUnmerged: true,
          includeOlderBranches: channel.olderLoaded,
          watch: true,
        },
        { read: true },
      );
      if (mine !== channel.generation || !channel.active || !channel.listeners.size) return;
      channel.readAt = Date.now();

      const mergedMerges = mergeRefreshedHead(
        Array.isArray(response.merges) ? response.merges : [],
        response.mergesNextCursor ?? null,
        channel.snapshot.merges,
        channel.snapshot.mergesNextCursor,
        channel.mergesPaged,
      );
      channel.mergesPaged = mergedMerges.paged;

      const mergedBranches = mergeRefreshedHead(
        Array.isArray(response.branches) ? response.branches : [],
        response.branchesNextCursor ?? null,
        channel.snapshot.branches,
        channel.snapshot.branchesNextCursor,
        channel.branchesPaged,
      );
      channel.branchesPaged = mergedBranches.paged;

      let nextOlder: readonly ChangeSummary[] | null = null;
      let nextOlderCursor: string | null = null;
      if (channel.olderLoaded) {
        const mergedOlder = mergeRefreshedHead(
          response.olderBranches ?? [],
          response.olderBranchesNextCursor ?? null,
          channel.snapshot.olderBranches ?? [],
          channel.snapshot.olderBranchesNextCursor,
          channel.olderBranchesPaged,
        );
        channel.olderBranchesPaged = mergedOlder.paged;
        nextOlder = mergedOlder.items;
        nextOlderCursor = mergedOlder.nextCursor;
      }

      setSnapshot(channel, {
        status: "ready",
        refreshing: false,
        error: null,
        enabledAt: response.enabledAt,
        live: response.live,
        gates: Array.isArray(response.gates) ? response.gates : channel.snapshot.gates,
        repos: Array.isArray(response.repos) ? response.repos : [],
        merges: mergedMerges.items,
        totalMerges:
          typeof response.totalMerges === "number"
            ? response.totalMerges
            : channel.snapshot.totalMerges,
        mergesNextCursor: mergedMerges.nextCursor,
        branches: mergedBranches.items,
        branchesNextCursor: mergedBranches.nextCursor,
        totalBranches: response.totalBranches,
        totalInProgress:
          typeof response.totalInProgress === "number"
            ? response.totalInProgress
            : channel.snapshot.totalInProgress,
        olderBranchesCount: response.olderBranchesCount,
        olderBranches: nextOlder,
        olderBranchesNextCursor: nextOlderCursor,
      });
    } catch (err) {
      if (mine !== channel.generation || !channel.active || !channel.listeners.size) return;
      const message = err instanceof Error && err.message ? err.message : "Could not read project changes.";
      setSnapshot(channel, {
        status: channel.snapshot.status === "ready" ? "ready" : "error",
        refreshing: false,
        error: message,
      });
    } finally {
      if (channel.inFlightGeneration === mine) {
        channel.inFlightGeneration = null;
      }
      if (
        mine === channel.generation &&
        channel.active &&
        channel.listeners.size &&
        channel.pendingReloadGeneration === mine
      ) {
        channel.pendingReloadGeneration = null;
        void runFirstPageRead(channel);
      }
    }
  }

  function notifyEventListeners(channel: ProjectChannel) {
    for (const listener of [...channel.eventListeners]) listener();
  }

  function hasAnyListeners(channel: ProjectChannel): boolean {
    return channel.listeners.size > 0 || channel.eventListeners.size > 0;
  }

  function startLane(channel: ProjectChannel) {
    const mine = ++channel.generation;
    channel.inFlightGeneration = null;
    channel.pendingReloadGeneration = null;
    channel.laneSub?.close();
    channel.laneSub = null;
    void Promise.resolve(
      lanes?.subscribe(
        CHANGES_LANE,
        (event) => {
          if (mine !== channel.generation || !channel.active || !hasAnyListeners(channel)) return;
          const payload = event.payload as { projectId?: unknown } | null;
          if (payload?.projectId && payload.projectId !== channel.projectId) return;
          if (channel.listeners.size > 0) requestReload(channel);
          notifyEventListeners(channel);
        },
        {
          onGap: () => {
            if (mine !== channel.generation || !channel.active || !hasAnyListeners(channel)) return;
            if (channel.listeners.size > 0) requestReload(channel);
            notifyEventListeners(channel);
          },
        },
      ),
    )
      .then((opened) => {
        if (!opened) return;
        if (mine === channel.generation && channel.active && hasAnyListeners(channel)) {
          channel.laneSub = opened;
        } else {
          opened.close();
        }
      })
      .catch(() => {
        // Host without lanes: initial read and manual refresh remain available.
      });
  }

  function stopChannel(channel: ProjectChannel) {
    channel.active = false;
    channel.listStarted = false;
    channel.generation += 1;
    channel.inFlightGeneration = null;
    channel.pendingReloadGeneration = null;
    channel.laneSub?.close();
    channel.laneSub = null;
    void backend.invoke("changes_unwatch", { projectId: channel.projectId }).catch(() => {});
  }

  /** `freshFor`: what was read this short ago (ms) is not read again at once. */
  function subscribe(projectId: string, listener: () => void, freshFor = 0) {
    const channel = getOrCreate(projectId);
    channel.listeners.add(listener);
    if (!channel.active) {
      channel.active = true;
      startLane(channel);
    }
    const fresh = channel.snapshot.status === "ready" && Date.now() - channel.readAt < freshFor;
    if (!channel.listStarted && !fresh) {
      channel.listStarted = true;
      requestReload(channel);
    }
    return () => {
      channel.listeners.delete(listener);
      queueMicrotask(() => {
        if (hasAnyListeners(channel) || !channel.active) return;
        stopChannel(channel);
      });
    };
  }

  function subscribeProjectEvents(projectId: string, listener: () => void) {
    if (!projectId) return () => {};
    const channel = getOrCreate(projectId);
    channel.eventListeners.add(listener);
    if (!channel.active) {
      channel.active = true;
      startLane(channel);
    }
    return () => {
      channel.eventListeners.delete(listener);
      queueMicrotask(() => {
        if (hasAnyListeners(channel) || !channel.active) return;
        stopChannel(channel);
      });
    };
  }

  function getSnapshot(projectId: string): ProjectChangesSnapshot {
    return channels.get(projectId)?.snapshot ?? EMPTY_SNAPSHOT;
  }

  function getWaitingForYouCount(projectId: string): number | null {
    return countWaitingForYou(getSnapshot(projectId));
  }

  function refresh(projectId: string) {
    const channel = channels.get(projectId);
    if (!channel) return;
    requestReload(channel);
  }

  async function loadMoreMerges(projectId: string) {
    const channel = channels.get(projectId);
    if (!channel || channel.snapshot.loadingMoreMerges) return;
    const cursor = channel.snapshot.mergesNextCursor;
    if (!cursor) return;
    const mine = channel.generation;
    setSnapshot(channel, { loadingMoreMerges: true });
    try {
      const response = await backend.invoke<ChangesListResponse>(
        "changes_list",
        {
          projectId,
          limit: DEFAULT_LIMIT,
          mergesCursor: cursor,
          includeUnmerged: false,
          watch: false,
        },
        { read: true },
      );
      if (mine !== channel.generation || !channel.active || !channel.listeners.size) return;
      // Ignore stale cursor response if first page was refreshed while paging.
      if (channel.snapshot.mergesNextCursor !== cursor) {
        setSnapshot(channel, { loadingMoreMerges: false });
        return;
      }
      channel.mergesPaged = true;
      setSnapshot(channel, {
        loadingMoreMerges: false,
        merges: mergeUniqueChanges(channel.snapshot.merges, response.merges),
        mergesNextCursor: response.mergesNextCursor ?? null,
      });
    } catch {
      if (mine === channel.generation && channel.active && channel.listeners.size) {
        setSnapshot(channel, { loadingMoreMerges: false });
      }
    }
  }

  async function loadMoreBranches(projectId: string) {
    const channel = channels.get(projectId);
    if (!channel || channel.snapshot.loadingMoreBranches) return;
    const cursor = channel.snapshot.branchesNextCursor;
    if (!cursor) return;
    const mine = channel.generation;
    setSnapshot(channel, { loadingMoreBranches: true });
    try {
      const response = await backend.invoke<ChangesListResponse>(
        "changes_list",
        {
          projectId,
          limit: DEFAULT_LIMIT,
          branchesCursor: cursor,
          includeUnmerged: true,
          watch: false,
        },
        { read: true },
      );
      if (mine !== channel.generation || !channel.active || !channel.listeners.size) return;
      if (channel.snapshot.branchesNextCursor !== cursor) {
        setSnapshot(channel, { loadingMoreBranches: false });
        return;
      }
      channel.branchesPaged = true;
      setSnapshot(channel, {
        loadingMoreBranches: false,
        branches: mergeUniqueChanges(channel.snapshot.branches, response.branches),
        branchesNextCursor: response.branchesNextCursor ?? null,
        totalBranches: response.totalBranches,
      });
    } catch {
      if (mine === channel.generation && channel.active && channel.listeners.size) {
        setSnapshot(channel, { loadingMoreBranches: false });
      }
    }
  }

  async function loadOlderBranches(projectId: string, options: { more?: boolean } = {}) {
    const more = Boolean(options.more);
    const channel = channels.get(projectId);
    if (!channel || channel.snapshot.loadingOlderBranches) return;
    const cursor = more ? channel.snapshot.olderBranchesNextCursor : null;
    if (more && !cursor) return;
    const mine = channel.generation;
    channel.olderLoaded = true;
    setSnapshot(channel, { loadingOlderBranches: true });
    try {
      const response = await backend.invoke<ChangesListResponse>(
        "changes_list",
        {
          projectId,
          limit: DEFAULT_LIMIT,
          includeUnmerged: false,
          includeOlderBranches: true,
          ...(cursor ? { olderBranchesCursor: cursor } : {}),
          watch: false,
        },
        { read: true },
      );
      if (mine !== channel.generation || !channel.active || !channel.listeners.size) return;
      if (more && channel.snapshot.olderBranchesNextCursor !== cursor) {
        setSnapshot(channel, { loadingOlderBranches: false });
        return;
      }
      const incoming = response.olderBranches ?? [];
      if (more) channel.olderBranchesPaged = true;
      const nextOlder = more && channel.snapshot.olderBranches
        ? mergeUniqueChanges(channel.snapshot.olderBranches, incoming)
        : incoming;
      setSnapshot(channel, {
        loadingOlderBranches: false,
        olderBranchesCount: response.olderBranchesCount,
        olderBranches: nextOlder,
        olderBranchesNextCursor: response.olderBranchesNextCursor ?? null,
      });
    } catch {
      if (mine === channel.generation && channel.active && channel.listeners.size) {
        setSnapshot(channel, { loadingOlderBranches: false });
      }
    }
  }

  const diffCache = new Map<string, ChangeDiffResponse>();

  async function readDetail(
    projectId: string,
    repoId: string,
    target: { oid?: string | null; branch?: string | null; watch?: boolean; includeFiles?: boolean },
  ): Promise<ChangeDetail> {
    return backend.invoke<ChangeDetail>(
      "change_detail",
      {
        projectId,
        repoId,
        ...(target.branch ? { branch: target.branch } : target.oid ? { oid: target.oid } : {}),
        ...(target.watch ? { watch: true } : {}),
        ...(target.includeFiles === false ? { includeFiles: false } : {}),
      },
      { read: true },
    );
  }

  async function readFiles(
    projectId: string,
    repoId: string,
    target: {
      oid?: string | null;
      branch?: string | null;
      baseOid?: string | null;
      headOid?: string | null;
      cursor?: string | null;
    },
  ): Promise<ChangeFilesResponse> {
    return backend.invoke<ChangeFilesResponse>(
      "change_files",
      {
        projectId,
        repoId,
        ...(target.branch ? { branch: target.branch } : target.oid ? { oid: target.oid } : {}),
        ...(target.baseOid !== undefined ? { baseOid: target.baseOid } : {}),
        ...(target.headOid ? { headOid: target.headOid } : {}),
        ...(target.cursor ? { cursor: target.cursor } : {}),
      },
      { read: true },
    );
  }

  async function resolveChange(
    projectId: string,
    changeKey: string,
    input: {
      resolution: "merged" | "not_needed" | "clear";
      via?: string | null;
      reason?: string | null;
      expectedHeadOid?: string | null;
    },
  ): Promise<void> {
    await backend.invoke("change_resolve", {
      projectId,
      changeKey,
      resolution: input.resolution,
      ...(input.via ? { via: input.via } : {}),
      ...(input.reason ? { reason: input.reason } : {}),
      ...(input.expectedHeadOid ? { expectedHeadOid: input.expectedHeadOid } : {}),
    });
    const channel = channels.get(projectId);
    if (channel) {
      if (channel.listeners.size > 0) requestReload(channel);
      notifyEventListeners(channel);
    }
  }

  async function readDiff(
    projectId: string,
    repoId: string,
    target: {
      oid?: string | null;
      branch?: string | null;
      baseOid?: string | null;
      headOid?: string | null;
      path?: string | null;
    },
  ): Promise<ChangeDiffResponse> {
    const effectiveOid = target.headOid ?? target.oid ?? null;
    const baseKey = target.baseOid === undefined ? "" : (target.baseOid ?? "root");
    const cacheKey = `${projectId}|${repoId}|${baseKey}|${effectiveOid ?? ""}|${target.branch ?? ""}|${target.path ?? ""}`;
    const cached = diffCache.get(cacheKey);
    if (cached) return cached;
    const loaded = await backend.invoke<ChangeDiffResponse>(
      "change_diff",
      {
        projectId,
        repoId,
        ...(target.branch ? { branch: target.branch } : {}),
        ...(effectiveOid ? { oid: effectiveOid } : {}),
        ...(target.baseOid !== undefined ? { baseOid: target.baseOid } : {}),
        ...(target.headOid ? { headOid: target.headOid } : {}),
        ...(target.path ? { path: target.path } : {}),
      },
      { read: true },
    );
    if (diffCache.size >= 48) {
      const oldest = diffCache.keys().next().value;
      if (oldest !== undefined) diffCache.delete(oldest);
    }
    diffCache.set(cacheKey, loaded);
    return loaded;
  }

  /** Names the builder or the reviewer by hand. Without an agent it is again who Lens finds.
   *  Answers with what the ticket could not take over, in words. */
  async function assign(projectId: string, changeKey: string, role: "builder" | "reviewer", agentId: string | null): Promise<string | null> {
    const answer = await backend.invoke("change_assign", { projectId, changeKey, role, agentId }) as { ticketSyncWarning?: string | null } | null;
    const channel = channels.get(projectId);
    if (channel) {
      if (channel.listeners.size > 0) requestReload(channel);
      notifyEventListeners(channel);
    }
    return answer?.ticketSyncWarning || null;
  }

  async function linkTicket(
    projectId: string,
    changeKey: string,
    ticketRef: string,
    unlink = false,
  ): Promise<void> {
    await backend.invoke("change_link_ticket", {
      projectId,
      changeKey,
      ticketRef,
      unlink,
    });
    const channel = channels.get(projectId);
    if (channel) {
      if (channel.listeners.size > 0) requestReload(channel);
      notifyEventListeners(channel);
    }
  }

  async function setVerdict(
    projectId: string,
    changeKey: string,
    input: {
      verdict: "pass" | "stop" | "withdraw";
      reason?: string | null;
      commentId?: string | null;
      commentCount?: number;
      expectedHeadOid?: string | null;
      expectedPlanRevision?: number | null;
      checklist?: readonly ReviewChecklistAnswer[];
      ruleRef?: string | null;
      suggestedRule?: string | null;
    },
  ): Promise<void> {
    await backend.invoke("change_verdict", {
      projectId,
      changeKey,
      verdict: input.verdict,
      ...(input.reason ? { reason: input.reason } : {}),
      ...(input.commentId ? { commentId: input.commentId } : {}),
      ...(input.expectedHeadOid ? { expectedHeadOid: input.expectedHeadOid } : {}),
      ...(input.expectedPlanRevision !== undefined && input.expectedPlanRevision !== null
        ? { expectedPlanRevision: input.expectedPlanRevision }
        : {}),
      ...(input.checklist && input.checklist.length > 0 ? { checklist: input.checklist } : {}),
      ...(input.ruleRef ? { ruleRef: input.ruleRef } : {}),
      ...(input.suggestedRule ? { suggestedRule: input.suggestedRule } : {}),
      commentCount: input.commentCount ?? 0,
    });
    const channel = channels.get(projectId);
    if (channel) {
      if (channel.listeners.size > 0) requestReload(channel);
      notifyEventListeners(channel);
    }
  }

  async function addDocumentNote(
    projectId: string,
    changeKey: string,
    input: {
      text: string;
      kind?: ChangeDocumentAdditionKind;
      expectedPlanRevision?: number | null;
    },
  ): Promise<void> {
    await backend.invoke("change_document_add", {
      projectId,
      changeKey,
      text: input.text,
      kind: input.kind ?? "note",
      ...(input.expectedPlanRevision !== undefined && input.expectedPlanRevision !== null
        ? { expectedPlanRevision: input.expectedPlanRevision }
        : {}),
    });
    const channel = channels.get(projectId);
    if (channel) {
      if (channel.listeners.size > 0) requestReload(channel);
      notifyEventListeners(channel);
    }
  }

  async function approveArchitecture(
    projectId: string,
    changeKey: string,
    input: {
      decision: "approved" | "rejected" | "clear";
      note?: string | null;
      expectedPlanRevision?: number | null;
    },
  ): Promise<void> {
    await backend.invoke("change_architecture_approval", {
      projectId,
      changeKey,
      decision: input.decision,
      ...(input.note ? { note: input.note } : {}),
      ...(input.expectedPlanRevision !== undefined && input.expectedPlanRevision !== null
        ? { expectedPlanRevision: input.expectedPlanRevision }
        : {}),
    });
    const channel = channels.get(projectId);
    if (channel) {
      if (channel.listeners.size > 0) requestReload(channel);
      notifyEventListeners(channel);
    }
  }

  async function recordGateEvent(
    projectId: string,
    changeKey: string,
    input: {
      gateId: string;
      undo?: boolean;
      note?: string | null;
    },
  ): Promise<void> {
    await backend.invoke("change_gate_event", {
      projectId,
      changeKey,
      gateId: input.gateId,
      ...(input.undo ? { undo: true } : {}),
      ...(input.note ? { note: input.note } : {}),
    });
    const channel = channels.get(projectId);
    if (channel) {
      if (channel.listeners.size > 0) requestReload(channel);
      notifyEventListeners(channel);
    }
  }

  async function answerNeedsYou(
    projectId: string,
    changeKey: string,
    input: {
      needsYouId: string;
      outcome: "good" | "wrong";
      message?: string | null;
      retryNotifyOnly?: boolean;
    },
  ): Promise<ChangeAnswerNeedsYouResult> {
    const raw = await backend.invoke<Partial<ChangeAnswerNeedsYouResult>>("change_answer_needs_you", {
      projectId,
      changeKey,
      needsYouId: input.needsYouId,
      outcome: input.outcome,
      ...(input.message ? { message: input.message } : {}),
      ...(input.retryNotifyOnly ? { retryNotifyOnly: true } : {}),
    });
    const channel = channels.get(projectId);
    if (channel && !input.retryNotifyOnly) {
      if (channel.listeners.size > 0) requestReload(channel);
      notifyEventListeners(channel);
    }
    return {
      cleared: Boolean(raw?.cleared),
      agentNotified: Boolean(raw?.agentNotified),
      agentNotifyError: typeof raw?.agentNotifyError === "string" && raw.agentNotifyError ? raw.agentNotifyError : null,
    };
  }

  async function answerDecision(
    projectId: string,
    changeKey: string,
    input: {
      decisionId: string;
      expectedRevision: number;
      optionKey: string;
      retryNotifyOnly?: boolean;
    },
  ): Promise<ChangeAnswerNeedsYouResult> {
    const raw = await backend.invoke<Partial<ChangeAnswerNeedsYouResult>>("change_answer_decision", {
      projectId,
      changeKey,
      decisionId: input.decisionId,
      expectedRevision: input.expectedRevision,
      optionKey: input.optionKey,
      ...(input.retryNotifyOnly ? { retryNotifyOnly: true } : {}),
    });
    const channel = channels.get(projectId);
    if (channel && !input.retryNotifyOnly) {
      if (channel.listeners.size > 0) requestReload(channel);
      notifyEventListeners(channel);
    }
    return {
      cleared: Boolean(raw?.cleared),
      agentNotified: Boolean(raw?.agentNotified),
      agentNotifyError: typeof raw?.agentNotifyError === "string" && raw.agentNotifyError ? raw.agentNotifyError : null,
      decisionRef: typeof raw?.decisionRef === "string" ? raw.decisionRef : null,
    };
  }

  async function readTicketChanges(itemId: string): Promise<TicketChangesResponse> {
    return backend.invoke<TicketChangesResponse>(
      "ticket_changes",
      { itemId },
      { read: true },
    );
  }

  async function readCommitDetail(
    projectId: string,
    oid: string,
    opts?: { repoId?: string | null; repo?: string | null },
  ): Promise<CommitWindowDetail> {
    return backend.invoke<CommitWindowDetail>(
      "commit_detail",
      {
        projectId,
        oid,
        ...(opts?.repoId ? { repoId: opts.repoId } : {}),
        ...(opts?.repo ? { repo: opts.repo } : {}),
      },
      { read: true },
    );
  }

  async function readMergeQueue(
    projectId: string,
    opts?: { repoId?: string | null; targetBranch?: string | null },
  ): Promise<MergeQueueResponse> {
    return backend.invoke<MergeQueueResponse>(
      "changes_merge_queue",
      {
        projectId,
        ...(opts?.repoId ? { repoId: opts.repoId } : {}),
        ...(opts?.targetBranch ? { targetBranch: opts.targetBranch } : {}),
      },
      { read: true },
    );
  }

  async function executeMerge(
    projectId: string,
    params: {
      repoId?: string | null;
      targetBranch: string;
      expectedTargetOid: string;
      changeKeys: readonly string[];
      expectedHeadOids: Readonly<Record<string, string>>;
      checkedKeys?: readonly string[];
      mode?: "walkthrough" | "approve_all";
    },
  ): Promise<MergeExecuteResponse> {
    const res = await backend.invoke<MergeExecuteResponse>("changes_merge", {
      projectId,
      ...(params.repoId ? { repoId: params.repoId } : {}),
      targetBranch: params.targetBranch,
      expectedTargetOid: params.expectedTargetOid,
      changeKeys: [...params.changeKeys],
      expectedHeadOids: { ...params.expectedHeadOids },
      checkedKeys: params.checkedKeys ? [...params.checkedKeys] : [],
      mode: params.mode ?? "walkthrough",
    });
    if (res.status === "merged") {
      refresh(projectId);
    }
    return res;
  }

  async function undoMerge(projectId: string, batchId: string): Promise<MergeUndoResponse> {
    const res = await backend.invoke<MergeUndoResponse>("changes_merge_undo", {
      projectId,
      batchId,
    });
    if (res.status === "undone") {
      refresh(projectId);
    }
    return res;
  }

  return {
    subscribe,
    subscribeProjectEvents,
    getSnapshot,
    getWaitingForYouCount,
    refresh,
    loadMoreMerges,
    loadMoreBranches,
    loadOlderBranches,
    readDetail,
    readFiles,
    readDiff,
    readTicketChanges,
    readCommitDetail,
    readMergeQueue,
    executeMerge,
    undoMerge,
    linkTicket,
    assign,
    setVerdict,
    addDocumentNote,
    approveArchitecture,
    resolveChange,
    recordGateEvent,
    answerNeedsYou,
    answerDecision,
  };
}

export type ChangesStore = ReturnType<typeof createChangesStore>;

export function useProjectChanges(store: ChangesStore, projectId: string) {
  const subscribe = useCallback(
    (listener: () => void) => store.subscribe(projectId, listener),
    [store, projectId],
  );
  const read = useCallback(() => store.getSnapshot(projectId), [store, projectId]);
  const snapshot = useSyncExternalStore(subscribe, read, read);
  const refresh = useCallback(() => store.refresh(projectId), [store, projectId]);
  const loadMoreMerges = useCallback(() => store.loadMoreMerges(projectId), [store, projectId]);
  const loadMoreBranches = useCallback(() => store.loadMoreBranches(projectId), [store, projectId]);
  const loadOlderBranches = useCallback(
    (more = false) => store.loadOlderBranches(projectId, { more }),
    [store, projectId],
  );
  return { snapshot, refresh, loadMoreMerges, loadMoreBranches, loadOlderBranches };
}

export function useTicketChanges(
  store: ChangesStore | null | undefined,
  itemId: string,
  projectId: string | null,
) {
  const [changes, setChanges] = useState<readonly ChangeSummary[] | null | undefined>(undefined);
  const [commits, setCommits] = useState<readonly TicketCommitRow[] | null | undefined>(undefined);
  const [commitsMore, setCommitsMore] = useState(false);
  const [incomplete, setIncomplete] = useState(false);
  const [resolvedProjectId, setResolvedProjectId] = useState<string | null>(projectId);
  const [loading, setLoading] = useState(() => Boolean(store && itemId));
  const [failed, setFailed] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);
  const loadRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    setResolvedProjectId(projectId);
  }, [projectId]);

  useEffect(() => {
    setChanges(undefined);
    setCommits(undefined);
    setCommitsMore(false);
    setIncomplete(false);
    setFailed(false);
    setLoading(Boolean(store && itemId));
  }, [store, itemId]);

  useEffect(() => {
    if (!store || !itemId) {
      loadRef.current = null;
      return;
    }
    let alive = true;
    let inFlight = false;
    let queued = false;
    setLoading(true);

    const load = () => {
      if (inFlight) {
        queued = true;
        return;
      }
      inFlight = true;
      void store
        .readTicketChanges(itemId)
        .then((res) => {
          if (!alive) return;
          setChanges(res.changes);
          setCommits(res.commits === undefined ? (res.changes === null ? null : []) : res.commits);
          setCommitsMore(Boolean(res.commitsMore));
          setIncomplete(Boolean(res.incomplete));
          if (res.projectId) setResolvedProjectId(res.projectId);
          setFailed(false);
          setLoading(false);
        })
        .catch(() => {
          if (!alive) return;
          setFailed(true);
          setLoading(false);
        })
        .finally(() => {
          if (!alive) return;
          inFlight = false;
          if (queued) {
            queued = false;
            load();
          }
        });
    };

    loadRef.current = load;
    load();
    return () => {
      alive = false;
      if (loadRef.current === load) loadRef.current = null;
    };
  }, [store, itemId, reloadTick]);

  const watchProjectId = projectId || resolvedProjectId;
  useEffect(() => {
    if (!store || !watchProjectId) return;
    return store.subscribeProjectEvents(watchProjectId, () => {
      loadRef.current?.();
    });
  }, [store, watchProjectId]);

  const reload = useCallback(() => {
    setFailed(false);
    setReloadTick((n) => n + 1);
  }, []);

  return { changes, commits, commitsMore, incomplete, projectId: resolvedProjectId, loading, failed, reload };
}

export function useChangeDetailTarget(
  store: ChangesStore,
  projectId: string,
  repoId: string,
  target: { oid?: string | null; branch?: string | null } | null,
) {
  const oid = target?.oid ?? null;
  const branch = target?.branch ?? null;
  const targetKey =
    projectId && repoId && (oid || branch) ? `${projectId}|${repoId}|${oid ?? ""}|${branch ?? ""}` : null;
  const [reloadTick, setReloadTick] = useState(0);
  const [state, setState] = useState<{
    key: string | null;
    detail: ChangeDetail | null;
    loading: boolean;
    loadingFiles: boolean;
    loadingMoreFiles: boolean;
    error: string | null;
    filesError: string | null;
  }>({
    key: null,
    detail: null,
    loading: false,
    loadingFiles: false,
    loadingMoreFiles: false,
    error: null,
    filesError: null,
  });

  const retryFilesRef = useRef<(() => void) | null>(null);
  const loadMoreFilesRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (!targetKey) {
      retryFilesRef.current = null;
      loadMoreFilesRef.current = null;
      setState({
        key: null,
        detail: null,
        loading: false,
        loadingFiles: false,
        loadingMoreFiles: false,
        error: null,
        filesError: null,
      });
      return;
    }
    let alive = true;
    let inFlight = false;
    let pending = false;
    let runSeq = 0;
    let mismatchRetries = 0;

    const loadChangeFiles = (baseDetail: ChangeDetail, seq: number) => {
      if (!alive || seq !== runSeq) return;
      setState((prev) =>
        prev.key === targetKey ? { ...prev, loadingFiles: true, filesError: null } : prev,
      );
      void store
        .readFiles(projectId, repoId, {
          oid,
          branch,
          baseOid: baseDetail.baseOid,
          headOid: baseDetail.headOid,
        })
        .then((filesRes) => {
          if (!alive || seq !== runSeq) return;
          const sameBase = (filesRes.baseOid ?? null) === (baseDetail.baseOid ?? null);
          if (
            filesRes.filesLoaded === false ||
            filesRes.changeKey !== baseDetail.changeKey ||
            filesRes.headOid !== baseDetail.headOid ||
            !sameBase
          ) {
            // A commit or base shift arrived between detail and files reads: re-read cleanly and never mix states.
            if (mismatchRetries < 2) {
              mismatchRetries += 1;
              runRead();
            } else {
              setState((prev) =>
                prev.key === targetKey
                  ? {
                      ...prev,
                      loadingFiles: false,
                      filesError: "This change moved while reading. Try again.",
                    }
                  : prev,
              );
            }
            return;
          }
          mismatchRetries = 0;
          setState((prev) => {
            if (prev.key !== targetKey || !prev.detail) return prev;
            if (
              prev.detail.changeKey !== filesRes.changeKey ||
              prev.detail.headOid !== filesRes.headOid ||
              (prev.detail.baseOid ?? null) !== (filesRes.baseOid ?? null)
            ) {
              return prev;
            }
            return {
              ...prev,
              detail: {
                ...prev.detail,
                filesLoaded: true,
                files: filesRes.files,
                filesCount: filesRes.filesCount,
                filesTruncated: filesRes.filesTruncated,
                filesNextCursor: filesRes.nextCursor ?? null,
                additions: filesRes.additions,
                deletions: filesRes.deletions,
                children: filesRes.children,
                passPlan: filesRes.passPlan,
                passPlanError: filesRes.passPlanError ?? null,
              },
              loadingFiles: false,
              filesError: null,
            };
          });
        })
        .catch((err) => {
          if (!alive || seq !== runSeq) return;
          const message =
            err instanceof Error && err.message ? err.message : "Could not read code changes.";
          setState((prev) =>
            prev.key === targetKey
              ? { ...prev, loadingFiles: false, filesError: message }
              : prev,
          );
        });
    };

    const runRead = () => {
      if (!alive) return;
      if (inFlight) {
        pending = true;
        return;
      }
      inFlight = true;
      const seq = ++runSeq;
      setState((prev) =>
        prev.key === targetKey
          ? { ...prev, loading: true, error: null }
          : {
              key: targetKey,
              detail: null,
              loading: true,
              loadingFiles: false,
              loadingMoreFiles: false,
              error: null,
              filesError: null,
            },
      );
      void store
        .readDetail(projectId, repoId, { oid, branch, watch: true, includeFiles: false })
        .then((loaded) => {
          if (!alive || seq !== runSeq) return;
          const needsFilesRead = loaded.filesLoaded === false;
          setState((prev) => {
            const sameRevision =
              prev.key === targetKey &&
              prev.detail &&
              prev.detail.changeKey === loaded.changeKey &&
              prev.detail.headOid === loaded.headOid &&
              (prev.detail.baseOid ?? null) === (loaded.baseOid ?? null) &&
              prev.detail.files.length > 0;
            // On a same-revision refresh, keep displayed files so the list never flashes empty,
            // while keeping filesLoaded=false and passPlan=null until the fresh files read settles.
            const mergedDetail: ChangeDetail =
              needsFilesRead && sameRevision && prev.detail
                ? {
                    ...loaded,
                    filesLoaded: false,
                    files: prev.detail.files,
                    filesCount: prev.detail.filesCount,
                    filesTruncated: prev.detail.filesTruncated,
                    filesNextCursor: prev.detail.filesNextCursor ?? null,
                    additions: prev.detail.additions,
                    deletions: prev.detail.deletions,
                    children: prev.detail.children,
                    passPlan: null,
                    passPlanError: null,
                  }
                : loaded;
            return {
              key: targetKey,
              detail: mergedDetail,
              loading: false,
              loadingFiles: needsFilesRead,
              loadingMoreFiles: false,
              error: null,
              filesError: null,
            };
          });
          if (needsFilesRead) {
            retryFilesRef.current = () => loadChangeFiles(loaded, seq);
            loadChangeFiles(loaded, seq);
          } else {
            retryFilesRef.current = null;
          }
        })
        .catch((err) => {
          if (!alive || seq !== runSeq) return;
          const message =
            err instanceof Error && err.message ? err.message : "Could not read change details.";
          setState((prev) =>
            prev.key === targetKey && prev.detail
              ? { ...prev, loading: false, error: message }
              : {
                  key: targetKey,
                  detail: null,
                  loading: false,
                  loadingFiles: false,
                  loadingMoreFiles: false,
                  error: message,
                  filesError: null,
                },
          );
        })
        .finally(() => {
          inFlight = false;
          if (alive && pending) {
            pending = false;
            runRead();
          }
        });
    };

    loadMoreFilesRef.current = () => {
      setState((prev) => {
        if (
          prev.key !== targetKey ||
          !prev.detail ||
          !prev.detail.filesNextCursor ||
          prev.loadingMoreFiles
        ) {
          return prev;
        }
        const expectedKey = prev.detail.changeKey;
        const expectedBase = prev.detail.baseOid ?? null;
        const expectedHead = prev.detail.headOid;
        const cursor = prev.detail.filesNextCursor;
        const seq = runSeq;
        void store
          .readFiles(projectId, repoId, {
            oid,
            branch,
            baseOid: expectedBase,
            headOid: expectedHead,
            cursor,
          })
          .then((more) => {
            if (!alive || seq !== runSeq) return;
            if (
              more.filesLoaded === false ||
              more.changeKey !== expectedKey ||
              more.headOid !== expectedHead ||
              (more.baseOid ?? null) !== expectedBase
            ) {
              runRead();
              return;
            }
            setState((cur) => {
              if (cur.key !== targetKey || !cur.detail) return cur;
              const seen = new Set(cur.detail.files.map((f) => f.path));
              const appended = [
                ...cur.detail.files,
                ...more.files.filter((f) => !seen.has(f.path)),
              ];
              return {
                ...cur,
                detail: {
                  ...cur.detail,
                  files: appended,
                  filesCount: more.filesCount,
                  filesTruncated: more.filesTruncated,
                  filesNextCursor: more.nextCursor ?? null,
                },
                loadingMoreFiles: false,
              };
            });
          })
          .catch(() => {
            if (!alive) return;
            setState((cur) =>
              cur.key === targetKey ? { ...cur, loadingMoreFiles: false } : cur,
            );
          });
        return { ...prev, loadingMoreFiles: true };
      });
    };

    runRead();
    const unsub = store.subscribeProjectEvents(projectId, runRead);
    return () => {
      alive = false;
      retryFilesRef.current = null;
      loadMoreFilesRef.current = null;
      unsub();
    };
  }, [store, projectId, repoId, oid, branch, targetKey, reloadTick]);

  const reload = useCallback(() => setReloadTick((n) => n + 1), []);
  const retryFiles = useCallback(() => {
    if (retryFilesRef.current) retryFilesRef.current();
    else setReloadTick((n) => n + 1);
  }, []);
  const loadMoreFiles = useCallback(() => {
    loadMoreFilesRef.current?.();
  }, []);
  const matches = state.key === targetKey;
  return {
    detail: matches ? state.detail : null,
    loading: matches ? state.loading : Boolean(targetKey),
    loadingFiles: matches ? state.loadingFiles : false,
    loadingMoreFiles: matches ? state.loadingMoreFiles : false,
    error: matches ? state.error : null,
    filesError: matches ? state.filesError : null,
    reload,
    retryFiles,
    loadMoreFiles,
  };
}

export function useChangeDetail(
  store: ChangesStore,
  projectId: string,
  change: ChangeSummary | null,
) {
  const repoId = change?.repoId ?? "";
  const isBranch = change?.kind === "branch" && Boolean(change.branch);
  const oid = change && !isBranch ? change.oid : null;
  const branch = change && isBranch ? change.branch : null;
  return useChangeDetailTarget(
    store,
    projectId,
    repoId,
    change ? { oid, branch } : null,
  );
}

export function useChangeDiff(
  store: ChangesStore,
  projectId: string,
  repoId: string,
  target: {
    oid?: string | null;
    branch?: string | null;
    baseOid?: string | null;
    headOid?: string | null;
  } | null,
  enabled: boolean,
) {
  const oid = target?.oid ?? null;
  const branch = target?.branch ?? null;
  const baseOid = target?.baseOid;
  const headOid = target?.headOid ?? null;
  const effectiveOid = headOid ?? oid;
  const changeIdentity =
    enabled && projectId && repoId && (oid || branch)
      ? `${projectId}|${repoId}|${oid ?? ""}|${branch ?? ""}`
      : null;
  // For a branch, wait until the detail has supplied headOid so the cache is always pinned to a commit.
  const readyToRead = Boolean(changeIdentity && (branch ? effectiveOid : true));
  const revisionKey = readyToRead
    ? `${changeIdentity}|${baseOid === undefined ? "" : (baseOid ?? "root")}|${effectiveOid ?? ""}`
    : null;

  const [state, setState] = useState<{
    identity: string | null;
    revision: string | null;
    diff: ChangeDiffResponse | null;
    extraFiles: ReadonlyMap<string, FileDiff>;
    loading: boolean;
    loadingPath: string | null;
    error: string | null;
  }>({
    identity: null,
    revision: null,
    diff: null,
    extraFiles: new Map(),
    loading: false,
    loadingPath: null,
    error: null,
  });

  useEffect(() => {
    if (!changeIdentity) {
      setState({
        identity: null,
        revision: null,
        diff: null,
        extraFiles: new Map(),
        loading: false,
        loadingPath: null,
        error: null,
      });
      return;
    }
    if (!revisionKey) {
      setState((prev) =>
        prev.identity === changeIdentity
          ? { ...prev, loading: true }
          : {
              identity: changeIdentity,
              revision: null,
              diff: null,
              extraFiles: new Map(),
              loading: true,
              loadingPath: null,
              error: null,
            },
      );
      return;
    }
    let alive = true;
    setState((prev) =>
      prev.identity === changeIdentity
        ? { ...prev, loading: true, error: null }
        : {
            identity: changeIdentity,
            revision: revisionKey,
            diff: null,
            extraFiles: new Map(),
            loading: true,
            loadingPath: null,
            error: null,
          },
    );
    void store
      .readDiff(projectId, repoId, { oid, branch, baseOid, headOid: effectiveOid })
      .then((loaded) => {
        if (!alive) return;
        setState((prev) =>
          prev.revision === revisionKey
            ? { ...prev, identity: changeIdentity, revision: revisionKey, diff: loaded, loading: false, error: null }
            : {
                identity: changeIdentity,
                revision: revisionKey,
                diff: loaded,
                extraFiles: new Map(),
                loading: false,
                loadingPath: null,
                error: null,
              },
        );
      })
      .catch((err) => {
        if (!alive) return;
        const message = err instanceof Error && err.message ? err.message : "Could not read diff.";
        setState((prev) =>
          prev.identity === changeIdentity && prev.diff
            ? { ...prev, loading: false, error: message }
            : {
                identity: changeIdentity,
                revision: revisionKey,
                diff: null,
                extraFiles: new Map(),
                loading: false,
                loadingPath: null,
                error: message,
              },
        );
      });
    return () => {
      alive = false;
    };
  }, [store, projectId, repoId, oid, branch, baseOid, effectiveOid, changeIdentity, revisionKey]);

  const loadFile = useCallback(
    async (path: string) => {
      if (!revisionKey || !projectId || !repoId || (!oid && !branch)) return;
      setState((prev) => (prev.revision === revisionKey ? { ...prev, loadingPath: path } : prev));
      try {
        const res = await store.readDiff(projectId, repoId, {
          oid,
          branch,
          baseOid,
          headOid: effectiveOid,
          path,
        });
        const file = res.files[0];
        if (file) {
          setState((prev) => {
            if (prev.revision !== revisionKey) return prev;
            const nextExtra = new Map(prev.extraFiles);
            nextExtra.set(file.path, file);
            return { ...prev, extraFiles: nextExtra };
          });
        }
      } finally {
        setState((prev) =>
          prev.revision === revisionKey && prev.loadingPath === path
            ? { ...prev, loadingPath: null }
            : prev,
        );
      }
    },
    [store, projectId, repoId, oid, branch, baseOid, effectiveOid, revisionKey],
  );

  const matches = state.identity === changeIdentity;
  return {
    diff: matches ? state.diff : null,
    extraFiles: matches ? state.extraFiles : new Map<string, FileDiff>(),
    loading: matches ? state.loading : Boolean(changeIdentity),
    loadingPath: matches ? state.loadingPath : null,
    error: matches ? state.error : null,
    loadFile,
  };
}
