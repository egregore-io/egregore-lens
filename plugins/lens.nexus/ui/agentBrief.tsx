// Nexus agent-lane filler for the shared session brief renderer.
// HONEST DATA ONLY: every value here comes from the gateway
// (roster members, /api/v1/runtimes rows, thread membership) or a real verb
// (compact). Sections the gateway cannot answer yet — context usage,
// artifacts, subagents/background tasks, skills — render their empty /
// "not reported" states instead of deterministic stubs. Stub pools live in
// the WIRE harness only; in the app they are confabulated telemetry.
//
// Pending gateway feeds (fill these the moment the verb lands):
// - context usage per agent session  -> contract.context.used/max/total
// - artifact + task feeds            -> drilldown/tasks
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  buildDrilldown,
  useSessionArtifacts,
  type EgregoreBriefArtifacts,
  type SessionBriefArtifact,
  type SessionBriefContract,
} from "@/ui/features/sessionBrief";
import { humanAgentStatusLabel } from "@/lib/humanLabels";
import { useQuietLayout } from "@/lib/lensTheme";
import { requestExplorerFileOpen } from "@/stores/workbench/explorer";
import { FILES_SURFACE_ID } from "@/ui/features/files/filesSurface";
import { requestPaneActivation } from "@/ui/workbench/routing";
import type { SessionArtifactGroup } from "@/runtime/implementations/tauriCommands";
import { isOperatorStoppedRuntime } from "./agentLifecycle";
import type { NexusUi, NexusSessionLaneAuthority } from "./runtime";
import { avatarForMember, type NexusAvatar } from "./store";
import type { NexusMember, NexusRuntime, NexusSubagent } from "./model";
import {
  exactSessionRuntimeForMember,
  harnessKind,
  isLivePresence,
  isLocalityCompatibleRuntime,
  isRemoteMember,
  isSignInRequiredPresence,
  isUnreachablePresence,
  memberIdentity,
  remoteNodeOf,
  resolveAgentLiveSubagents,
  offersAgentTerminal,
  SIGN_IN_REQUIRED_LABEL,
} from "./model";
import {
  isOwnerPeerLink,
  peerLinksLookupScopeKey,
  usePeerLinkLookup,
} from "./linksApi";
import { useNexusAgentSnapshot } from "./hooks";
import { readCachedRuntimeSnapshot, viewerCacheKey } from "./nexusStatusCache";
import { Identicon } from "./identicon";
import {
  NO_COMPACTION_SIGNAL_HARNESSES,
  harnessDescriptor,
} from "./harnesses";
import { findExactRuntimeForMember, isRuntimeCompactionLive } from "./components/CompactingStrip";
import {
  latestArtifactsFromStream,
  overlayLatestArtifacts,
} from "./liveArtifacts";
import { parseRuntimeModelReport } from "./runtimeTelemetry";
import {
  resolveBriefLiveFacts,
  selectObservedModelSlot,
  type BriefLiveFacts,
} from "./briefLiveFacts";
import type { AutoApproveScope } from "./components/AgentAutoApprove";
import { AgentBriefView } from "./components/AgentBriefView";
import { AgentBriefRail } from "./AgentBriefRail";
import type { AgentChatTarget } from "./agentSessionFacts";
import { useDmPreview } from "./dmPreview";
import { useRuntimeSnapshot } from "./useRuntimeSnapshot";
import { hasLocalRuntimeWatch } from "./runtimeWatchHub";
import { isBridgeOnlyAuthority } from "./bridgeAgents";
import type { ExactAgentIdentity } from "./exactAgentSideChat";
import { agentTerminalEndpoint } from "./terminalEndpoint";
import type { RuntimeSnapshotState } from "./runtimeSnapshotState";
import { CompactUncertainError, compactLane } from "./composerCompact";
import { EMPTY_SESSION_MODEL_SNAPSHOT } from "./sessionModelState";
import type { LaneHookRequest } from "./hookRequests";

export type AgentBriefLifecycleVerb = "kill_agent" | "evict_agent" | "delete_agent";

/** What the brief knows beyond the shared contract: connection, turn and
 * supervision kept apart, the lifecycle actions this binding allows, and the
 * session scope for permission requests. */
export type AgentBriefFacts = {
  live: BriefLiveFacts;
  harness: string;
  harnessName: string;
  runtime: NexusRuntime | null;
  runtimeCount: number | null;
  lastSeen: number | null;
  presence: string;
  /** Why live readings are unavailable (disconnected, awaiting snapshot…), or null when connected. */
  connection: string | null;
  operatorStopped: boolean;
  runtimeStopped: boolean;
  isPinned: boolean;
  attach: (() => void) | null;
  lifecycle: readonly { label: string; tone: "warn" | "danger"; run: () => Promise<void> | void }[];
  permissionScope: AutoApproveScope | null;
  noCompactionSignal: boolean;
  capabilities: readonly string[];
};
type LifecycleVerb = AgentBriefLifecycleVerb;
const LIFECYCLE_SETTLE_TIMEOUT_MS = 1000;
const EMPTY_HOOK_REQUESTS: readonly LaneHookRequest[] = [];
const NOOP_SUBSCRIBE = () => () => {};

/** Reported state ONLY: the live wire report or null. A locally stored
 * pick is not "the model" — nothing here may fabricate one, so null renders
 * as "not reported", never as a confabulated model name. */
export function agentModel(
  _ui: NexusUi,
  member: NexusMember | null,
  runtime?: NexusRuntime | null,
): string | null {
  if (!member) return null;
  if (runtime?.modelReport != null) {
    if (!member.agentId || !member.sessionId || runtime.agentId !== member.agentId || runtime.runtimeId !== member.sessionId) return null;
    try {
      const report = parseRuntimeModelReport(runtime.modelReport);
      const observed = selectObservedModelSlot(report);
      if (observed) {
        return `${observed.modelId} · ${observed.sourceLabel}${report.observerActive ? "" : " · historical"}`;
      }
    } catch { /* Invalid canonical evidence must not fall back to a cached model string. */ }
    return null;
  }
  const live = runtime?.model;
  if (typeof live === "string" && live) return live;
  return null;
}

/** The gateway marks the authoritative row with active===true; stale
 * sibling rows can carry live presence with wrong model/cwd/transport/
 * timestamps. When no row is explicitly active, prefer live/non-stopped rows
 * and newest ACP rows over dead legacy runtimes. */
export function selectRuntime(
  runtimes: readonly NexusRuntime[] | null | undefined,
): NexusRuntime | null {
  if (!runtimes?.length) return null;
  const active = runtimes.find((candidate) => candidate.active === true);
  if (active) return active;
  const liveNotStopped = runtimes.find(
    (candidate) => candidate.stoppedAt == null && isLivePresence(candidate.presence),
  );
  if (liveNotStopped) return liveNotStopped;
  const live = runtimes.find((candidate) => isLivePresence(candidate.presence));
  if (live) return live;
  const nonStopped = runtimes.find((candidate) => candidate.stoppedAt == null);
  if (nonStopped) return nonStopped;
  // All rows are stopped: prefer ACP over legacy non-ACP rows, then most recent timestamp.
  let best = runtimes[0]!;
  for (let i = 1; i < runtimes.length; i += 1) {
    const candidate = runtimes[i]!;
    const bestIsAcp = (best.transport ?? "").trim().toLowerCase() === "acp";
    const candIsAcp = (candidate.transport ?? "").trim().toLowerCase() === "acp";
    const bestTs = Math.max(
      typeof best.startedAt === "number" ? best.startedAt : 0,
      typeof best.lastHeartbeat === "number" ? best.lastHeartbeat : 0,
    );
    const candTs = Math.max(
      typeof candidate.startedAt === "number" ? candidate.startedAt : 0,
      typeof candidate.lastHeartbeat === "number" ? candidate.lastHeartbeat : 0,
    );
    if ((candIsAcp && !bestIsAcp) || (candIsAcp === bestIsAcp && candTs > bestTs)) {
      best = candidate;
    }
  }
  return best;
}

type AgentBriefProps = {
  ui: NexusUi;
  name: string;
  authority?: NexusSessionLaneAuthority;
  gatewayUrl?: string;
  backLabel?: string;
  onBack?: () => void;
  initialTab?: "drilldown" | "tasks" | "session" | "details";
};

export function AgentBrief(props: AgentBriefProps) {
  const deco = useQuietLayout();
  if (deco) {
    return <DecoAgentBrief {...props} />;
  }
  return <ClassicAgentBrief {...props} />;
}

function DecoAgentBrief({
  ui,
  name,
  authority,
  gatewayUrl,
  backLabel,
  onBack,
  initialTab,
}: AgentBriefProps) {
  const laneKey =
    typeof ui.sessionLaneKey === "function"
      ? (ui.sessionLaneKey(name, authority) ?? name)
      : name;
  const target = useMemo<AgentChatTarget>(
    () => ({
      laneKey,
      agentId: authority?.agentId ?? null,
      sessionId: authority?.sessionId ?? null,
      node: authority?.node ?? null,
      name,
      gatewayUrl: gatewayUrl ?? authority?.gatewayUrl ?? null,
    }),
    [
      laneKey,
      authority?.agentId,
      authority?.sessionId,
      authority?.node,
      authority?.gatewayUrl,
      name,
      gatewayUrl,
    ],
  );
  const railKey = authority?.agentId || authority?.sessionId || name;
  return (
    <AgentBriefRail
      key={railKey}
      ui={ui}
      target={target}
      isPinned={Boolean(authority?.sessionId?.trim())}
      initialTab={initialTab}
      backLabel={backLabel}
      onBack={onBack}
    />
  );
}

function ClassicAgentBrief({
  ui,
  name,
  authority,
  gatewayUrl,
  backLabel,
  onBack,
  initialTab,
}: AgentBriefProps) {
  const snapshot = useNexusAgentSnapshot(ui.store, {
    agentId: authority?.agentId,
    sessionId: authority?.sessionId,
    name,
  });
  const sourceCurrent = !gatewayUrl || snapshot.status?.gatewayUrl === gatewayUrl;
  const liveSource = sourceCurrent && !snapshot.gatewayOffline;
  const member = sourceCurrent ? ui.memberForAgent(name, authority) : null;
  const displayName = member?.name ?? name;
  const identity = member ? memberIdentity(member) : name;
  const avatar = member
    ? avatarForMember(member, snapshot.avatars)
    : ({ kind: "identicon", identity, seed: identity } satisfies NexusAvatar);
  // Local read generation, not a native owner token. Even A -> B -> A invalidates
  // the first A request; a late lifecycle/REST completion cannot repopulate it.
  const readBinding = useMemo(() => ({}), [name, authority?.agentId, authority?.sessionId, sourceCurrent, member?.agentId, member?.sessionId,
    snapshot.status?.gatewayUrl, snapshot.status?.connected]);
  const [runtimeRead, setRuntimeRead] = useState<{ binding: object; rows: readonly NexusRuntime[] | null }>({ binding: readBinding, rows: null });
  const setRuntimes = useCallback((rows: readonly NexusRuntime[] | null) => {
    setRuntimeRead({ binding: readBinding, rows });
  }, [readBinding]);
  const isRemoteBrief = Boolean(authority?.node?.trim() || isRemoteMember(member));
  const remoteBriefNode = remoteNodeOf(member) ?? authority?.node ?? null;
  const briefLookupScopeKey = peerLinksLookupScopeKey(
    snapshot.sourceEpoch,
    snapshot.status?.sourceGeneration,
    ui.store.cacheAuthority,
  );
  const remoteBriefLink = usePeerLinkLookup(
    ui.ctx.backend,
    snapshot.status?.connected ? snapshot.status.gatewayUrl ?? null : null,
    remoteBriefNode,
    briefLookupScopeKey,
  );
  const allowRemoteBriefActions = !isRemoteBrief || isOwnerPeerLink(remoteBriefLink);
  const briefGatewayUrl = snapshot.status?.gatewayUrl ?? gatewayUrl ?? null;
  const briefAgentId = member?.agentId ?? authority?.agentId ?? null;
  const briefRuntimeId = member?.sessionId ?? authority?.sessionId ?? null;
  const briefViewerKey = snapshot.status ? viewerCacheKey(snapshot.status) : undefined;
  const runtimeSnapshot = useRuntimeSnapshot(
    ui.ctx,
    !isRemoteBrief && snapshot.status?.connected && snapshot.status.gatewayUrl && member?.agentId && member.sessionId
      ? { gatewayUrl: snapshot.status.gatewayUrl, agentId: member.agentId, runtimeId: member.sessionId }
      : undefined,
    snapshot.sourceEpoch,
    briefViewerKey,
  );
  // On open, reload, or reconnect (while runtime watch is awaitingSnapshot or
  // disconnected), paint immediately from the in-memory cached runtime snapshot for
  // this exact (gatewayUrl, viewerKey, agentId, runtimeId) and update in place when
  // fresh data arrives. Ready frames (including authoritative absence `[]`) and
  // explicit `unavailable` frames own their own snapshot state directly.
  const cachedBriefRuntime =
    !isRemoteBrief &&
    sourceCurrent &&
    briefGatewayUrl &&
    briefViewerKey !== undefined &&
    briefAgentId &&
    briefRuntimeId &&
    runtimeSnapshot?.phase !== "ready" &&
    runtimeSnapshot?.phase !== "unavailable"
      ? readCachedRuntimeSnapshot(briefGatewayUrl, briefAgentId, briefRuntimeId, briefViewerKey)
      : null;
  // A supported watch owns its complete snapshot, including authoritative absence.
  // REST is only the legacy-host fallback, never a source to refill an empty live list.
  const runtimes = runtimeSnapshot
    ? runtimeSnapshot.phase === "ready" || runtimeSnapshot.phase === "unavailable"
      ? (runtimeSnapshot.runtimes ?? null)
      : (runtimeSnapshot.runtimes ?? cachedBriefRuntime?.runtimes ?? null)
    : runtimeRead.binding === readBinding
      ? (runtimeRead.rows ?? cachedBriefRuntime?.runtimes ?? null)
      : (cachedBriefRuntime?.runtimes ?? null);
  const readRuntimes = useCallback(async (): Promise<
    readonly NexusRuntime[]
  > => {
    if (!liveSource || isRemoteBrief) return [];
    const agentId = authority?.agentId ?? briefAgentId;
    if (hasLocalRuntimeWatch(ui.ctx, briefGatewayUrl, agentId)) {
      return [];
    }
    const location = typeof ui.waitForLocalAgentSource === "function"
      ? await ui.waitForLocalAgentSource(briefGatewayUrl, agentId)
      : "remote";
    if (location === "local") {
      if (typeof ui.readAgentRuntimes !== "function") return [];
      try {
        const result = await ui.readAgentRuntimes({
          agentId: authority?.agentId ?? undefined,
          name,
          expectedGatewayUrl: briefGatewayUrl,
        });
        return authority
          ? result.runtimes.filter(
              (row) => row.agentId === authority.agentId && row.runtimeId === authority.sessionId,
            )
          : result.runtimes;
      } catch {
        return [];
      }
    }
    if (isBridgeOnlyAuthority(briefGatewayUrl)) {
      return [];
    }
    try {
      const result = await ui.ctx.backend.invoke<{ runtimes: NexusRuntime[] }>(
        "agent_runtimes",
        { agentId: authority?.agentId ?? name }, { read: true },
      );
      return authority ? result.runtimes.filter(row => row.agentId === authority.agentId && row.runtimeId === authority.sessionId) : result.runtimes;
    } catch {
      return [];
    }
  }, [name, authority?.agentId, authority?.sessionId, briefGatewayUrl, isRemoteBrief, liveSource, ui, readBinding, briefAgentId]);

  useEffect(() => {
    let cancelled = false;
    void readRuntimes().then((result) => {
      if (!cancelled) setRuntimes(result);
    });
    return () => {
      cancelled = true;
    };
  }, [readRuntimes, setRuntimes]);

  const runtime = runtimeSnapshot
    ? runtimeSnapshot.phase === "ready" || runtimeSnapshot.phase === "unavailable"
      ? (runtimeSnapshot.runtime ?? null)
      : (runtimeSnapshot.runtime ?? cachedBriefRuntime?.runtime ?? null)
    : selectRuntime(runtimes);
  const fleetRuntime = exactSessionRuntimeForMember(member, snapshot.runtimes);
  const effectiveRuntime = isRemoteBrief ? (runtime ?? fleetRuntime) : runtime;
  const effectiveRuntimes = isRemoteBrief
    ? (fleetRuntime ? [fleetRuntime] : [])
    : runtimes;
  const liveSubagents = useMemo(
    () =>
      liveSource
        ? resolveAgentLiveSubagents({
            runtime,
            runtimePhase: runtimeSnapshot?.phase,
            runtimeAwaitingRecovery: runtimeSnapshot?.awaitingRecovery,
            fleetRuntime,
            member,
          })
        : [],
    [fleetRuntime, liveSource, member, runtime, runtimeSnapshot?.awaitingRecovery, runtimeSnapshot?.phase],
  );

  const modelAuthority = useMemo<NexusSessionLaneAuthority | undefined>(() => {
    if (authority) return authority;
    if (member?.agentId && member?.sessionId) {
      return {
        agentId: member.agentId,
        sessionId: member.sessionId,
        ...(remoteBriefNode ? { node: remoteBriefNode } : {}),
        ...(gatewayUrl ? { gatewayUrl } : {}),
      };
    }
    return undefined;
  }, [authority, gatewayUrl, member?.agentId, member?.sessionId, remoteBriefNode]);

  const subscribeSessionModel = useCallback(
    (listener: () => void) => {
      if (!liveSource || !modelAuthority || !member) return NOOP_SUBSCRIBE();
      const subscribe = ui.subscribeSessionModel ?? ui.sessionModels?.subscribe;
      return subscribe ? subscribe(listener) : NOOP_SUBSCRIBE();
    },
    [liveSource, member, modelAuthority, ui],
  );
  const readSessionModelSnapshot = useCallback(
    () =>
      liveSource && modelAuthority && member && typeof ui.sessionModelSnapshot === "function"
        ? ui.sessionModelSnapshot(displayName, modelAuthority)
        : EMPTY_SESSION_MODEL_SNAPSHOT,
    [displayName, liveSource, member, modelAuthority, ui],
  );
  const modelSnapshot = useSyncExternalStore(
    subscribeSessionModel,
    readSessionModelSnapshot,
    () => EMPTY_SESSION_MODEL_SNAPSHOT,
  );

  const hookLane = useMemo<ExactAgentIdentity | null>(() => {
    if (
      !liveSource ||
      !snapshot.status?.connected ||
      !snapshot.status.gatewayUrl ||
      !member?.agentId ||
      !member?.sessionId
    ) {
      return null;
    }
    return {
      gatewayUrl: snapshot.status.gatewayUrl,
      agentId: member.agentId,
      sessionId: member.sessionId,
    };
  }, [
    liveSource,
    member?.agentId,
    member?.sessionId,
    snapshot.status?.connected,
    snapshot.status?.gatewayUrl,
  ]);
  useEffect(() => {
    if (!hookLane || !ui.hookRequests?.watchLane) return;
    return ui.hookRequests.watchLane(hookLane);
  }, [hookLane, ui.hookRequests]);
  const compactAbortRef = useRef<AbortController | null>(null);
  useEffect(() => () => {
    compactAbortRef.current?.abort();
    compactAbortRef.current = null;
  }, []);
  const compactLaneAuthority = useMemo<NexusSessionLaneAuthority | undefined>(() => {
    if (!sourceCurrent || !snapshot.status?.gatewayUrl || !member?.agentId || !member?.sessionId) {
      return undefined;
    }
    return {
      gatewayUrl: snapshot.status.gatewayUrl,
      agentId: member.agentId,
      sessionId: member.sessionId,
      ...(remoteBriefNode ? { node: remoteBriefNode } : {}),
    };
  }, [member?.agentId, member?.sessionId, remoteBriefNode, snapshot.status?.gatewayUrl, sourceCurrent]);
  const subscribeCompactReservation = useCallback(
    (listener: () => void) =>
      compactLaneAuthority && typeof ui.subscribeComposerCompact === "function"
        ? ui.subscribeComposerCompact(listener)
        : NOOP_SUBSCRIBE(),
    [compactLaneAuthority, ui],
  );
  const readCompactReservation = useCallback(
    () =>
      compactLaneAuthority && typeof ui.unresolvedCompactReservation === "function"
        ? ui.unresolvedCompactReservation(compactLaneAuthority)
        : null,
    [compactLaneAuthority, ui],
  );
  const compactReservation = useSyncExternalStore(
    subscribeCompactReservation,
    readCompactReservation,
    () => null,
  );
  const subscribeHookRequests = useCallback(
    (listener: () => void) =>
      hookLane && ui.hookRequests?.subscribe ? ui.hookRequests.subscribe(listener) : NOOP_SUBSCRIBE(),
    [hookLane, ui.hookRequests],
  );
  const readHookRequests = useCallback(
    () =>
      hookLane && ui.hookRequests?.forLane ? ui.hookRequests.forLane(hookLane) : EMPTY_HOOK_REQUESTS,
    [hookLane, ui.hookRequests],
  );
  const hookRequests = useSyncExternalStore(
    subscribeHookRequests,
    readHookRequests,
    () => EMPTY_HOOK_REQUESTS,
  );

  const refreshAfterLifecycle = useCallback(
    async (verb: LifecycleVerb) => {
      await pollLifecycleProjection({
        ui,
        name: displayName,
        verb,
        beforeMember: member,
        beforeRuntimes: runtimes,
        readRuntimes,
        setRuntimes,
      });
    },
    [member, displayName, readRuntimes, runtimes, ui],
  );

  // Gateway does not yet expose durable artifact groups. The backend reports
  // explicit unavailability; no local PACT read or commit subscription remains.
  const fetchArtifacts = useCallback(
    async (query?: string) => {
      const args = query ? { name, query, limit: 200 } : { name, limit: 200 };
      const read = async () => {
        try {
          return await ui.ctx.backend.invoke<{
            groups: readonly SessionArtifactGroup[];
            total: number;
          }>("session_artifacts", args, { read: true });
        } catch (error) {
          // The shared artifact cache retains its last verified projection on
          // rejection; report through Lens's visible failure door as well.
          ui.ctx.fail(`nexus.session_artifacts(${name})`, error);
          throw error;
        }
      };
      const result = await read();
      if (query) return result;
      const retained = result.groups.reduce(
        (count, group) => count + group.artifacts.length,
        0,
      );
      // A rolling backend/HMR handoff can return a total from the full PACT
      // selection with only the head group serialized. Never cache that torn
      // projection as if Earlier were empty; retry the same bounded read once.
      if (retained < Math.min(result.total, 200)) {
        const retry = await read();
        const retried = retry.groups.reduce(
          (count, group) => count + group.artifacts.length,
          0,
        );
        return retried >= retained ? retry : result;
      }
      return result;
    },
    [name, ui.ctx.backend, ui.ctx.fail],
  );
  // The legacy artifact endpoint accepts only a name, not source identity.
  // Exact briefs must not read or inherit that name's durable artifact cache.
  const artifacts = useSessionArtifacts(liveSource && !authority ? name : null, {
    fetch: fetchArtifacts,
    cacheScope: ui.ctx.backend,
  });
  const artifactLane = sourceCurrent && (!authority || member)
    ? ui.sessionLaneKey(name, authority) : null;
  const artifactSnapshot = useSyncExternalStore(
    ui.sessionStream.subscribe,
    () => (artifactLane ? ui.sessionStream.getSnapshot(artifactLane) : null),
    () => (artifactLane ? ui.sessionStream.getSnapshot(artifactLane) : null),
  );
  // Prefer the exact live lane, while leaving the retained artifact projection
  // on its own lane. A name-only brief can still resolve current roster authority.
  const liveLane = artifactLane && modelAuthority
    ? ui.sessionLaneKey(displayName, modelAuthority) : artifactLane;
  const liveSnapshot = useSyncExternalStore(
    ui.sessionStream.subscribe,
    () => liveLane ? ui.sessionStream.getSnapshot(liveLane) : null,
    () => liveLane ? ui.sessionStream.getSnapshot(liveLane) : null,
  );
  const activeCompaction = liveSnapshot?.compaction.active;
  const compactionInvalidatedEpoch = runtimeSnapshot?.compactionInvalidatedEpoch;
  const compactionLive = !runtimeSnapshot?.report.invalid && isRuntimeCompactionLive({
    gatewayOffline: snapshot.gatewayOffline,
    connected: snapshot.status?.connected === true && sourceCurrent,
    memberPresence: member?.presence,
    runtime: runtimeSnapshot
      ? runtime
      : isRemoteBrief
        ? fleetRuntime
        : (runtime ?? findExactRuntimeForMember(snapshot.runtimes, member)),
    runtimePhase: runtimeSnapshot?.phase,
    runtimeInvalidatedEpoch: compactionInvalidatedEpoch,
    activeEpisode: activeCompaction,
  });
  const invalidateCompaction = Boolean(
    activeCompaction && !compactionLive &&
    (runtimeSnapshot?.phase !== "awaitingSnapshot" ||
      (compactionInvalidatedEpoch ?? 0) > 0 ||
      !liveSource ||
      snapshot.status?.connected === false ||
      (member != null && !isLivePresence(member.presence))),
  );
  useEffect(() => {
    if (liveLane && invalidateCompaction &&
      ui.sessionStream.getSnapshot(liveLane).compaction.active === activeCompaction) {
      ui.sessionStream.clearCompaction(liveLane);
    }
  }, [activeCompaction, invalidateCompaction, liveLane, ui.sessionStream]);
  const streamSnapshot = useMemo(() => {
    if (!liveSnapshot || !activeCompaction || compactionLive) return liveSnapshot;
    return { ...liveSnapshot, compaction: { ...liveSnapshot.compaction, active: null } };
  }, [activeCompaction, compactionLive, liveSnapshot]);

  const liveArtifactRevision = artifactLane
    ? ui.sessionStream.getArtifactRevision(artifactLane)
    : 0;
  const openLiveArtifact = useCallback((path: string) => {
    requestPaneActivation(FILES_SURFACE_ID);
    requestExplorerFileOpen(path);
  }, []);
  const liveArtifactProjection = useMemo(() => {
    if (!artifactLane || !artifactSnapshot) return { artifacts: [], turnActive: false };
    return {
      artifacts: latestArtifactsFromStream(
        [...artifactSnapshot.rows.values()],
        openLiveArtifact,
      ),
      turnActive: artifactSnapshot.turnActive,
    };
  }, [liveArtifactRevision, artifactLane, openLiveArtifact, artifactSnapshot]);
  const queueProjection = useMemo(
    () =>
      liveSource && liveLane && typeof ui.queueProjection === "function"
        ? ui.queueProjection(name, modelAuthority)
        : null,
    [liveLane, liveSnapshot, liveSource, modelAuthority, name, ui],
  );

  const terminalGateway = snapshot.status?.connected && sourceCurrent ? snapshot.status.gatewayUrl : null;
  const terminalAgentId = member?.agentId;
  const terminalSessionId = member?.sessionId;
  const { contract, facts } = useMemo(
    () =>
      buildAgentBriefContract({
        ui,
        name: displayName,
        authority,
        gatewayUrl,
        isRemoteBrief,
        allowRemoteBriefActions,
        remoteBriefNode,
        liveSource,
        member,
        runtime: effectiveRuntime,
        runtimePhase: runtimeSnapshot?.phase,
        runtimeInvalid: runtimeSnapshot?.report.invalid,
        runtimes: effectiveRuntimes,
        liveSubagents,
        avatar,
        modelSnapshot,
        streamSnapshot,
        liveLane,
        queueMessages: queueProjection?.messages ?? [],
        hookRequests,
        artifacts,
        liveArtifacts: liveArtifactProjection.artifacts,
        refreshAfterLifecycle,
        compactAbortRef,
        compactReservation,
        onAttach: allowRemoteBriefActions && terminalGateway && terminalAgentId && terminalSessionId
          ? () => openAgentTerminal(ui, displayName, {
              agentId: terminalAgentId,
              sessionId: terminalSessionId,
              gatewayUrl: terminalGateway,
              ...(remoteBriefNode ? { node: remoteBriefNode } : {}),
            })
          : undefined,
      }),
    [
      liveLane,
      artifacts,
      avatar,
      member,
      modelSnapshot,
      name,
      displayName,
      authority?.agentId,
      authority?.sessionId,
      authority?.node,
      Boolean(authority),
      gatewayUrl,
      isRemoteBrief,
      allowRemoteBriefActions,
      remoteBriefNode,
      hookRequests,
      liveSource,
      sourceCurrent,
      liveArtifactProjection,
      queueProjection,
      streamSnapshot,
      terminalGateway,
      terminalAgentId,
      terminalSessionId,
      refreshAfterLifecycle,
      compactReservation,
      effectiveRuntime,
      runtimeSnapshot?.phase,
      runtimeSnapshot?.report.invalid,
      effectiveRuntimes,
      liveSubagents,
      snapshot.status?.gatewayUrl,
      snapshot.status?.connected,
      ui,
    ],
  );

  const dmPreview = useDmPreview(ui, {
    name: displayName,
    enabled: liveSource && Boolean(member) && !isRemoteBrief,
    gatewayUrl: snapshot.status?.connected ? (snapshot.status.gatewayUrl ?? null) : null,
  });

  return (
    <AgentBriefView
      // Retargeting the right-rail brief (A → B) must not carry A's tab,
      // filters, picker, compact or next-start state into B (as AgentProfile).
      key={member?.agentId || authority?.agentId || authority?.sessionId || displayName}
      ui={ui}
      snapshot={snapshot}
      name={displayName}
      contract={contract}
      facts={facts}
      member={member}
      authority={authority}
      dmPreview={dmPreview}
      initialTab={initialTab}
      backLabel={backLabel}
      onBack={onBack}
    />
  );
}

export function openAgentTerminal(ui: NexusUi, name: string, authority?: ExactAgentIdentity): void {
  ui.ctx.terminal?.open(
    // The same endpoint the lane's Chat | Terminal flip shows in place.
    { endpoint: { ...agentTerminalEndpoint(name, authority) } },
    // SHARED TERMINAL: the name carries the contract —
    // commands typed here explicitly run in the agent's context (claude:
    // `! <command>` executes in the agent's session/cwd and lands in its
    // context). Lens-owned; opens SPLIT so the session stays visible beside it.
    { title: `${name} — shared terminal`, placement: "split" },
  );
}

/** Guard and dispatch a Brief lifecycle verb. Agent-wide Kill/Evict/Delete
 * endpoints on the Gateway drop sessionId and target the whole agentId, so
 * session-pinned briefs and ambiguous multi-session rosters must refuse them. */
export async function dispatchAgentBriefLifecycle({
  ui,
  name,
  verb,
  authority,
  member,
  capturedGateway,
  gatewayUrl,
  refreshAfterLifecycle,
}: {
  ui: NexusUi;
  name: string;
  verb: AgentBriefLifecycleVerb;
  authority?: NexusSessionLaneAuthority;
  member: NexusMember | null;
  capturedGateway: string | null | undefined;
  gatewayUrl?: string;
  refreshAfterLifecycle?: (verb: AgentBriefLifecycleVerb) => Promise<void>;
}): Promise<void> {
  if (authority?.sessionId?.trim() || authority) {
    ui.ctx.fail(
      `nexus.${verb}(${name})`,
      new Error(
        "Agent-wide Kill and Evict lifecycle actions are disabled on a session-pinned brief",
      ),
    );
    return;
  }
  const current = ui.store.getSnapshot();
  const boundMember = ui.memberForAgent(name);
  const boundNode = remoteNodeOf(boundMember);
  const targetAgentId = boundMember?.agentId ?? member?.agentId;
  const sameAgentCount = targetAgentId
    ? current.members.filter(
        (candidate) =>
          candidate.agentId === targetAgentId &&
          (remoteNodeOf(candidate) ?? null) === (boundNode ?? null),
      ).length
    : 0;
  const identityChanged =
    Boolean(member?.agentId && boundMember?.agentId !== member.agentId) ||
    Boolean(member?.sessionId && boundMember?.sessionId !== member.sessionId) ||
    (remoteNodeOf(member) ?? null) !== (boundNode ?? null);
  if (
    current.gatewayOffline ||
    !capturedGateway ||
    current.status?.gatewayUrl !== capturedGateway ||
    (gatewayUrl && gatewayUrl !== capturedGateway) ||
    !boundMember ||
    identityChanged ||
    sameAgentCount > 1
  ) {
    ui.ctx.fail(
      `nexus.${verb}(${name})`,
      new Error("Agent brief no longer matches a unique captured Gateway and agent binding"),
    );
    return;
  }
  if (boundNode && !ui.isOwnerRemoteNode?.(boundNode)) {
    ui.ctx.fail(
      `nexus.${verb}(${name})`,
      new Error("Cannot run agent lifecycle actions on a non-owner remote peer agent"),
    );
    return;
  }
  try {
    if (verb === "kill_agent") {
      await ui.killAgent(
        boundMember.agentId ?? name,
        boundNode ? { node: boundNode } : undefined,
      );
    } else if (verb === "evict_agent" && typeof ui.evictAgent === "function") {
      await ui.evictAgent(boundMember.agentId ?? name, {
        name,
        ...(boundNode ? { node: boundNode } : {}),
      });
    } else {
      await ui.ctx.backend.invoke(verb, {
        name,
        ...(boundNode ? { node: boundNode } : {}),
      });
    }
    await refreshAfterLifecycle?.(verb);
  } catch (error) {
    ui.ctx.fail(`nexus.${verb}(${name})`, error);
    throw error;
  }
}

function isUniqueLivePinnedMember(
  member: NexusMember | null | undefined,
  members: readonly NexusMember[],
): boolean {
  if (!member || !isLivePresence(member.presence)) return false;
  const memberNode = remoteNodeOf(member) ?? null;
  return !members.some(
    (candidate) =>
      candidate.agentId === member.agentId &&
      (remoteNodeOf(candidate) ?? null) === memberNode &&
      candidate.sessionId !== member.sessionId &&
      isLivePresence(candidate.presence),
  );
}

function buildAgentBriefContract({
  ui,
  name,
  authority,
  gatewayUrl,
  isRemoteBrief = false,
  allowRemoteBriefActions = true,
  remoteBriefNode = null,
  liveSource,
  member,
  runtime,
  runtimePhase,
  runtimeInvalid,
  runtimes,
  liveSubagents,
  avatar,
  modelSnapshot,
  streamSnapshot,
  liveLane,
  queueMessages,
  hookRequests,
  artifacts,
  liveArtifacts,
  refreshAfterLifecycle,
  compactAbortRef,
  compactReservation,
  onAttach,
}: {
  ui: NexusUi;
  name: string;
  authority?: NexusSessionLaneAuthority;
  gatewayUrl?: string;
  isRemoteBrief?: boolean;
  allowRemoteBriefActions?: boolean;
  remoteBriefNode?: string | null;
  liveSource: boolean;
  member: NexusMember | null;
  runtime: NexusRuntime | null;
  runtimePhase?: RuntimeSnapshotState["phase"];
  runtimeInvalid?: boolean;
  runtimes: readonly NexusRuntime[] | null;
  liveSubagents: readonly NexusSubagent[];
  avatar: NexusAvatar;
  modelSnapshot: ReturnType<NexusUi["sessionModelSnapshot"]>;
  streamSnapshot: ReturnType<NexusUi["sessionStream"]["getSnapshot"]> | null;
  liveLane: string | null;
  queueMessages: ReturnType<NexusUi["queueProjection"]>["messages"];
  hookRequests: readonly LaneHookRequest[];
  artifacts: EgregoreBriefArtifacts | null;
  liveArtifacts: readonly SessionBriefArtifact[];
  refreshAfterLifecycle: (verb: LifecycleVerb) => Promise<void>;
  compactAbortRef?: { current: AbortController | null };
  compactReservation?: ReturnType<NexusUi["unresolvedCompactReservation"]>;
  onAttach?: () => void;
}): { contract: SessionBriefContract; facts: AgentBriefFacts } {
  const isPinnedBrief = Boolean(authority?.sessionId?.trim() || authority);
  const capturedGateway = ui.store.getSnapshot().status?.gatewayUrl;
  const requireCurrentBinding = () => {
    const current = ui.store.getSnapshot();
    const boundMember = ui.memberForAgent(name, authority);
    if (
      current.gatewayOffline ||
      !capturedGateway ||
      current.status?.gatewayUrl !== capturedGateway ||
      (gatewayUrl && gatewayUrl !== capturedGateway) ||
      (authority && !boundMember)
    ) {
      throw new Error("Agent brief no longer matches its captured Gateway and session binding");
    }
    if (isPinnedBrief && boundMember && !isUniqueLivePinnedMember(boundMember, current.members)) {
      throw new Error("Pinned session is no longer uniquely live on its captured binding");
    }
  };
  const exactRuntime = Boolean(
    runtime?.agentId &&
      runtime.agentId === member?.agentId &&
      runtime.runtimeId === member?.sessionId &&
      isLocalityCompatibleRuntime(member, runtime),
  );
  const factRuntime = isRemoteBrief && !exactRuntime ? null : runtime;
  const harness = harnessKind(exactRuntime ? factRuntime?.harness : member?.agent);
  const descriptor = harnessDescriptor(harness);
  const presence =
    ((runtimePhase === "ready" || isRemoteBrief) &&
    exactRuntime &&
    !isUnreachablePresence(member?.presence)
      ? factRuntime?.presence
      : undefined) ??
    member?.presence ??
    "offline";
  const effectiveMember =
    isRemoteBrief && member && presence !== member.presence
      ? { ...member, presence }
      : member;
  const connected = ui.store.getSnapshot().status?.connected;
  // Connectivity is presentation evidence, not permission to mutate durable presence.
  // Retain roster status only as explicitly historical when the live source cannot confirm it.
  const unavailable = !connected || runtimePhase === "disconnected" ? "disconnected"
    : runtimePhase === "unavailable" ? "connection unavailable"
    : runtimePhase === "awaitingSnapshot" ? "awaiting runtime snapshot"
    : runtimePhase === "ready" && !factRuntime ? "runtime absent" : undefined;
  const liveFacts = resolveBriefLiveFacts({
    member: effectiveMember,
    runtime: factRuntime,
    runtimePhase,
    runtimeInvalid,
    connected: Boolean(connected),
    liveSource,
    modelSnapshot,
    streamSnapshot,
    queueMessages,
    isQueueCommandDismissed: liveLane
      ? (id) => ui.sessionStream.isQueueCommandDismissed(liveLane, id)
      : undefined,
    hookRequests,
  });
  const lastSeen = factRuntime?.lastHeartbeat ?? factRuntime?.startedAt ?? null;
  const capabilities = factRuntime?.capabilities ?? [];
  const runLifecycle = (verb: LifecycleVerb) =>
    dispatchAgentBriefLifecycle({
      ui,
      name,
      verb,
      authority,
      member,
      capturedGateway,
      gatewayUrl,
      refreshAfterLifecycle,
    });
  // C18 entry criteria (inert): attach is exposed only for PTY runtimes that
  // advertise it. It lives on the Lifecycle storage row (not section-level
  // actions) because DetailCardView renders card actions only for cards WITHOUT
  // storage, and the Runtime card has storage.
  const attachAction =
    onAttach &&
    factRuntime &&
    offersAgentTerminal(factRuntime, isRemoteBrief, ui.store.getSnapshot().status) &&
    (!isPinnedBrief || isUniqueLivePinnedMember(member, ui.store.getSnapshot().members))
      ? {
          label: "Open terminal",
          tone: "normal" as const,
          run: () => {
            try { requireCurrentBinding(); onAttach?.(); }
            catch (error) { ui.ctx.fail(`nexus.attach(${name})`, error); }
          },
        }
      : null;

  const operatorStopped = isOperatorStoppedRuntime(factRuntime);
  const runtimeStopped = Boolean(
    operatorStopped ||
      ((runtimePhase === "ready" || isRemoteBrief) && exactRuntime && factRuntime &&
        (factRuntime.active === false ||
          (factRuntime as { stoppedAt?: number | null }).stoppedAt != null ||
          factRuntime.presence === "offline")),
  );
  const heroActivity = runtimeStopped ? "stopped"
    : liveFacts.compactionActive || liveFacts.turnActive ? "active" : undefined;
  const gatewayOfflineNow = Boolean(ui.store.getSnapshot().gatewayOffline);
  const lifecycleActions = gatewayOfflineNow || isPinnedBrief || !allowRemoteBriefActions
    ? []
    : [
        { label: "Stop", tone: "warn" as const, run: () => runLifecycle("kill_agent") },
        { label: "Evict", tone: "danger" as const, run: () => runLifecycle("evict_agent") },
      ];
  const permissionScope = (() => {
    const snap = ui.store.getSnapshot();
    const gw = capturedGateway ?? snap.status?.gatewayUrl ?? null;
    const writeAuth =
      liveSource &&
      !snap.gatewayOffline &&
      snap.status?.connected === true &&
      snap.status.writeAuthenticated === true;
    if (!writeAuth || !gw || !member?.agentId || !member?.sessionId) return null;
    const node = remoteBriefNode ?? authority?.node;
    return {
      gatewayUrl: gw,
      agentId: member.agentId,
      sessionId: member.sessionId,
      ...(node ? { node } : {}),
    };
  })();
  const facts: AgentBriefFacts = {
    live: liveFacts,
    harness,
    harnessName: descriptor?.name ?? member?.agent ?? harness,
    runtime: factRuntime,
    runtimeCount: runtimes ? runtimes.length : null,
    lastSeen,
    presence,
    connection: unavailable ?? null,
    operatorStopped,
    runtimeStopped,
    isPinned: isPinnedBrief,
    attach: gatewayOfflineNow ? null : (attachAction?.run ?? null),
    lifecycle: lifecycleActions,
    permissionScope,
    noCompactionSignal: NO_COMPACTION_SIGNAL_HARNESSES.has(harness),
    capabilities,
  };

  const contract: SessionBriefContract = {
    hero: {
      name,
      avatar: {
        kind: "custom",
        key: avatar.identity,
        node: <Identicon name={avatar.seed} />,
      },
      status: agentBriefHeroStatus(presence, unavailable, effectiveMember, lastSeen, heroActivity),
      // A-163 / A-166 (One home per fact): current model/effort and
      // project/folder live in the composer, not duplicated in the Brief hero.
      provenance: {
        id: harness,
        logo: { kind: "text", value: harnessLogoText(harness) },
        // Unknown harness: surface the RAW agent string, never mask it
        // behind a generic "other" label.
        title: descriptor?.name ?? member?.agent ?? "unknown",
      },
    },
    telemetry: liveFacts.telemetry,
    // Canonical telemetry owns numbers; Compact remains a separate guarded action.
    context: ui.store.getSnapshot().gatewayOffline
      ? {}
      : allowRemoteBriefActions
        ? {
            ...liveFacts.context,
            ...(compactReservation
              ? {
                  compactState:
                    compactReservation.status === "pending"
                      ? ("busy" as const)
                      : ("uncertain" as const),
                  compactTitle: compactReservation.reason,
                }
              : {}),
            compact: () => {
              if (compactReservation) {
                throw new CompactUncertainError(
                  compactReservation.clientCommandId,
                  compactReservation.reason,
                );
              }
              compactAbortRef?.current?.abort();
              const controller = new AbortController();
              if (compactAbortRef) compactAbortRef.current = controller;
              return compactLane(ui, name, member, capturedGateway, undefined, {
                signal: controller.signal,
                ...(remoteBriefNode ? { node: remoteBriefNode } : {}),
              });
            },
          }
        : { ...liveFacts.context },
    drilldown: {
      // Artifact feed = the plugin backend's PACT recording of this agent's
      // observed stream, projected through the SAME kernel command the
      // egregore brief uses (listSessionArtifacts).
      ...overlayLatestArtifacts(
        buildDrilldown(artifacts),
        liveArtifacts,
        liveFacts.turnActive,
      ),
      harnessLink: {
        label: `${descriptor?.name ?? harness} harness · status`,
        open: () =>
          ui.ctx.nav.openSurface(
            "nexus",
            { view: "harness-status", harness },
            { title: `${descriptor?.name ?? harness} harness` },
          ),
      },
      // Live activity priority: active compaction > waiting requests >
      // roster currentWork > active turn.
      live: liveFacts.liveActivity ? { label: liveFacts.liveActivity } : undefined,
    },
    tasks: {
      subagents: liveSubagents.map((subagent) => ({
        id: subagent.id,
        label: subagent.who,
        live: subagent.live,
        ...(subagent.task ? { detail: subagent.task } : {}),
        ...(subagent.model ? { model: subagent.model } : {}),
        startedAt: subagent.startedAt,
        open: () => {},
      })),
      background: [],
    },
    session: [
      {
        kind: "facts",
        id: "timeline",
        label: "Timeline",
        defaultOpen: true,
        rows: [
          { label: "Started", value: absTime(factRuntime?.startedAt) },
          { label: "Heartbeat", value: relTime(lastSeen) },
          {
            label: "Observed",
            value:
              liveFacts.telemetry?.rows.find((row) => row.observedAt)?.observedAt ??
              liveFacts.liveTag,
          },
        ],
      },
      {
        kind: "facts",
        id: "live-status",
        label: "Live status",
        meta: liveFacts.liveTag,
        defaultOpen: true,
        rows: liveFacts.liveStatusRows,
      },
      {
        kind: "chips",
        id: "tools",
        label: "Capabilities",
        items: capabilities.map((capability) => ({
          name: capability,
          on: true,
        })),
      },
    ],
    details: [
      {
        id: "live-status",
        title: "Live status",
        tag: liveFacts.liveTag,
        tone: liveFacts.waitingRequestsCount > 0 ? "warn" : "normal",
        rows: liveFacts.liveStatusRows,
      },
      ...(permissionScope
        ? [
            {
              id: "permissions",
              title: "Permissions",
              rows: [
                {
                  label: "Requests",
                  value: "Auto-approve permission requests",
                },
              ],
            },
          ]
        : []),
      {
        id: "runtime",
        title: "Runtime",
        rows: [
          { label: "Transport", value: factRuntime?.transport ?? "—", mono: true },
          { label: "Harness", value: descriptor?.name ?? harness },
          { label: "Heartbeat", value: relTime(lastSeen) },
          { label: "Started", value: absTime(factRuntime?.startedAt) },
          ...(operatorStopped
            ? [{ label: "Supervision", value: "Stopped by operator" }]
            : []),
          { label: "Runtimes", value: runtimes ? runtimes.length : "…" },
          ...(liveFacts.compactionLabel
            ? []
            : [{
                label: "Compaction",
                value: NO_COMPACTION_SIGNAL_HARNESSES.has(harness)
                  ? "Not reported by harness"
                  : liveFacts.liveAvailable
                    ? "idle"
                    : unavailable ?? "—",
              }]),
        ],
        storage: [
          {
            label: "Lifecycle",
            value: isPinnedBrief
              ? "Session-pinned view — agent-wide Stop and Evict are unavailable here"
              : "Session is persistent — Stop ends the process, Evict also releases the agent's slot",
            actions: [
              ...(attachAction && !gatewayOfflineNow ? [attachAction] : []),
              ...lifecycleActions,
            ],
          },
        ],
      },
    ],
  };
  return { contract, facts };
}

async function pollLifecycleProjection({
  ui,
  name,
  verb,
  beforeMember,
  beforeRuntimes,
  readRuntimes,
  setRuntimes,
}: {
  ui: NexusUi;
  name: string;
  verb: LifecycleVerb;
  beforeMember: NexusMember | null;
  beforeRuntimes: readonly NexusRuntime[] | null;
  readRuntimes: () => Promise<readonly NexusRuntime[]>;
  setRuntimes: (runtimes: readonly NexusRuntime[]) => void;
}): Promise<void> {
  const currentMember = () =>
    ui.store
      .getSnapshot()
      .members.find((candidate) => candidate.name === name) ?? null;

  const checkProjection = async (): Promise<boolean> => {
    const nextRuntimes = await readRuntimes();
    setRuntimes(nextRuntimes);
    return lifecycleProjectionChanged({
      verb,
      beforeMember,
      nextMember: currentMember(),
      beforeRuntimes,
      nextRuntimes,
    });
  };

  await ui.store.refresh();
  if (await checkProjection()) return;

  // Wait for push-driven store updates from lens.nexus/agents instead of
  // polling in a tight loop; do one bounded fallback refresh on timeout.
  const arrivedByPush = await new Promise<boolean>((resolve) => {
    let done = false;
    let checking = false;
    let pendingRecheck = false;
    let timer: number | undefined;
    let unsubscribe: (() => void) | undefined;
    const finish = (matched: boolean) => {
      if (done) return;
      done = true;
      if (timer !== undefined) window.clearTimeout(timer);
      unsubscribe?.();
      resolve(matched);
    };
    const runCheck = () => {
      if (done) return;
      if (checking) {
        pendingRecheck = true;
        return;
      }
      checking = true;
      pendingRecheck = false;
      void checkProjection()
        .then((matched) => {
          checking = false;
          if (matched) {
            finish(true);
            return;
          }
          if (pendingRecheck && !done) {
            runCheck();
          }
        })
        .catch(() => {
          checking = false;
          if (pendingRecheck && !done) {
            runCheck();
          }
        });
    };
    unsubscribe = ui.store.subscribe(runCheck);
    timer = window.setTimeout(() => finish(false), LIFECYCLE_SETTLE_TIMEOUT_MS);
  });

  if (!arrivedByPush) {
    await ui.store.refresh();
    await checkProjection();
  }
}

function lifecycleProjectionChanged({
  verb,
  beforeMember,
  nextMember,
  beforeRuntimes,
  nextRuntimes,
}: {
  verb: LifecycleVerb;
  beforeMember: NexusMember | null;
  nextMember: NexusMember | null;
  beforeRuntimes: readonly NexusRuntime[] | null;
  nextRuntimes: readonly NexusRuntime[];
}): boolean {
  if (verb === "delete_agent") return nextMember == null;
  if (beforeMember == null) return true;
  if (nextMember == null) return true;
  if (
    beforeMember.presence !== nextMember.presence ||
    beforeMember.sessionId !== nextMember.sessionId ||
    beforeMember.currentWork !== nextMember.currentWork
  ) {
    return true;
  }
  return runtimesChanged(beforeRuntimes, nextRuntimes);
}

function runtimesChanged(
  before: readonly NexusRuntime[] | null,
  after: readonly NexusRuntime[],
): boolean {
  if (before == null) return true;
  if (before.length !== after.length) return true;
  return after.some((runtime, index) => {
    const previous = before[index];
    return (
      previous?.runtimeId !== runtime.runtimeId ||
      previous?.agentId !== runtime.agentId ||
      previous?.presence !== runtime.presence ||
      previous?.lastHeartbeat !== runtime.lastHeartbeat
    );
  });
}

function harnessLogoText(harness: string): string {
  switch (harness) {
    case "claude":
      return "CL";
    case "codex":
      return "CX";
    case "opencode":
      return "OC";
    case "hermes":
      return "HE";
    default:
      return "NX";
  }
}

function formatPresenceLabel(presence: string): string {
  if (isSignInRequiredPresence(presence)) return SIGN_IN_REQUIRED_LABEL.toLowerCase();
  if (presence === "not_responding") return "not responding";
  if (presence === "busy" || presence === "idle" || presence === "online" || presence === "offline") {
    return presence;
  }
  return humanAgentStatusLabel(presence, presence).toLowerCase();
}

function agentBriefHeroStatus(
  presence: string,
  unavailable: string | undefined,
  member: NexusMember | null,
  lastSeen: number | null,
  activity: "stopped" | "active" | undefined,
): SessionBriefContract["hero"]["status"] {
  if (unavailable) {
    return {
      state: "unknown",
      label: `${unavailable} · ${member ? `last reported ${formatPresenceLabel(member.presence)}` : "presence unknown"}`,
    };
  }
  if (activity === "stopped") {
    return { state: "offline", label: `stopped · last reported ${formatPresenceLabel(presence)}` };
  }
  if (presence === "busy" || activity === "active") return { state: "running", label: "busy" };
  if (isLivePresence(presence)) return { state: "online", label: "online" };
  if (isSignInRequiredPresence(presence)) return { state: "warning", label: SIGN_IN_REQUIRED_LABEL };
  if (presence === "not_responding") return { state: "warning", label: "not responding" };
  if (presence === "offline") return { state: "offline", label: `offline · ${relTime(lastSeen)}` };
  return { state: "unknown", label: humanAgentStatusLabel(presence, "Status unavailable") };
}

function relTime(ms: number | null | undefined): string {
  if (!ms) return "no activity yet";
  const min = Math.round((Date.now() - ms) / 60000);
  if (min < 1) return "just now";
  if (min < 60) return `${min}m ago`;
  const h = Math.round(min / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

function absTime(ms: number | null | undefined): string {
  if (!ms) return "—";
  return new Date(ms).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}
