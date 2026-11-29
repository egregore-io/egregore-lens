// Nexus agent-lane filler for the shared session brief renderer.
// HONEST DATA ONLY (Earl 2026-07-05): every value here comes from the gateway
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
  useState,
  useSyncExternalStore,
} from "react";
import {
  SessionBrief,
  buildDrilldown,
  useSessionArtifacts,
  type EgregoreBriefArtifacts,
  type SessionBriefArtifact,
  type SessionBriefContract,
} from "@/ui/features/sessionBrief";
import { requestExplorerFileOpen } from "@/stores/workbench/explorer";
import { FILES_SURFACE_ID } from "@/ui/features/files/filesSurface";
import { requestPaneActivation } from "@/ui/workbench/routing";
import type { SessionArtifactGroup } from "@/runtime/implementations/tauriCommands";
import type { NexusUi, NexusSessionLaneAuthority } from "./runtime";
import { avatarForMember, type NexusAvatar } from "./store";
import type { NexusMember, NexusRuntime, NexusThread } from "./model";
import {
  harnessKind,
  isLivePresence,
  memberIdentity,
  runtimeCapabilities,
  shortSession,
} from "./model";
import { useNexusSnapshot } from "./hooks";
import { Identicon } from "./identicon";
import {
  NO_COMPACTION_SIGNAL_HARNESSES,
  harnessDescriptor,
} from "./harnesses";
import {
  compactingTooltip,
  findExactRuntimeForMember,
  isRuntimeCompactionLive,
} from "./components/CompactingStrip";
import {
  countWaitingMessagesDuringCompaction,
  type NexusCompactionEpisode,
} from "./sessionStreamStore";
import {
  latestArtifactsFromStream,
  overlayLatestArtifacts,
} from "./liveArtifacts";
import { parseRuntimeModelReport } from "./runtimeTelemetry";
import { buildTelemetrySummary } from "./telemetryBrief";
import { useRuntimeSnapshot } from "./useRuntimeSnapshot";
import type { ExactAgentIdentity } from "./exactAgentSideChat";
import { agentTerminalEndpoint } from "./terminalEndpoint";
import type { RuntimeSnapshotState } from "./runtimeSnapshotState";
import { compactLane } from "./composerCompact";

type LifecycleVerb = "kill_agent" | "evict_agent" | "delete_agent";
const LIFECYCLE_REFRESH_ATTEMPTS = 5;
const LIFECYCLE_REFRESH_DELAY_MS = 200;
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
      for (const [slot, label] of [[report.responseReported, "response"], [report.turnSelected, "turn selection"], [report.configured, "configured"]] as const) {
        if (slot.status === "observed") return `${slot.observation.modelId} · ${label}${report.observerActive ? "" : " · historical"}`;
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
 * timestamps. Legacy gateways without `active` fall back to live
 * presence, then first row. */
export function selectRuntime(
  runtimes: readonly NexusRuntime[] | null | undefined,
): NexusRuntime | null {
  return (
    runtimes?.find((candidate) => candidate.active === true) ??
    runtimes?.find((candidate) => isLivePresence(candidate.presence)) ??
    runtimes?.[0] ??
    null
  );
}

export function AgentBrief({
  ui,
  name,
  authority,
  gatewayUrl,
  backLabel,
  onBack,
}: {
  ui: NexusUi;
  name: string;
  authority?: NexusSessionLaneAuthority;
  gatewayUrl?: string;
  backLabel?: string;
  onBack?: () => void;
}) {
  const snapshot = useNexusSnapshot(ui.store);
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
  const runtimeSnapshot = useRuntimeSnapshot(ui.ctx,
    snapshot.status?.connected && snapshot.status.gatewayUrl && member?.agentId && member.sessionId
      ? { gatewayUrl: snapshot.status.gatewayUrl, agentId: member.agentId, runtimeId: member.sessionId }
      : undefined);
  // A supported watch owns its complete snapshot, including authoritative absence.
  // REST is only the legacy-host fallback, never a source to refill an empty live list.
  const runtimes = runtimeSnapshot ? runtimeSnapshot.runtimes ?? null
    : runtimeRead.binding === readBinding ? runtimeRead.rows : null;
  const readRuntimes = useCallback(async (): Promise<
    readonly NexusRuntime[]
  > => {
    if (!liveSource) return [];
    try {
      const result = await ui.ctx.backend.invoke<{ runtimes: NexusRuntime[] }>(
        "agent_runtimes",
        { agentId: authority?.agentId ?? name },
      );
      return authority ? result.runtimes.filter(row => row.agentId === authority.agentId && row.runtimeId === authority.sessionId) : result.runtimes;
    } catch {
      return [];
    }
  }, [name, authority?.agentId, authority?.sessionId, liveSource, ui.ctx.backend, readBinding]);

  useEffect(() => {
    let cancelled = false;
    setRuntimes(null);
    void readRuntimes().then((result) => {
      if (!cancelled) setRuntimes(result);
    });
    return () => {
      cancelled = true;
    };
  }, [readRuntimes, setRuntimes]);

  const runtime = runtimeSnapshot ? runtimeSnapshot.runtime ?? null : selectRuntime(runtimes);

  // Reported state only — derived straight from live runtime telemetry.
  const model = agentModel(ui, member, runtime);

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
          }>("session_artifacts", args);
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
  const compactionLane =
    liveSource && artifactLane
      ? authority
        ? artifactLane
        : member?.agentId && member?.sessionId
          ? ui.sessionLaneKey(member.name, {
              agentId: member.agentId,
              sessionId: member.sessionId,
            })
          : artifactLane
      : null;
  const compactionStream = useSyncExternalStore(
    ui.sessionStream?.subscribe ?? NOOP_SUBSCRIBE,
    () =>
      compactionLane && ui.sessionStream
        ? ui.sessionStream.getSnapshot(compactionLane)
        : null,
    () => null,
  );
  const fleetRuntime = sourceCurrent
    ? findExactRuntimeForMember(snapshot.runtimes, member)
    : null;
  const compactionRuntime = runtimeSnapshot
    ? (runtimeSnapshot.runtime ?? null)
    : (runtime ?? fleetRuntime);
  const rawActiveCompaction = compactionStream?.compaction.active ?? null;
  const compactionLive = isRuntimeCompactionLive({
    gatewayOffline: snapshot.gatewayOffline,
    connected: snapshot.status?.connected === true && sourceCurrent,
    memberPresence: member?.presence,
    runtime: compactionRuntime,
    runtimePhase: runtimeSnapshot?.phase,
  });
  const compactionEpisodeLive = isRuntimeCompactionLive({
    gatewayOffline: snapshot.gatewayOffline,
    connected: snapshot.status?.connected === true && sourceCurrent,
    memberPresence: member?.presence,
    runtime: compactionRuntime,
    runtimePhase: runtimeSnapshot?.phase,
    activeEpisode: rawActiveCompaction,
    runtimeInvalidatedEpoch: runtimeSnapshot?.compactionInvalidatedEpoch,
  });
  const shouldInvalidateCachedCompaction = Boolean(
    compactionLane &&
      ui.sessionStream &&
      rawActiveCompaction &&
      !compactionEpisodeLive &&
      (runtimeSnapshot?.phase !== "awaitingSnapshot" ||
        (runtimeSnapshot?.compactionInvalidatedEpoch ?? 0) > 0 ||
        !liveSource ||
        snapshot.gatewayOffline === true ||
        snapshot.status?.connected === false ||
        (member != null && !isLivePresence(member.presence))),
  );
  useEffect(() => {
    if (shouldInvalidateCachedCompaction && compactionLane && ui.sessionStream) {
      ui.sessionStream.clearCompaction(compactionLane);
    }
  }, [compactionLane, shouldInvalidateCachedCompaction, ui.sessionStream]);
  const activeCompaction =
    liveSource && compactionEpisodeLive ? rawActiveCompaction : null;
  const compactionWaitingCount =
    compactionLane && compactionStream && activeCompaction && ui.sessionStream
      ? countWaitingMessagesDuringCompaction(compactionStream, (id) =>
          ui.sessionStream.isQueueCommandDismissed(compactionLane, id),
        )
      : 0;
  const liveArtifactRevision = useSyncExternalStore(
    ui.sessionStream.subscribe,
    () => artifactLane ? ui.sessionStream.getArtifactRevision(artifactLane) : 0,
    () => artifactLane ? ui.sessionStream.getArtifactRevision(artifactLane) : 0,
  );
  const openLiveArtifact = useCallback((path: string) => {
    requestPaneActivation(FILES_SURFACE_ID);
    requestExplorerFileOpen(path);
  }, []);
  const liveArtifactProjection = useMemo(() => {
    if (!artifactLane) return { artifacts: [], turnActive: false };
    const stream = ui.sessionStream.getSnapshot(artifactLane);
    return {
      artifacts: latestArtifactsFromStream(
        [...stream.rows.values()],
        openLiveArtifact,
      ),
      turnActive: stream.turnActive,
    };
  }, [liveArtifactRevision, artifactLane, openLiveArtifact, ui.sessionStream]);

  const terminalGateway = snapshot.status?.connected && sourceCurrent ? snapshot.status.gatewayUrl : null;
  const terminalAgentId = member?.agentId;
  const terminalSessionId = member?.sessionId;
  const contract = useMemo(
    () =>
      buildAgentBriefContract({
        ui,
        name: displayName,
        authority,
        gatewayUrl,
        member,
        runtime,
        runtimePhase: runtimeSnapshot?.phase,
        runtimes,
        avatar,
        model,
        threads: snapshot.threads,
        artifacts,
        liveArtifacts: liveArtifactProjection.artifacts,
        turnActive: liveArtifactProjection.turnActive,
        activeCompaction,
        compactionLive,
        compactionWaitingCount,
        refreshAfterLifecycle,
        onAttach: terminalGateway && terminalAgentId && terminalSessionId
          ? () => openAgentTerminal(ui, displayName, {
              agentId: terminalAgentId, sessionId: terminalSessionId, gatewayUrl: terminalGateway,
            })
          : undefined,
      }),
    [
      artifacts,
      avatar,
      member,
      model,
      name,
      displayName,
      authority?.agentId,
      authority?.sessionId,
      gatewayUrl,
      sourceCurrent,
      liveArtifactProjection,
      activeCompaction,
      compactionLive,
      compactionWaitingCount,
      terminalGateway,
      terminalAgentId,
      terminalSessionId,
      refreshAfterLifecycle,
      runtime,
      runtimeSnapshot?.phase,
      runtimes,
      snapshot.threads,
      snapshot.status?.gatewayUrl,
      snapshot.status?.connected,
      ui,
    ],
  );

  return (
    <SessionBrief
      contract={contract}
      backLabel={backLabel}
      onBack={onBack}
      testId="nexus-agent-brief"
    />
  );
}

export function openAgentTerminal(ui: NexusUi, name: string, authority?: ExactAgentIdentity): void {
  ui.ctx.terminal?.open(
    // The same endpoint the lane's Chat | Terminal flip shows in place.
    { endpoint: { ...agentTerminalEndpoint(name, authority) } },
    // SHARED TERMINAL (Earl 2026-07-11): the name carries the contract —
    // commands typed here explicitly run in the agent's context (claude:
    // `! <command>` executes in the agent's session/cwd and lands in its
    // context). Lens-owned; opens SPLIT so the session stays visible beside it.
    { title: `${name} — shared terminal`, placement: "split" },
  );
}

function buildAgentBriefContract({
  ui,
  name,
  authority,
  gatewayUrl,
  member,
  runtime,
  runtimePhase,
  runtimes,
  avatar,
  model,
  threads,
  artifacts,
  liveArtifacts,
  turnActive,
  activeCompaction,
  compactionLive,
  compactionWaitingCount,
  refreshAfterLifecycle,
  onAttach,
}: {
  ui: NexusUi;
  name: string;
  authority?: NexusSessionLaneAuthority;
  gatewayUrl?: string;
  member: NexusMember | null;
  runtime: NexusRuntime | null;
  runtimePhase?: RuntimeSnapshotState["phase"];
  runtimes: readonly NexusRuntime[] | null;
  avatar: NexusAvatar;
  model: string | null;
  threads: readonly NexusThread[];
  artifacts: EgregoreBriefArtifacts | null;
  liveArtifacts: readonly SessionBriefArtifact[];
  turnActive: boolean;
  activeCompaction: NexusCompactionEpisode | null;
  compactionLive: boolean;
  compactionWaitingCount: number;
  refreshAfterLifecycle: (verb: LifecycleVerb) => Promise<void>;
  onAttach?: () => void;
}): SessionBriefContract {
  const capturedGateway = ui.store.getSnapshot().status?.gatewayUrl;
  const requireCurrentBinding = () => {
    const current = ui.store.getSnapshot();
    if (current.gatewayOffline || !capturedGateway || current.status?.gatewayUrl !== capturedGateway ||
        (gatewayUrl && gatewayUrl !== capturedGateway) ||
        (authority && !ui.memberForAgent(name, authority))) {
      throw new Error("Agent brief no longer matches its captured Gateway and session binding");
    }
  };
  const exactRuntime = runtime?.agentId && runtime.agentId === member?.agentId && runtime.runtimeId === member?.sessionId;
  const harness = harnessKind(exactRuntime ? runtime?.harness : member?.agent);
  const descriptor = harnessDescriptor(harness);
  const presence = member?.presence ?? "offline";
  const live = isLivePresence(presence);
  const connected = ui.store.getSnapshot().status?.connected;
  // Connectivity is presentation evidence, not permission to mutate durable presence.
  // Retain roster status only as explicitly historical when the live source cannot confirm it.
  const unavailable = !connected || runtimePhase === "disconnected" ? "disconnected"
    : runtimePhase === "unavailable" ? "connection unavailable"
    : runtimePhase === "awaitingSnapshot" ? "awaiting runtime snapshot"
    : runtimePhase === "ready" && !runtime ? "runtime absent" : undefined;
  const compactionShown = !unavailable && compactionLive ? activeCompaction : null;
  let telemetry: SessionBriefContract["telemetry"];
  if (runtime?.modelReport != null && member?.agentId && member.sessionId
      && runtime.agentId === member.agentId && runtime.runtimeId === member.sessionId) {
    try {
      const report = parseRuntimeModelReport(runtime.modelReport);
      telemetry = buildTelemetrySummary(report.telemetry, !connected ? "disconnected"
        : runtimePhase && runtimePhase !== "ready" ? runtimePhase
        : !live || runtime.active === false || !isLivePresence(runtime.presence) || !report.observerActive
          ? "stale" : runtimePhase === "ready" ? "connected" : "snapshot");
    } catch {
      telemetry = { rows: buildTelemetrySummary(undefined).rows.map((row) => ({ ...row, status: "invalid" })) };
    }
  }
  if (!telemetry && runtimePhase) {
    telemetry = buildTelemetrySummary(undefined, runtimePhase === "ready" ? "connected" : runtimePhase);
  }
  const lastSeen = runtime?.lastHeartbeat ?? runtime?.startedAt ?? null;
  const joinedThreads = threads.filter((thread) =>
    thread.members.includes(name),
  );
  const cwd = runtime?.cwd ?? null;
  const capabilities = runtime?.capabilities ?? [];
  const runLifecycle = async (verb: LifecycleVerb) => {
    try {
      requireCurrentBinding();
    } catch (error) {
      // Detail-card actions are fire-and-forget; report the rejected binding
      // here without leaking an unhandled rejection or dispatching a command.
      ui.ctx.fail(`nexus.${verb}(${name})`, error);
      return;
    }
    try {
      if (verb === "kill_agent") {
        await ui.killAgent(authority?.agentId ?? member?.agentId ?? name);
      } else {
        await ui.ctx.backend.invoke(verb, { name: authority?.agentId ?? name });
      }
      await refreshAfterLifecycle(verb);
    } catch (error) {
      ui.ctx.fail(`nexus.${verb}(${name})`, error);
      throw error;
    }
  };
  // C18 entry criteria (inert): attach is exposed only for PTY runtimes that
  // advertise it. It lives on the Lifecycle storage row (not section-level
  // actions) because DetailCardView renders card actions only for cards WITHOUT
  // storage, and the Runtime card has storage.
  const attachAction =
    onAttach && runtime && runtimeCapabilities(runtime).includes("attach")
      ? {
          label: "Open terminal",
          tone: "normal" as const,
          run: () => {
            try { requireCurrentBinding(); onAttach?.(); }
            catch (error) { ui.ctx.fail(`nexus.attach(${name})`, error); }
          },
        }
      : null;

  return {
    hero: {
      name,
      avatar: {
        kind: "custom",
        key: avatar.identity,
        node: <Identicon name={avatar.seed} />,
      },
      status: {
        state: unavailable ? "unknown" : presence === "busy" ? "running" : live ? "online" : "offline",
        label:
          unavailable ? `${unavailable} · ${member ? `last reported ${presence}` : "presence unknown"}`
          : presence === "busy"
            ? "busy"
            : live
              ? "online"
              : `offline · ${relTime(lastSeen)}`,
      },
      // Reported state only: absent telemetry renders as "not reported".
      // No switcher — there is no real model-switch command, and a picker
      // that writes local storage would fabricate state the runtime never
      // acknowledged.
      model: { id: model ?? "not reported" },
      project: member?.project ?? projectFromCwd(cwd),
      worktree: worktreeFromCwd(cwd),
      provenance: {
        id: harness,
        logo: { kind: "text", value: harnessLogoText(harness) },
        // Unknown harness: surface the RAW agent string, never mask it
        // behind a generic "other" label.
        title: descriptor?.name ?? member?.agent ?? "unknown",
      },
    },
    telemetry,
    // Canonical telemetry owns numbers; Compact remains a separate guarded action.
    context: ui.store.getSnapshot().gatewayOffline ? {} : {
      compact: () => compactLane(ui, name, member, capturedGateway),
    },
    drilldown: {
      // Artifact feed = the plugin backend's PACT recording of this agent's
      // observed stream, projected through the SAME kernel command the
      // egregore brief uses (listSessionArtifacts).
      ...overlayLatestArtifacts(
        buildDrilldown(artifacts),
        liveArtifacts,
        turnActive,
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
      // currentWork is the roster's real activity line; the gateway does not
      // report when the turn started, so no elapsed clock. Active compaction
      // takes precedence over generic currentWork while compacting.
      live: compactionShown
        ? {
            label:
              compactionWaitingCount > 0
                ? `${compactingTooltip(compactionShown.trigger)} · ${compactionWaitingCount} waiting`
                : compactingTooltip(compactionShown.trigger),
          }
        : live && member?.currentWork
          ? { label: member.currentWork }
          : undefined,
    },
    tasks: {
      subagents: [],
      background: [],
    },
    session: [
      {
        kind: "chips",
        id: "tools",
        label: "Capabilities",
        items: capabilities.map((capability) => ({
          name: capability,
          on: true,
        })),
      },
      {
        kind: "chips",
        id: "threads",
        label: "Threads joined",
        items: joinedThreads.map((thread) => ({
          name: `#${thread.name}`,
          on: true,
        })),
      },
    ],
    details: [
      {
        id: "profile",
        title: "Profile",
        rows: [
          { label: "Model", value: model, mono: true },
          { label: "Role", value: member?.role ?? "unassigned" },
          { label: "Project", value: member?.project ?? projectFromCwd(cwd) },
          {
            label: "Identity",
            value: member ? memberIdentity(member) : name,
            mono: true,
          },
          {
            label: "Worktrees",
            value: cwd ? `${worktreeFromCwd(cwd)} · current` : "—",
          },
        ],
      },
      {
        id: "runtime",
        title: "Runtime",
        rows: [
          {
            label: "Session",
            value: shortSession(member?.sessionId ?? ""),
            mono: true,
          },
          { label: "Transport", value: runtime?.transport ?? "—", mono: true },
          { label: "Harness", value: descriptor?.name ?? harness },
          { label: "Heartbeat", value: relTime(lastSeen) },
          { label: "Started", value: absTime(runtime?.startedAt) },
          { label: "Runtimes", value: runtimes ? runtimes.length : "…" },
          {
            label: "Compaction",
            value: NO_COMPACTION_SIGNAL_HARNESSES.has(harness)
              ? "not reported by harness"
              : compactionShown
                ? `Compacting (${compactionShown.trigger ?? "live"})${compactionWaitingCount > 0 ? ` · ${compactionWaitingCount} waiting` : ""}`
                : !unavailable && compactionLive && live
                  ? "idle"
                  : unavailable ?? "—",
          },
        ],
        storage: [
          {
            label: "Folder",
            value: cwd ?? "—",
            mono: true,
          },
          {
            label: "Lifecycle",
            value:
              "session is durable — kill stops the process, evict also drops the runtime seat",
            actions: ui.store.getSnapshot().gatewayOffline ? [] : [
              ...(attachAction ? [attachAction] : []),
              {
                label: "Kill",
                tone: "warn",
                run: () => runLifecycle("kill_agent"),
              },
              {
                label: "Evict",
                tone: "danger",
                run: () => runLifecycle("evict_agent"),
              },
            ],
          },
        ],
      },
    ],
  };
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
  for (let attempt = 0; attempt < LIFECYCLE_REFRESH_ATTEMPTS; attempt += 1) {
    await ui.store.refresh();
    const nextRuntimes = await readRuntimes();
    setRuntimes(nextRuntimes);
    const nextMember =
      ui.store
        .getSnapshot()
        .members.find((candidate) => candidate.name === name) ?? null;
    if (
      lifecycleProjectionChanged({
        verb,
        beforeMember,
        nextMember,
        beforeRuntimes,
        nextRuntimes,
      })
    ) {
      return;
    }
    if (attempt < LIFECYCLE_REFRESH_ATTEMPTS - 1) {
      await delay(LIFECYCLE_REFRESH_DELAY_MS);
    }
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

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function projectFromCwd(cwd: string | null | undefined): string {
  if (!cwd) return "—";
  const parts = cwd.split("/").filter(Boolean);
  const projects = parts.lastIndexOf("Projects");
  if (projects >= 0 && parts[projects + 1]) return parts[projects + 1]!;
  return parts.at(-1) ?? "—";
}

function worktreeFromCwd(cwd: string | null | undefined): string {
  if (!cwd) return "—";
  return cwd.split("/").filter(Boolean).at(-1) ?? "—";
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
