// T-638: Details-only hover peek for rail agent lists (both Nexus rail and
// left-rail project agent lists). Shows identity, harness/model, state + last
// seen, current task, project, and subagents/usage at a glance — never the
// mention chat peek (no transcript, no composer, no session observer).
import { useState, type ReactElement } from "react";
import {
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
} from "@/ui/design/primitives/overlays";
import {
  harnessLabel,
  isLivePresence,
  isLocalityCompatibleRuntime,
  isRemoteMember,
  isUnreachablePresence,
  isWaitingPresence,
  memberShortName,
  remoteNodeOf,
  resolveAgentLiveSubagents,
  type NexusMember,
  type NexusRuntime,
  type NexusSubagent,
} from "../model";
import { Identicon } from "../identicon";
import { HarnessBadge, NodeBadge } from "../shared";
import type { PluginContext } from "../plugin-api";
import type { NexusCompactionEpisode } from "../sessionStreamStore";
import { useRuntimeSnapshot } from "../useRuntimeSnapshot";
import { parseRuntimeModelReport } from "../runtimeTelemetry";
import { selectObservedModelSlot } from "../briefLiveFacts";
import { buildTelemetrySummary } from "../telemetryBrief";
import { isRuntimeCompactionLive } from "./CompactingStrip";

export interface AgentDetailsPeekProps {
  member: NexusMember;
  runtime?: NexusRuntime | null;
  avatarSeed?: string;
  gatewayUrl?: string | null;
  offline?: boolean;
  waitingOnYou?: boolean;
  waitingRequests?: number;
  compaction?: NexusCompactionEpisode | null;
  subagents?: readonly NexusSubagent[];
  isManager?: boolean;
  /** Optional plugin ctx for live runtime-snapshot telemetry ONLY while hovered. */
  ctx?: Pick<PluginContext, "events" | "backend" | "fail"> | null;
  sourceEpoch?: number;
  /** External close signal (for example when opening the row's context menu). */
  suppressOpen?: boolean;
  children: ReactElement;
}

function formatLastSeen(timestamp: number | null | undefined, now = Date.now()): string | null {
  if (typeof timestamp !== "number" || !Number.isFinite(timestamp) || timestamp <= 0) {
    return null;
  }
  const deltaSec = Math.max(0, Math.floor((now - timestamp) / 1000));
  if (deltaSec < 60) return "just now";
  const mins = Math.floor(deltaSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

function projectFromCwd(cwd: string | null | undefined): string | null {
  const trimmed = cwd?.trim();
  if (!trimmed) return null;
  const segments = trimmed.split(/[\\/]+/).filter(Boolean);
  return segments.length > 0 ? segments[segments.length - 1]! : null;
}

function isExactRuntimeForMember(
  member: NexusMember,
  runtime: NexusRuntime | null | undefined,
): runtime is NexusRuntime {
  if (!isLocalityCompatibleRuntime(member, runtime)) return false;
  const memberAgentId = member.agentId?.trim() ?? "";
  const memberSessionId = member.sessionId?.trim() ?? "";
  if (!memberAgentId || !memberSessionId) return false;
  return (
    runtime.agentId === memberAgentId &&
    runtime.runtimeId === memberSessionId
  );
}

function reportedModelFromRuntime(
  member: NexusMember,
  runtime: NexusRuntime | null | undefined,
): string | null {
  if (!isExactRuntimeForMember(member, runtime)) return null;
  if (runtime.modelReport != null) {
    try {
      const report = parseRuntimeModelReport(runtime.modelReport);
      const observed = selectObservedModelSlot(report);
      if (observed) return observed.modelId;
    } catch {
      return null;
    }
    return null;
  }
  const live = runtime.model?.trim();
  return live || null;
}

function deriveState(input: {
  offline: boolean;
  waitingOnYou: boolean;
  waitingRequests: number;
  compaction: NexusCompactionEpisode | null;
  presence: string;
  stopped: boolean;
}): { tone: "waiting" | "compacting" | "busy" | "online" | "offline"; label: string } {
  if (input.offline) return { tone: "offline", label: "Gateway offline" };
  if (isUnreachablePresence(input.presence)) {
    return { tone: "waiting", label: "Unreachable" };
  }
  if (input.waitingOnYou || isWaitingPresence(input.presence)) {
    return {
      tone: "waiting",
      label: input.waitingRequests > 1 ? `Waiting on you (${input.waitingRequests})` : "Waiting on you",
    };
  }
  if (input.compaction) return { tone: "compacting", label: "Compacting" };
  if (input.stopped || input.presence === "offline") return { tone: "offline", label: "Offline" };
  if (input.presence === "busy") return { tone: "busy", label: "Working" };
  if (isLivePresence(input.presence)) return { tone: "online", label: "Online" };
  return { tone: "offline", label: input.presence || "Unknown" };
}

function formatSubagentsSummary(subagents: readonly NexusSubagent[]): string {
  if (subagents.length === 0) return "None";
  const countLabel = `${subagents.length} running`;
  const names = subagents
    .map((item) => item.who?.trim() || item.task?.trim() || item.id)
    .filter(Boolean)
    .slice(0, 2);
  if (names.length === 0) return countLabel;
  const extra = subagents.length > names.length ? ` +${subagents.length - names.length}` : "";
  return `${countLabel} · ${names.join(", ")}${extra}`;
}

function AgentDetailsPeekBody({
  member,
  runtime = null,
  avatarSeed,
  gatewayUrl = null,
  offline = false,
  waitingOnYou = false,
  waitingRequests = 0,
  compaction = null,
  subagents,
  isManager = false,
  ctx = null,
  sourceEpoch,
}: Omit<AgentDetailsPeekProps, "children" | "suppressOpen">) {
  const exactRuntime = isExactRuntimeForMember(member, runtime) ? runtime : null;
  const remoteAgent = isRemoteMember(member);
  const binding =
    !offline &&
    !remoteAgent &&
    ctx &&
    gatewayUrl?.trim() &&
    member.agentId?.trim() &&
    member.sessionId?.trim()
      ? {
          gatewayUrl: gatewayUrl.trim(),
          agentId: member.agentId.trim(),
          runtimeId: member.sessionId.trim(),
        }
      : undefined;
  const runtimeSnapshot = useRuntimeSnapshot(
    ctx ?? ({} as Pick<PluginContext, "events" | "backend" | "fail">),
    ctx ? binding : undefined,
    sourceEpoch,
  );
  const liveSnapshotReady = Boolean(
    !offline &&
      runtimeSnapshot &&
      runtimeSnapshot.phase === "ready" &&
      !runtimeSnapshot.closed &&
      !runtimeSnapshot.awaitingRecovery,
  );
  const snapshotDegraded = Boolean(
    !offline &&
      runtimeSnapshot &&
      (runtimeSnapshot.closed ||
        runtimeSnapshot.phase === "disconnected" ||
        runtimeSnapshot.phase === "unavailable" ||
        runtimeSnapshot.awaitingRecovery),
  );
  const liveSnapshotObserved = Boolean(
    liveSnapshotReady &&
      (runtimeSnapshot?.runtime !== undefined ||
        runtimeSnapshot?.runtimes !== undefined),
  );
  const liveRuntime =
    liveSnapshotReady &&
    runtimeSnapshot?.runtime &&
    runtimeSnapshot.runtime.agentId === member.agentId?.trim() &&
    runtimeSnapshot.runtime.runtimeId === member.sessionId?.trim()
      ? runtimeSnapshot.runtime
      : null;
  const modelReport =
    liveSnapshotReady && liveRuntime ? runtimeSnapshot?.report.report ?? null : null;

  const liveObservedModel = modelReport
    ? selectObservedModelSlot(modelReport)?.modelId ?? null
    : null;
  const model = snapshotDegraded
    ? null
    : liveSnapshotObserved
      ? liveObservedModel
      : reportedModelFromRuntime(member, exactRuntime);

  const harnessRaw = member.agent?.trim() ?? "";
  const harnessText =
    harnessRaw && harnessRaw !== "human" ? harnessLabel(harnessRaw) : harnessRaw || null;

  const stopped = Boolean(
    liveSnapshotObserved
      ? !liveRuntime ||
          liveRuntime.active === false ||
          liveRuntime.stoppedAt != null ||
          liveRuntime.presence === "offline"
      : !snapshotDegraded &&
          exactRuntime &&
          (exactRuntime.active === false ||
            exactRuntime.stoppedAt != null ||
            exactRuntime.presence === "offline"),
  );
  const effectivePresence = liveRuntime?.presence ?? member.presence;
  const effectiveCompaction =
    compaction &&
    !runtimeSnapshot?.report.invalid &&
    isRuntimeCompactionLive({
      gatewayOffline: offline,
      memberPresence: effectivePresence,
      runtime: runtimeSnapshot ? liveRuntime : exactRuntime,
      runtimePhase: runtimeSnapshot
        ? runtimeSnapshot.closed
          ? "disconnected"
          : runtimeSnapshot.awaitingRecovery && runtimeSnapshot.phase === "ready"
            ? "unavailable"
            : runtimeSnapshot.phase
        : undefined,
      runtimeInvalidatedEpoch: runtimeSnapshot?.compactionInvalidatedEpoch,
      activeEpisode: compaction,
    })
      ? compaction
      : null;
  const state = deriveState({
    offline,
    waitingOnYou,
    waitingRequests,
    compaction: effectiveCompaction,
    presence: effectivePresence,
    stopped,
  });

  const lastSeenTs =
    liveRuntime?.lastHeartbeat ??
    liveRuntime?.startedAt ??
    (!snapshotDegraded ? exactRuntime?.lastHeartbeat ?? exactRuntime?.startedAt ?? null : null);
  const lastSeenLabel = formatLastSeen(lastSeenTs);

  const currentTask = !offline ? member.currentWork?.trim() || null : null;
  const project =
    member.project?.trim() ||
    projectFromCwd(liveRuntime?.cwd ?? (!snapshotDegraded ? exactRuntime?.cwd : null)) ||
    null;

  const effectiveSubagents = (() => {
    if (offline || snapshotDegraded) return [];
    if (liveSnapshotObserved) {
      return resolveAgentLiveSubagents({
        runtime: liveRuntime,
        runtimePhase: "ready",
        runtimeAwaitingRecovery: false,
        fleetRuntime: exactRuntime,
        member,
      });
    }
    if (runtimeSnapshot) {
      return resolveAgentLiveSubagents({
        runtime: null,
        runtimePhase: runtimeSnapshot.closed
          ? "disconnected"
          : runtimeSnapshot.phase,
        runtimeAwaitingRecovery: runtimeSnapshot.awaitingRecovery,
        fleetRuntime: exactRuntime,
        member,
      });
    }
    if (subagents !== undefined) {
      return isLivePresence(effectivePresence) ? [...subagents] : [];
    }
    return isLivePresence(effectivePresence)
      ? resolveAgentLiveSubagents({
          runtime: exactRuntime,
          member,
        })
      : [];
  })();

  const telemetry =
    !offline && liveSnapshotReady && modelReport?.telemetry
      ? buildTelemetrySummary(modelReport.telemetry)
      : null;
  const usageHighlights = (telemetry?.rows ?? [])
    .filter((row) => row.status === "observed" && row.summary)
    .map((row) => ({ id: row.id, label: row.label, summary: row.summary! }));

  return (
    <div
      className="nx-adp"
      data-testid="nexus-agent-details-peek"
      role="region"
      aria-label={`${member.name} details`}
    >
      <div className="nx-adp-head">
        <span className="nx-adp-avatar" aria-hidden="true">
          <Identicon name={avatarSeed ?? member.name} />
        </span>
        <div className="nx-adp-identity">
          <div className="nx-adp-title-row">
            <span className="nx-adp-name" title={member.name}>
              {remoteNodeOf(member) ? memberShortName(member) : member.name}
            </span>
            <NodeBadge node={remoteNodeOf(member)} />
            {isManager ? <span className="nx-adp-tag">PM</span> : null}
            {member.role?.trim() ? (
              <span className="nx-adp-tag">{member.role.trim()}</span>
            ) : null}
          </div>
          {(harnessText || model) ? (
            <div className="nx-adp-subrow">
              {harnessRaw && harnessRaw !== "human" ? (
                <HarnessBadge kind={harnessRaw} />
              ) : null}
              {harnessText ? (
                <span className="nx-adp-harness">{harnessText}</span>
              ) : null}
              {model ? (
                <>
                  {harnessText ? <span className="nx-adp-sep" aria-hidden="true">·</span> : null}
                  <span className="nx-adp-model" title={model}>{model}</span>
                </>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>

      <div className="nx-adp-state-row">
        <span className="nx-adp-dot" data-state={state.tone} aria-hidden="true" />
        <span className="nx-adp-state-label">{state.label}</span>
        {lastSeenLabel ? (
          <>
            <span className="nx-adp-sep" aria-hidden="true">·</span>
            <span className="nx-adp-last-seen">Last seen {lastSeenLabel}</span>
          </>
        ) : null}
      </div>

      {currentTask ? (
        <div className="nx-adp-task">
          <span className="nx-adp-label">Current task</span>
          <span className="nx-adp-task-text">{currentTask}</span>
        </div>
      ) : null}

      <dl className="nx-adp-meta">
        {project ? (
          <div className="nx-adp-meta-row">
            <dt className="nx-adp-label">Project</dt>
            <dd className="nx-adp-value">{project}</dd>
          </div>
        ) : null}
        <div className="nx-adp-meta-row">
          <dt className="nx-adp-label">Subagents</dt>
          <dd className="nx-adp-value">{formatSubagentsSummary(effectiveSubagents)}</dd>
        </div>
        {usageHighlights.length > 0 ? (
          usageHighlights.map((item) => (
            <div className="nx-adp-meta-row" key={item.id}>
              <dt className="nx-adp-label">{item.label}</dt>
              <dd className="nx-adp-value">{item.summary}</dd>
            </div>
          ))
        ) : (
          <div className="nx-adp-meta-row">
            <dt className="nx-adp-label">Usage</dt>
            <dd
              className="nx-adp-value nx-adp-muted"
              data-telemetry-status={snapshotDegraded ? "unavailable" : "not-reported"}
            >
              {snapshotDegraded ? "Live telemetry unavailable" : "Not reported"}
            </dd>
          </div>
        )}
      </dl>
    </div>
  );
}

export function AgentDetailsPeek({
  suppressOpen = false,
  children,
  ...bodyProps
}: AgentDetailsPeekProps) {
  const [open, setOpen] = useState(false);
  const effectiveOpen = open && !suppressOpen;

  return (
    <HoverCard
      open={effectiveOpen}
      onOpenChange={(next) => {
        if (suppressOpen && next) return;
        setOpen(next);
      }}
    >
      <HoverCardTrigger
        asChild
        onContextMenu={() => setOpen(false)}
      >
        <span className="nx-adp-trigger">{children}</span>
      </HoverCardTrigger>
      {effectiveOpen ? (
        <HoverCardContent
          side="right"
          align="start"
          sideOffset={8}
          className="nx-agent-details-peek-popover"
        >
          <AgentDetailsPeekBody {...bodyProps} />
        </HoverCardContent>
      ) : null}
    </HoverCard>
  );
}
