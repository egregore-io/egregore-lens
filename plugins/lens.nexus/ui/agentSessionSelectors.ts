/**
 * Shared per-kind selectors and React hooks over Lens's existing stores.
 *
 * Reusable across the chat header card, agent brief, and agent page.
 * Reads UP from each existing store by chat/agent identity — never keeps a
 * second store of facts, never pushes component props down into a store,
 * never polls or uses timers, and returns pure serializable data (no functions).
 *
 * Existing stores read here (the single per-kind seams replaced when the
 * local Nexus -> Lens bridge lands):
 *   - Agents & runtimes: `ui.store` (NexusStore) + `useRuntimeSnapshot` (runtimeWatchHub)
 *   - Attention:         `laneAttention` (subscribeLaneAttention / laneAttentionOf)
 *   - Chat files:        `ui.sessionStream` (live stream artifacts)
 *   - Chat inbox:        `ui.sessionStream` + `ui.inbox` (LaneInboxReads) via `laneInbox.ts`
 *   - Agent tickets:     Action Board `actionItems` (useBundledBoardIntegration)
 *   - Local shell:       layout port (`isShellTabOpen`) + `localShellsAvailable`
 */

import { describeHarnessNotice, describeSystemNotice } from "./chatRowEvents";
import type { BridgeOpenQuestion } from "./bridgeAgents";
import { parseInjectedSystemNotice } from "./injectedSystemNotice";
import { withoutLookedAt } from "@/lib/lookedAt";
import { unwrapPastedContent } from "./pastedContent";
import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import {
  actionColumnOf,
  isOpen as isActionItemOpen,
  itemKind as actionItemKind,
  useActionColumnScopes,
} from "@/stores/actionColumns";
import { useBundledBoardIntegration } from "@/ui/features/projects/bundledBoard";
import { useChatOperatorShellState } from "@/ui/scaffolds/shell/operatorSessionSelection";
import { resolveAgentActivity } from "./agentActivity";
import type {
  AgentAccountSummaryFact,
  AgentAccountWindowFact,
  AgentAutoApproveMode,
  AgentChatTarget,
  AgentContextFact,
  AgentGrantsSummaryFact,
  AgentHelperFact,
  AgentModelControlFact,
  AgentSessionFact,
  AgentSessionMetadataFact,
  AgentSessionStatusTone,
  AgentTicketFact,
  AgentTicketsFact,
  AgentTimelineEventFact,
  AgentWaitingItemFact,
  ChatFileAction,
  ChatFileFact,
  ChatInboxFact,
  ChatShellFact,
} from "./agentSessionFacts";
import { isOperatorStoppedRuntime } from "./agentLifecycle";
import { grantsView, type AgentLibrary } from "./agentProfileModel";
import { resolveBriefLiveFacts } from "./briefLiveFacts";
import { deriveContextFullness } from "./chatHeaderCardModel";
import { compactSupport } from "./composerCompact";
import {
  isNexusDeliveryQueuedInHarness,
} from "./deliveryStatus";
import { findExactRuntimeForMember } from "./components/CompactingStrip";
import { useAgentAutoApprove, type AutoApproveScope } from "./components/AgentAutoApprove";
import type { LaneHookRequest } from "./hookRequests";
import {
  agentAttentionEndpoint,
  laneAttentionOf,
  subscribeLaneAttention,
  type LaneAttention,
} from "./laneAttention";
import {
  inboxItemsFromStreamRows,
  summarizeLaneInbox,
  type InboxReads,
} from "./laneInbox";
import { latestArtifactsFromStream } from "./liveArtifacts";
import type { McpGrantEffectiveResponse, AgentToolRequirementsResponse } from "./mcpGrantsApi";
import {
  harnessKind,
  harnessLabel,
  isLivePresence,
  isRemoteMember,
  offersAgentTerminal,
  remoteNodeOf,
  resolveAgentLiveSubagents,
  type NexusMember,
  type NexusRuntime,
} from "./model";
import type { AccountView } from "./nexusManagerApi";
import { readCachedRuntimeSnapshot, viewerCacheKey } from "./nexusStatusCache";
import type { NexusUi } from "./runtime";
import { EMPTY_SESSION_MODEL_SNAPSHOT, type SessionModelSnapshot } from "./sessionModelState";
import type { NexusSessionStreamState, NexusStreamRow } from "./sessionStreamStore";
import { avatarForMember, type NexusSnapshot } from "./store";
import { useRuntimeSnapshot } from "./useRuntimeSnapshot";
import type { RoleAgentConfigReadResult } from "@/stores/roles";

const NOOP_UNSUB = () => {};
const RETURN_NULL = () => null;
const RETURN_UNDEFINED = () => undefined;

const TICKET_PRIORITY: Record<string, number> = {
  active: 0,
  waiting: 1,
  review: 2,
  not_started: 3,
  done: 4,
  dropped: 4,
};

type TicketHydrationState = "idle" | "loading" | "failed" | "loaded";
type TicketHydrationEntry = {
  state: TicketHydrationState;
  listeners: Set<() => void>;
};

/** Source-level hydration status shared across every consumer reading the same
 * Action Board items source. Never claims ready before rows exist; a failed
 * read may be retried on a subsequent mount/open. */
const ticketHydrationBySource = new WeakMap<object, TicketHydrationEntry>();

function getTicketHydrationEntry(source: object): TicketHydrationEntry {
  let entry = ticketHydrationBySource.get(source);
  if (!entry) {
    entry = { state: "idle", listeners: new Set() };
    ticketHydrationBySource.set(source, entry);
  }
  return entry;
}

function notifyTicketHydration(entry: TicketHydrationEntry): void {
  for (const listener of [...entry.listeners]) listener();
}

function subscribeTicketHydration(
  source: object | undefined,
  listener: () => void,
): () => void {
  if (!source) return NOOP_UNSUB;
  const entry = getTicketHydrationEntry(source);
  entry.listeners.add(listener);
  return () => {
    entry.listeners.delete(listener);
  };
}

function readTicketHydrationState(
  source: object | undefined,
): TicketHydrationState {
  if (!source) return "idle";
  return getTicketHydrationEntry(source).state;
}

function ensureTicketHydration(source: {
  getSnapshot(): readonly unknown[] | undefined;
  refresh(): Promise<unknown>;
}): void {
  if (source.getSnapshot() !== undefined) return;
  const entry = getTicketHydrationEntry(source);
  if (entry.state === "loading") return;
  if (entry.state === "loaded") return;
  entry.state = "loading";
  notifyTicketHydration(entry);
  void source.refresh().then(
    () => {
      entry.state = "loaded";
      notifyTicketHydration(entry);
    },
    () => {
      entry.state = "failed";
      notifyTicketHydration(entry);
    },
  );
}

function normalizedNode(node: string | null | undefined): string | null {
  const trimmed = node?.trim().toLowerCase();
  return trimmed ? trimmed : null;
}

function mapFileAction(sub: string | undefined): ChatFileAction {
  if (sub === "write") return "created";
  if (sub === "edit") return "edited";
  return "read";
}

function mapStatus(
  member: NexusMember | null,
  offline: boolean,
  attention: LaneAttention | null,
): Readonly<{ tone: AgentSessionStatusTone; label: string; signInRequired: boolean }> {
  const { laneState } = resolveAgentActivity({
    member,
    attention,
    gatewayOffline: offline,
  });
  switch (laneState.id) {
    case "working":
    case "working_background":
      return { tone: "working", label: "Working", signInRequired: false };
    case "waiting":
      return { tone: "waiting", label: "Waits for you", signInRequired: false };
    case "held":
      return { tone: "waiting", label: "Paused", signInRequired: false };
    case "sign_in":
      return { tone: "sign_in", label: "Sign in required", signInRequired: true };
    case "offline":
    case "unreachable":
      return { tone: "offline", label: "Not reachable", signInRequired: false };
    case "idle":
      return { tone: "idle", label: "Quiet", signInRequired: false };
    default:
      return {
        tone: offline ? "offline" : "unknown",
        label: offline ? "Offline" : "Status unknown",
        signInRequired: false,
      };
  }
}

/* ---------- Pure selectors over existing stores ---------- */

export function selectAgentMember(
  snapshot: NexusSnapshot | null,
  target: AgentChatTarget,
): NexusMember | null {
  if (!snapshot?.members?.length) return null;
  const targetNode = normalizedNode(target.node);
  const targetAgentId = target.agentId?.trim() || null;
  const targetSessionId = target.sessionId?.trim() || null;
  const targetName = target.name?.trim() || null;

  const sameNode = (member: NexusMember) =>
    normalizedNode(remoteNodeOf(member)) === targetNode;

  // When any durable ID is given, match strictly by ID — never fall back to
  // name, which could bind a vanished agent's chat to another agent with the
  // same name. Match by name only when no ID is given at all.
  if (targetAgentId || targetSessionId) {
    if (targetAgentId && targetSessionId) {
      return (
        snapshot.members.find(
          (member) =>
            member.agentId === targetAgentId &&
            member.sessionId === targetSessionId &&
            sameNode(member),
        ) ?? null
      );
    }
    if (targetSessionId) {
      return (
        snapshot.members.find(
          (member) => member.sessionId === targetSessionId && sameNode(member),
        ) ?? null
      );
    }
    return (
      snapshot.members.find(
        (member) => member.agentId === targetAgentId && sameNode(member),
      ) ?? null
    );
  }
  if (targetName) {
    return (
      snapshot.members.find(
        (member) => member.name === targetName && sameNode(member),
      ) ?? null
    );
  }
  return null;
}

export function selectAgentRuntime(
  snapshot: NexusSnapshot | null,
  target: AgentChatTarget,
  member: NexusMember | null,
): NexusRuntime | null {
  if (!snapshot?.runtimes?.length || snapshot.gatewayOffline) return null;
  const agentId = member?.agentId ?? target.agentId ?? null;
  const sessionId = member?.sessionId ?? target.sessionId ?? "";
  if (!sessionId) return null;
  const node = normalizedNode(target.node ?? remoteNodeOf(member));
  const remote = Boolean(node || isRemoteMember(member));
  return findExactRuntimeForMember(snapshot.runtimes, {
    agentId,
    sessionId,
    name: member?.name ?? target.name ?? "",
    remote,
    node,
  });
}

export function selectAgentSession(
  snapshot: NexusSnapshot | null,
  target: AgentChatTarget,
  attention: LaneAttention | null,
): AgentSessionFact {
  const offline = Boolean(snapshot?.gatewayOffline || snapshot?.status?.connected === false);
  const member = selectAgentMember(snapshot, target);
  const node = normalizedNode(target.node ?? remoteNodeOf(member));
  const remote = Boolean(node || isRemoteMember(member));
  const name = member?.name ?? target.name?.trim() ?? "Session";
  const avatarSeed =
    member && snapshot?.avatars
      ? avatarForMember(member, snapshot.avatars).seed
      : name;
  const statusInfo = mapStatus(member, offline, attention);
  const rawHarness = member?.agent?.trim();
  const harness = rawHarness && rawHarness !== "human" ? harnessLabel(rawHarness) : null;
  const agentId = member?.agentId ?? target.agentId ?? null;
  const sessionId = member?.sessionId ?? target.sessionId ?? null;
  const gatewayUrl = snapshot?.status?.gatewayUrl ?? target.gatewayUrl ?? null;

  return {
    agentId,
    sessionId,
    node,
    name,
    avatarSeed,
    harness,
    currentWork: member?.currentWork ?? null,
    remote,
    offline,
    status: {
      tone: statusInfo.tone,
      label: statusInfo.label,
      workingSince: null,
    },
    signInRequired: statusInfo.signInRequired,
    canOpenProfile: Boolean(agentId && gatewayUrl),
  };
}

/** How far the agent's own report can be trusted; absent while nothing watches it. */
export type AgentRuntimeWatch = Pick<
  Parameters<typeof resolveAgentLiveSubagents>[0],
  "runtimePhase" | "runtimeAwaitingRecovery"
>;

export function selectAgentHelpers(
  member: NexusMember | null,
  runtime: NexusRuntime | null,
  offline: boolean,
  watch?: AgentRuntimeWatch,
): readonly AgentHelperFact[] {
  if (offline) return [];
  // The roster may still name helpers after the agent's own report has become unavailable.
  return resolveAgentLiveSubagents({ runtime, ...watch, fleetRuntime: runtime, member }).map((subagent) => ({
    id: subagent.id,
    name: subagent.who,
    task: subagent.task,
    model: subagent.model,
    startedAt: subagent.startedAt,
  }));
}

export function selectAgentContext(
  runtime: NexusRuntime | null,
  offline: boolean,
): AgentContextFact {
  return deriveContextFullness(runtime, offline);
}

export function selectChatFiles(
  rows: ReadonlyMap<string, NexusStreamRow>,
  remote: boolean,
): readonly ChatFileFact[] {
  if (remote) return [];
  return latestArtifactsFromStream(Array.from(rows.values()), () => {})
    .map((item) => ({
      id: item.id,
      name: item.name,
      path: item.actions.revealPath ?? item.name,
      action: mapFileAction(item.sub),
      createdAt: item.createdAt,
    }))
    .reverse();
}

export function selectChatInbox(
  rows: ReadonlyMap<string, NexusStreamRow>,
  reads: InboxReads | null,
  laneKey: string,
): ChatInboxFact {
  const items = inboxItemsFromStreamRows(rows, laneKey);
  const summary = summarizeLaneInbox(items, reads);
  return {
    known: summary.known || summary.count > 0,
    count: summary.count,
    unreadCount: summary.unreadCount,
    preview: summary.preview,
  };
}

export function selectChatShell(options: {
  offered: boolean;
  open: boolean;
  waiting: boolean;
}): ChatShellFact {
  return {
    offered: options.offered,
    open: options.open,
    waiting: options.waiting,
  };
}

/* ---------- Shared hooks over existing stores ---------- */

function useNexusSnapshot(ui: NexusUi): NexusSnapshot | null {
  const subscribe = useCallback(
    (listener: () => void) =>
      typeof ui.store?.subscribe === "function" ? ui.store.subscribe(listener) : NOOP_UNSUB,
    [ui],
  );
  const getSnapshot = useCallback(
    () => (typeof ui.store?.getSnapshot === "function" ? ui.store.getSnapshot() : null),
    [ui],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useAgentMemberAndRuntime(
  ui: NexusUi,
  target: AgentChatTarget,
): Readonly<{
  snapshot: NexusSnapshot | null;
  member: NexusMember | null;
  runtime: NexusRuntime | null;
  offline: boolean;
  attention: LaneAttention | null;
  watch: AgentRuntimeWatch | undefined;
}> {
  const snapshot = useNexusSnapshot(ui);
  const offline = Boolean(snapshot?.gatewayOffline || snapshot?.status?.connected === false);
  const member = useMemo(
    () => selectAgentMember(snapshot, target),
    [snapshot, target.agentId, target.sessionId, target.node, target.name],
  );

  const gatewayUrl =
    snapshot?.status?.connected
      ? snapshot.status.gatewayUrl
      : (target.gatewayUrl ?? null);
  const agentId = member?.agentId ?? target.agentId ?? null;
  const sessionId = member?.sessionId ?? target.sessionId ?? null;
  const node = normalizedNode(target.node ?? remoteNodeOf(member));
  const remote = Boolean(node || isRemoteMember(member));
  const viewerKey = snapshot?.status ? viewerCacheKey(snapshot.status) : undefined;

  const watchBinding = useMemo(
    () =>
      !remote && gatewayUrl && agentId && sessionId && ui.ctx?.events
        ? { gatewayUrl, agentId, runtimeId: sessionId }
        : undefined,
    [remote, gatewayUrl, agentId, sessionId, ui.ctx?.events],
  );
  const watched = useRuntimeSnapshot(
    ui.ctx,
    watchBinding,
    snapshot?.sourceEpoch,
    viewerKey,
  );

  const cachedRuntime = useMemo(() => {
    if (
      !watchBinding ||
      viewerKey === undefined ||
      watched?.phase !== "awaitingSnapshot"
    ) {
      return null;
    }
    return (
      readCachedRuntimeSnapshot(
        watchBinding.gatewayUrl,
        watchBinding.agentId,
        watchBinding.runtimeId,
        viewerKey,
      )?.runtime ?? null
    );
  }, [watchBinding, viewerKey, watched?.phase]);

  const fleetRuntime = useMemo(
    () => selectAgentRuntime(snapshot, target, member),
    [snapshot, member, target.agentId, target.sessionId, target.node, target.name],
  );

  const runtime = watched
    ? watched.phase === "ready"
      ? (watched.runtime ?? fleetRuntime)
      : watched.phase === "awaitingSnapshot"
        ? (cachedRuntime ?? fleetRuntime)
        : null
    : fleetRuntime;

  const endpointId = useMemo(
    () =>
      agentAttentionEndpoint(gatewayUrl, {
        agentId,
        sessionId,
        node,
      }),
    [gatewayUrl, agentId, sessionId, node],
  );
  const readAttention = useCallback(
    () => laneAttentionOf(endpointId),
    [endpointId],
  );
  const attention = useSyncExternalStore(
    subscribeLaneAttention,
    readAttention,
    RETURN_NULL,
  );

  const runtimePhase = watched?.phase;
  const runtimeAwaitingRecovery = watched?.awaitingRecovery;
  const watch = useMemo<AgentRuntimeWatch | undefined>(
    () => (runtimePhase ? { runtimePhase, runtimeAwaitingRecovery } : undefined),
    [runtimePhase, runtimeAwaitingRecovery],
  );

  return { snapshot, member, runtime, offline, attention, watch };
}

export function useAgentSessionFact(
  ui: NexusUi,
  target: AgentChatTarget,
): AgentSessionFact {
  const { snapshot, attention } = useAgentMemberAndRuntime(ui, target);
  return useMemo(
    () => selectAgentSession(snapshot, target, attention),
    [
      snapshot,
      attention,
      target.laneKey,
      target.agentId,
      target.sessionId,
      target.node,
      target.name,
      target.gatewayUrl,
    ],
  );
}

export function useAgentContextFact(
  ui: NexusUi,
  target: AgentChatTarget,
): AgentContextFact {
  const { runtime, offline } = useAgentMemberAndRuntime(ui, target);
  return useMemo(() => selectAgentContext(runtime, offline), [runtime, offline]);
}

export function useAgentHelpersFact(
  ui: NexusUi,
  target: AgentChatTarget,
): readonly AgentHelperFact[] {
  const { member, runtime, offline, watch } = useAgentMemberAndRuntime(ui, target);
  return useMemo(
    () => selectAgentHelpers(member, runtime, offline, watch),
    [member, runtime, offline, watch],
  );
}

export function useChatFilesFact(
  ui: NexusUi,
  laneKey: string,
  remote: boolean,
): readonly ChatFileFact[] {
  const stream = ui.sessionStream;
  const subscribe = useCallback(
    (listener: () => void) =>
      typeof stream?.subscribeLane === "function"
        ? stream.subscribeLane(laneKey, listener)
        : typeof stream?.subscribe === "function"
          ? stream.subscribe(listener)
          : NOOP_UNSUB,
    [stream, laneKey],
  );
  const readRevision = useCallback(
    () => stream?.getArtifactRevision?.(laneKey) ?? stream?.getSnapshot(laneKey).revision ?? 0,
    [stream, laneKey],
  );
  const revision = useSyncExternalStore(subscribe, readRevision, () => 0);
  return useMemo(() => {
    if (!stream || remote) return [];
    return selectChatFiles(stream.getSnapshot(laneKey).rows, remote);
  }, [stream, laneKey, remote, revision]);
}

export function useChatInboxFact(
  ui: NexusUi,
  target: AgentChatTarget,
): ChatInboxFact {
  const stream = ui.sessionStream;
  const inbox = ui.inbox;

  const subscribeStream = useCallback(
    (listener: () => void) =>
      typeof stream?.subscribeLane === "function"
        ? stream.subscribeLane(target.laneKey, listener)
        : typeof stream?.subscribe === "function"
          ? stream.subscribe(listener)
          : NOOP_UNSUB,
    [stream, target.laneKey],
  );
  const readInboxRevision = useCallback(
    () =>
      stream?.getInboxRevision?.(target.laneKey) ??
      stream?.getSnapshot(target.laneKey).revision ??
      0,
    [stream, target.laneKey],
  );
  const inboxRevision = useSyncExternalStore(subscribeStream, readInboxRevision, () => 0);

  const subscribeReads = useCallback(
    (listener: () => void) =>
      typeof inbox?.subscribe === "function" ? inbox.subscribe(listener) : NOOP_UNSUB,
    [inbox],
  );
  const agentId = target.agentId?.trim() || null;
  const sessionId = target.sessionId?.trim() || null;
  const readInboxReads = useCallback(
    () => (inbox && agentId && sessionId ? inbox.get(agentId, sessionId) : null),
    [inbox, agentId, sessionId],
  );
  const reads = useSyncExternalStore(subscribeReads, readInboxReads, RETURN_NULL);

  return useMemo(() => {
    if (!stream) {
      return { known: false, count: 0, unreadCount: 0, preview: null };
    }
    return selectChatInbox(stream.getSnapshot(target.laneKey).rows, reads, target.laneKey);
  }, [stream, target.laneKey, inboxRevision, reads]);
}

export function useAgentTicketsFact(
  agentId: string | null | undefined,
  remote: boolean,
): AgentTicketsFact {
  const board = useBundledBoardIntegration();
  const source = board?.actionItems;
  const scopedAgentId = !remote ? agentId?.trim() || undefined : undefined;

  const subscribe = useCallback(
    (listener: () => void) => (source ? source.subscribe(listener) : NOOP_UNSUB),
    [source],
  );
  const readRows = useCallback(
    () => (source ? source.getSnapshot() : undefined),
    [source],
  );
  const readStatus = useCallback(
    () => (source ? source.readStatus?.()?.state : undefined),
    [source],
  );

  const rows = useSyncExternalStore(subscribe, readRows, RETURN_UNDEFINED);
  const status = useSyncExternalStore(subscribe, readStatus, RETURN_UNDEFINED);
  const subscribeHydration = useCallback(
    (listener: () => void) => subscribeTicketHydration(source, listener),
    [source],
  );
  const readHydration = useCallback(
    () => readTicketHydrationState(source),
    [source],
  );
  const hydrationState = useSyncExternalStore(
    subscribeHydration,
    readHydration,
    () => "idle" as TicketHydrationState,
  );

  useEffect(() => {
    if (!source || !scopedAgentId) return;
    ensureTicketHydration(source);
  }, [source, scopedAgentId]);

  const assigned = useMemo(
    () =>
      scopedAgentId && rows
        ? rows.filter(
            (item) =>
              item.assignee?.id === scopedAgentId &&
              !item.idea &&
              item.archivedAt == null &&
              item.ref,
          )
        : [],
    [rows, scopedAgentId],
  );

  const projectScopes = useMemo(
    () => assigned.map((item) => item.egregoreProjectId),
    [assigned],
  );
  useActionColumnScopes(projectScopes, Boolean(source && scopedAgentId));

  return useMemo<AgentTicketsFact>(() => {
    if (!source) return { available: false };
    if (!scopedAgentId) return { available: true, status: "ready", items: [] };
    const items: AgentTicketFact[] = assigned
      .filter(isActionItemOpen)
      .sort(
        (left, right) =>
          (TICKET_PRIORITY[actionItemKind(left)] ?? 4) -
            (TICKET_PRIORITY[actionItemKind(right)] ?? 4) ||
          right.updatedAt - left.updatedAt,
      )
      .map((item) => ({
        id: item.id,
        ref: item.ref!,
        title: item.title,
        stage: actionColumnOf(item)?.name,
        active: actionItemKind(item) === "active",
      }));

    if (status === "stale" || hydrationState === "failed") {
      return { available: true, status: "unavailable", items };
    }
    if (rows === undefined) {
      if (hydrationState === "loaded") {
        return { available: true, status: "unavailable", items: [] };
      }
      return { available: true, status: "loading", items: [] };
    }
    return { available: true, status: "ready", items };
  }, [source, scopedAgentId, rows, assigned, status, hydrationState]);
}

export function useChatShellFact(
  target: AgentChatTarget,
  frameKey: string | null | undefined,
): ChatShellFact {
  const identity = useMemo(
    () =>
      target.gatewayUrl && target.agentId && target.sessionId
        ? {
            kind: "linked" as const,
            gatewayUrl: target.gatewayUrl,
            agentId: target.agentId,
            sessionId: target.sessionId,
            ...(target.node ? { node: target.node } : {}),
          }
        : undefined,
    [target.gatewayUrl, target.agentId, target.sessionId, target.node],
  );
  const state = useChatOperatorShellState(identity, frameKey);
  return useMemo(() => selectChatShell(state), [state]);
}

const EMPTY_HOOK_REQUESTS: readonly LaneHookRequest[] = [];
const TIMELINE_INPUT_ROLES = new Set(["operator", "user", "human"]);

function extractToolFilePath(args: string): string | null {
  if (!args) return null;
  try {
    const parsed = JSON.parse(args) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== "object") return null;
    for (const key of ["file_path", "filePath", "path"]) {
      const value = parsed[key];
      if (typeof value === "string" && value.trim()) return value.trim();
    }
  } catch {
    /* ignore non-JSON tool args */
  }
  return null;
}

const STEP_TEXT_KEYS = ["description", "toolSummary", "toolAction", "explanation"] as const;

function toolStepText(tool: NonNullable<NexusStreamRow["tool"]>): string | null {
  const action = classifyToolAction(tool.name);
  const filePath = action ? extractToolFilePath(tool.args) : null;
  if (filePath) {
    return `${action === "created" ? "Writes" : action === "edited" ? "Changes" : "Reads"} ${pathBasename(filePath)}`;
  }
  try {
    const parsed = JSON.parse(tool.args) as Record<string, unknown> | null;
    for (const key of STEP_TEXT_KEYS) {
      const value = parsed?.[key];
      const line = typeof value === "string" ? value.trim().split("\n")[0]!.trim() : "";
      if (line) return line;
    }
  } catch {
    /* arguments still arriving, or no JSON */
  }
  return null;
}

/**
 * What the agent does right now, in its own words: the newest step since the
 * last input that says what it is for. Null between turns.
 */
export function selectCurrentStep(rows: ReadonlyMap<string, NexusStreamRow>): string | null {
  let inputAt = -Infinity;
  let stepAt = -Infinity;
  let step: string | null = null;
  for (const row of rows.values()) {
    if (TIMELINE_INPUT_ROLES.has(row.role.toLowerCase()) && !row.tool) {
      if (row.when >= inputAt) inputAt = row.when;
    } else if (row.tool && row.when >= stepAt) {
      const text = toolStepText(row.tool);
      if (text) {
        stepAt = row.when;
        step = text;
      }
    }
  }
  return stepAt >= inputAt ? step : null;
}

/** The files of the conversation as far as it is loaded: each once, with the strongest thing done to it, newest first. */
export function selectConversationFiles(
  timeline: readonly AgentTimelineEventFact[],
): readonly ChatFileFact[] {
  const strength: Record<ChatFileAction, number> = { read: 0, edited: 1, created: 2 };
  const byPath = new Map<string, ChatFileFact>();
  for (const event of timeline) {
    if (event.kind !== "file" || !event.filePath || !event.fileAction) continue;
    const earlier = byPath.get(event.filePath);
    const action =
      earlier && strength[earlier.action] > strength[event.fileAction]
        ? earlier.action
        : event.fileAction;
    byPath.delete(event.filePath);
    byPath.set(event.filePath, {
      id: event.id,
      name: event.title,
      path: event.filePath,
      action,
      createdAt: event.when,
    });
  }
  return [...byPath.values()].reverse();
}

function classifyToolAction(name: string): ChatFileAction | null {
  const normalized = name.trim().toLowerCase().replace(/^.*[:./]/, "");
  if (normalized === "write" || normalized === "write_file" || normalized === "create_file" || normalized === "file_manager_write") {
    return "created";
  }
  if (normalized === "edit" || normalized === "edit_file" || normalized === "multi_edit" || normalized === "multiedit" || normalized === "apply_patch" || normalized === "file_manager_edit") {
    return "edited";
  }
  if (normalized === "read" || normalized === "read_file" || normalized === "view_image" || normalized === "file_manager_read") {
    return "read";
  }
  return null;
}

function pathBasename(filePath: string): string {
  const parts = filePath.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? filePath;
}

/**
 * Pure projection of pending permission/question hook requests and queued
 * messages for an agent lane.
 */
export function selectAgentWaitingItems(
  hookRequests: readonly LaneHookRequest[],
  streamSnapshot: Pick<NexusSessionStreamState, "rows" | "deliveryEvents"> | null,
  bridgeQuestions?: readonly BridgeOpenQuestion[] | null,
): readonly AgentWaitingItemFact[] {
  const items: AgentWaitingItemFact[] = [];
  const seenIds = new Set<string>();
  for (const request of hookRequests) {
    if (request.state !== "pending") continue;
    seenIds.add(request.requestId);
    if (request.method === "session/request_permission") {
      items.push({
        id: `hook:${request.requestId}`,
        kind: "permission",
        summary: request.toolCall.title || "Permission requested",
        detail: request.ruleOffer?.commandLabel ?? request.toolCall.kind ?? null,
        createdAt: request.createdAtMs,
      });
    } else {
      items.push({
        id: `hook:${request.requestId}`,
        kind: "question",
        summary: request.message || "Question waiting for you",
        detail: null,
        createdAt: request.createdAtMs,
      });
    }
  }
  if (bridgeQuestions?.length) {
    for (const question of bridgeQuestions) {
      if (seenIds.has(question.decisionId)) continue;
      seenIds.add(question.decisionId);
      const isPermission = question.kind.toLowerCase().includes("permission");
      items.push({
        id: `bridge:${question.decisionId}`,
        kind: isPermission ? "permission" : "question",
        summary:
          question.title ||
          (isPermission ? "Permission requested" : "Question waiting for you"),
        detail: null,
        createdAt: question.createdAt > 0 ? question.createdAt : undefined,
      });
    }
  }
  if (streamSnapshot?.deliveryEvents?.size) {
    for (const [key, ev] of streamSnapshot.deliveryEvents.entries()) {
      if (!isNexusDeliveryQueuedInHarness(ev)) continue;
      const row = streamSnapshot.rows.get(key);
      const summary = row?.text?.trim().slice(0, 140) || "Queued message";
      items.push({
        id: `queue:${key}`,
        kind: "queued",
        summary,
        detail: "Queued until this step finishes",
        createdAt: row && row.when > 0 ? row.when : undefined,
      });
    }
  }
  return items;
}

/**
 * What came in as one reads it: the words of the person without the wrapping of the program, or
 * what the program says by itself, such as a finished command, in a few words. Null: nothing to show.
 */
export function inputInWords(raw: string): Readonly<{ words: string; byPerson: boolean }> | null {
  const text = withoutLookedAt(unwrapPastedContent(raw)).trim();
  const row = { content: text, timestamp: 0 };
  const own = describeHarnessNotice(row) ?? (parseInjectedSystemNotice(text) ? describeSystemNotice(row) : null);
  if (own) {
    const words = own.map(({ name, says }) => (says ? `${name}, ${says}` : name)).join("; ").trim();
    return words ? { words, byPerson: false } : null;
  }
  const words = text.replace(/\n*^Attachments:\n(?:- |  )[\s\S]*$/m, "").trim();
  if (words) return { words, byPerson: true };
  const files = [...text.matchAll(/^- ([^:\n]+):/gm)].map(([, name]) => name!);
  return files.length ? { words: files.join(", "), byPerson: true } : null;
}

/**
 * Pure chronological timeline projection ("What happened") directly from the
 * existing session stream store rows — zero duplicate event storage.
 */
export function selectChatTimelineEvents(
  rows: ReadonlyMap<string, NexusStreamRow>,
  laneKey: string,
): readonly AgentTimelineEventFact[] {
  const inboxItems = inboxItemsFromStreamRows(rows, laneKey);
  const inboxRowKeys = new Set(
    inboxItems.map((item) => item.rowKey).filter((key): key is string => Boolean(key)),
  );
  const events: AgentTimelineEventFact[] = [];

  for (const item of inboxItems) {
    events.push({
      id: `msg:${item.id}`,
      kind: "message",
      when: item.when,
      title: item.body || "Message",
      detail: item.scope || null,
      actor: item.from || null,
      filePath: null,
      fileAction: null,
    });
  }

  for (const [rowId, row] of rows.entries()) {
    if (inboxRowKeys.has(rowId)) continue;
    if (row.channel === "compaction") {
      events.push({
        id: `compact:${rowId}`,
        kind: "compaction",
        when: row.when,
        title: row.text.trim() || "Made room in the conversation",
        detail: null,
        actor: null,
        filePath: null,
        fileAction: null,
      });
      continue;
    }
    if (row.tool) {
      if (row.tool.status === "error" || row.tool.status === "failed") continue;
      const action = classifyToolAction(row.tool.name);
      if (!action) continue;
      const filePath = extractToolFilePath(row.tool.args);
      if (!filePath) continue;
      events.push({
        id: `file:${rowId}`,
        kind: "file",
        when: row.when,
        title: pathBasename(filePath),
        detail: action === "created" ? "Made" : action === "edited" ? "Changed" : "Read",
        actor: null,
        filePath,
        fileAction: action,
      });
      continue;
    }
    if (
      TIMELINE_INPUT_ROLES.has(row.role.toLowerCase()) &&
      !row.evidence &&
      row.channel !== "reasoning" &&
      row.channel !== "command" &&
      row.text.trim()
    ) {
      const said = inputInWords(row.text);
      if (!said) continue;
      events.push({
        id: `${said.byPerson ? "you" : "notice"}:${rowId}`,
        kind: said.byPerson ? "you" : "notice",
        when: row.when,
        title: said.words.slice(0, 180),
        detail: null,
        actor: said.byPerson ? "You" : null,
        filePath: null,
        fileAction: null,
      });
    }
  }

  events.sort((left, right) => left.when - right.when || left.id.localeCompare(right.id));
  return events;
}

export function selectAgentModelControl(input: {
  member: NexusMember | null;
  runtime: NexusRuntime | null;
  modelSnapshot: SessionModelSnapshot;
  offline: boolean;
  compactReservationPresent: boolean;
  autoApprove: AgentAutoApproveMode;
}): AgentModelControlFact {
  const { member, runtime, modelSnapshot, offline, compactReservationPresent, autoApprove } =
    input;
  const liveFacts = resolveBriefLiveFacts({
    member,
    runtime,
    modelSnapshot,
    connected: !offline,
    liveSource: !offline,
    runtimePhase: runtime ? "ready" : undefined,
    runtimeInvalid: false,
    streamSnapshot: null,
    queueMessages: [],
    hookRequests: EMPTY_HOOK_REQUESTS,
  });
  const harness = member?.agent ?? runtime?.harness ?? null;
  const canCompact =
    !offline &&
    Boolean(member?.agentId && member?.sessionId) &&
    compactSupport(harness, runtime?.transport) !== "unsupported";

  const compactState = compactReservationPresent
    ? "uncertain"
    : liveFacts.compactionActive
      ? "busy"
      : "idle";

  return {
    modelId: liveFacts.model.modelId,
    modelLabel:
      liveFacts.model.modelLabel ??
      liveFacts.model.modelId ??
      (typeof runtime?.model === "string" && runtime.model ? runtime.model : null),
    effortLabel: liveFacts.model.effortLabel,
    autoApprove,
    compactionLabel: liveFacts.compactionLabel,
    compactionActive: liveFacts.compactionActive,
    canCompact,
    compactState,
  };
}

export function selectAgentSessionMetadata(input: {
  snapshot: NexusSnapshot | null;
  member: NexusMember | null;
  runtime: NexusRuntime | null;
  target: AgentChatTarget;
  isPinned?: boolean;
  /** False for an agent on a linked computer that only lets this one talk to it. */
  mayControl?: boolean;
}): AgentSessionMetadataFact {
  const { snapshot, member, runtime, target, isPinned = false, mayControl = true } = input;
  const offline = Boolean(snapshot?.gatewayOffline || snapshot?.status?.connected === false);
  const rawHarness = member?.agent?.trim() || runtime?.harness?.trim() || "nexus";
  const harness = harnessKind(rawHarness);
  const harnessName = harnessLabel(rawHarness);
  const operatorStopped = Boolean(runtime && isOperatorStoppedRuntime(runtime));
  const runtimeStopped = Boolean(
    operatorStopped || (runtime && (runtime.active === false || runtime.stoppedAt != null)),
  );
  const matchingRuntimes =
    snapshot?.runtimes && (member?.agentId || target.agentId)
      ? snapshot.runtimes.filter(
          (candidate) => candidate.agentId === (member?.agentId ?? target.agentId),
        ).length
      : null;
  const canOpenTerminal = Boolean(
    mayControl &&
      !offline &&
      member &&
      offersAgentTerminal(runtime, isRemoteMember(member), snapshot?.status),
  );
  const live = Boolean(member && isLivePresence(member.presence) && !runtimeStopped && !offline);

  return {
    harness,
    harnessName,
    transport: runtime?.transport ?? null,
    cwd: runtime?.cwd?.trim() || null,
    startedAt: runtime?.startedAt ?? null,
    lastHeartbeatAt: runtime?.lastHeartbeat ?? null,
    runtimeCount: matchingRuntimes,
    capabilities: runtime?.capabilities ? [...runtime.capabilities] : [],
    isPinned,
    operatorStopped,
    runtimeStopped,
    connectionReason: offline ? "disconnected" : null,
    canOpenTerminal,
    canStop: live && mayControl,
    canEnd: live && mayControl && !isPinned,
    canRestart: Boolean(!offline && member?.agentId && !isRemoteMember(member)),
  };
}

export function selectAgentGrantsSummary(input: {
  agentId: string | null;
  library: AgentLibrary | null;
  config: RoleAgentConfigReadResult | null;
  hubEffective: McpGrantEffectiveResponse | null;
  toolRequirements: AgentToolRequirementsResponse | null;
  nextBootRequired: boolean;
  readOnly: boolean;
  hubReadOnly: boolean;
}): AgentGrantsSummaryFact {
  const {
    agentId,
    library,
    config,
    hubEffective,
    toolRequirements,
    nextBootRequired,
    readOnly,
    hubReadOnly,
  } = input;
  if (!agentId) {
    return {
      status: "unavailable",
      skillsCount: 0,
      totalSkillsCount: 0,
      toolsCount: 0,
      totalToolsCount: 0,
      mcpsCount: 0,
      totalMcpsCount: 0,
      attentionMcpsCount: 0,
      nextBootRequired: false,
      readOnly: true,
      hubReadOnly: true,
    };
  }
  if (!library) {
    return {
      status: "loading",
      skillsCount: 0,
      totalSkillsCount: 0,
      toolsCount: 0,
      totalToolsCount: 0,
      mcpsCount: 0,
      totalMcpsCount: 0,
      attentionMcpsCount: 0,
      nextBootRequired,
      readOnly,
      hubReadOnly,
    };
  }
  const view = grantsView(library, config, agentId, hubEffective, toolRequirements);
  const skillsCount = view.skills.filter((skill) => skill.on).length;
  const mcpsCount = view.servers.filter((server) => server.on).length;
  let toolsCount = 0;
  let totalToolsCount = 0;
  let blockedOnServers = 0;
  for (const server of view.servers) {
    totalToolsCount += server.tools.length;
    if (server.on) {
      toolsCount += server.tools.filter(
        (tool) => tool.allowed !== false && !server.offTools.has(tool.name),
      ).length;
      if (server.blockedBy) blockedOnServers += 1;
    }
  }
  return {
    status: "ready",
    skillsCount,
    totalSkillsCount: view.skills.length,
    toolsCount,
    totalToolsCount,
    mcpsCount,
    totalMcpsCount: view.servers.length,
    attentionMcpsCount: view.warnings + blockedOnServers,
    nextBootRequired,
    readOnly,
    hubReadOnly,
  };
}

export function selectAgentAccountSummary(input: {
  current: AccountView | undefined;
  accounts: readonly AccountView[] | null | undefined;
  stale: boolean;
}): AgentAccountSummaryFact {
  const { current, accounts, stale } = input;
  if (accounts == null && !current) {
    return { status: "loading", accountLabel: null, windows: [], stale };
  }
  if (!current) {
    return { status: "unavailable", accountLabel: null, windows: [], stale };
  }
  const windows: AgentAccountWindowFact[] = (current.usage?.windows ?? [])
    .filter((window) => typeof window.percentLeft === "number")
    .map((window) => ({
      label: window.label,
      weekly: Boolean(window.weekly),
      percentLeft: window.percentLeft as number,
      resetsAt: window.resetsAt ?? null,
    }));
  return {
    status: "ready",
    accountLabel: current.label,
    windows,
    stale: stale || Boolean(current.usage?.stale),
  };
}

export function useAgentWaitingFact(
  ui: NexusUi,
  target: AgentChatTarget,
): readonly AgentWaitingItemFact[] {
  const hookLane = useMemo(() => {
    const gatewayUrl = target.gatewayUrl?.trim();
    const agentId = target.agentId?.trim();
    const sessionId = target.sessionId?.trim();
    if (!gatewayUrl || !agentId || !sessionId) return null;
    return {
      gatewayUrl,
      agentId,
      sessionId,
      ...(target.node ? { node: target.node } : {}),
    };
  }, [target.gatewayUrl, target.agentId, target.sessionId, target.node]);

  useEffect(() => {
    if (!hookLane || !ui.hookRequests?.watchLane) return;
    return ui.hookRequests.watchLane(hookLane);
  }, [hookLane, ui.hookRequests]);

  const subscribeHooks = useCallback(
    (listener: () => void) =>
      hookLane && ui.hookRequests?.subscribe ? ui.hookRequests.subscribe(listener) : NOOP_UNSUB,
    [hookLane, ui.hookRequests],
  );
  const readHooks = useCallback(
    () => (hookLane && ui.hookRequests?.forLane ? ui.hookRequests.forLane(hookLane) : EMPTY_HOOK_REQUESTS),
    [hookLane, ui.hookRequests],
  );
  const hookRequests = useSyncExternalStore(
    subscribeHooks,
    readHooks,
    () => EMPTY_HOOK_REQUESTS,
  );

  const stream = ui.sessionStream;
  const subscribeStream = useCallback(
    (listener: () => void) =>
      typeof stream?.subscribeLane === "function"
        ? stream.subscribeLane(target.laneKey, listener)
        : typeof stream?.subscribe === "function"
          ? stream.subscribe(listener)
          : NOOP_UNSUB,
    [stream, target.laneKey],
  );
  const readTimelineRev = useCallback(
    () =>
      stream?.getTimelineRevision?.(target.laneKey) ??
      stream?.getSnapshot(target.laneKey).revision ??
      0,
    [stream, target.laneKey],
  );
  const streamRev = useSyncExternalStore(subscribeStream, readTimelineRev, () => 0);

  const snapshot = useNexusSnapshot(ui);
  const bridgeQuestions = target.agentId
    ? (snapshot?.bridgeOpenQuestions?.[target.agentId] ?? null)
    : null;

  return useMemo(() => {
    const streamSnap = stream ? stream.getSnapshot(target.laneKey) : null;
    return selectAgentWaitingItems(hookRequests, streamSnap, bridgeQuestions);
  }, [hookRequests, stream, target.laneKey, streamRev, bridgeQuestions]);
}

export function useChatTimelineFact(
  ui: NexusUi,
  laneKey: string,
): readonly AgentTimelineEventFact[] {
  const stream = ui.sessionStream;
  const subscribe = useCallback(
    (listener: () => void) =>
      typeof stream?.subscribeLane === "function"
        ? stream.subscribeLane(laneKey, listener)
        : typeof stream?.subscribe === "function"
          ? stream.subscribe(listener)
          : NOOP_UNSUB,
    [stream, laneKey],
  );
  const readRevision = useCallback(
    () =>
      stream?.getTimelineRevision?.(laneKey) ??
      stream?.getSnapshot(laneKey).revision ??
      0,
    [stream, laneKey],
  );
  const revision = useSyncExternalStore(subscribe, readRevision, () => 0);

  return useMemo(() => {
    if (!stream) return [];
    return selectChatTimelineEvents(stream.getSnapshot(laneKey).rows, laneKey);
  }, [stream, laneKey, revision]);
}

/** The current step, renewed by the worker rail summary when enabled, else the narrow timeline revision. */
export function useCurrentStepFact(ui: NexusUi, laneKey: string): string | null {
  const workerEnabled = typeof ui?.isStreamWorkerEnabled === "function" && ui.isStreamWorkerEnabled();
  const stream = ui.sessionStream;
  const subscribe = useCallback(
    (listener: () => void) => {
      if (workerEnabled) {
        const unsubLane = ui.subscribeWorkerRail(laneKey, listener);
        const unsubReset = ui.subscribeWorkerRailReset(listener);
        return () => {
          unsubLane();
          unsubReset();
        };
      }
      return typeof stream?.subscribeLane === "function"
        ? stream.subscribeLane(laneKey, listener)
        : typeof stream?.subscribe === "function"
          ? stream.subscribe(listener)
          : NOOP_UNSUB;
    },
    [workerEnabled, ui, stream, laneKey],
  );
  const readRevision = useCallback(
    () =>
      workerEnabled
        ? (ui.getWorkerRailSummary(laneKey)?.currentStep ?? null)
        : (stream?.getTimelineRevision?.(laneKey) ??
          stream?.getSnapshot(laneKey).revision ??
          0),
    [workerEnabled, ui, stream, laneKey],
  );
  const snapshot = useSyncExternalStore(subscribe, readRevision, () => (workerEnabled ? null : 0));
  return useMemo(
    () =>
      workerEnabled
        ? (snapshot as string | null)
        : (stream ? selectCurrentStep(stream.getSnapshot(laneKey).rows) : null),
    [workerEnabled, snapshot, stream, laneKey],
  );
}

export function useAgentModelControlFact(
  ui: NexusUi,
  target: AgentChatTarget,
  permissionScope: AutoApproveScope | null,
): AgentModelControlFact {
  const { snapshot, member, runtime, offline } = useAgentMemberAndRuntime(ui, target);
  const gatewayUrl = snapshot?.status?.gatewayUrl ?? target.gatewayUrl ?? undefined;
  const agentId = member?.agentId ?? target.agentId ?? undefined;
  const sessionId = member?.sessionId ?? target.sessionId ?? undefined;
  const node = remoteNodeOf(member) ?? target.node ?? undefined;
  const displayName = member?.name ?? target.name ?? "Session";

  const authority = useMemo(
    () =>
      agentId && sessionId
        ? {
            agentId,
            sessionId,
            ...(gatewayUrl ? { gatewayUrl } : {}),
            ...(node ? { node } : {}),
          }
        : undefined,
    [agentId, sessionId, gatewayUrl, node],
  );

  const subscribeModel = useCallback(
    (listener: () => void) => {
      if (!authority) return NOOP_UNSUB;
      const sub = ui.subscribeSessionModel ?? ui.sessionModels?.subscribe;
      return sub ? sub(listener) : NOOP_UNSUB;
    },
    [authority, ui],
  );
  const readModel = useCallback(
    () =>
      authority && typeof ui.sessionModelSnapshot === "function"
        ? ui.sessionModelSnapshot(displayName, authority)
        : EMPTY_SESSION_MODEL_SNAPSHOT,
    [authority, displayName, ui],
  );
  const modelSnapshot = useSyncExternalStore(
    subscribeModel,
    readModel,
    () => EMPTY_SESSION_MODEL_SNAPSHOT,
  );

  const subscribeCompact = useCallback(
    (listener: () => void) =>
      authority && typeof ui.subscribeComposerCompact === "function"
        ? ui.subscribeComposerCompact(listener)
        : NOOP_UNSUB,
    [authority, ui],
  );
  const readCompact = useCallback(
    () =>
      authority && typeof ui.unresolvedCompactReservation === "function"
        ? ui.unresolvedCompactReservation(authority)
        : null,
    [authority, ui],
  );
  const compactReservation = useSyncExternalStore(
    subscribeCompact,
    readCompact,
    RETURN_NULL,
  );

  const autoApproveState = useAgentAutoApprove(ui.ctx, permissionScope ?? undefined);
  const autoApprove: AgentAutoApproveMode = !permissionScope
    ? "unavailable"
    : autoApproveState.setting
      ? autoApproveState.setting.enabled
        ? "auto"
        : "ask"
      : autoApproveState.failed
        ? "unavailable"
        : "loading";

  return useMemo(
    () =>
      selectAgentModelControl({
        member,
        runtime,
        modelSnapshot,
        offline,
        compactReservationPresent: Boolean(compactReservation),
        autoApprove,
      }),
    [member, runtime, modelSnapshot, offline, compactReservation, autoApprove],
  );
}
