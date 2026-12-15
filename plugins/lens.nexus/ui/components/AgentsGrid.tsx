// Agent cards on harbor's real contract: identity (agent.show) + runtime rows
// (transport, heartbeat presence) + capability tags (attach inferred from
// pty transport until the declared capabilities[] lands).
import { useCallback, useRef, useSyncExternalStore } from "react";
import { Mail } from "lucide-react";
import { useNexusSnapshot } from "../hooks";
import type { NexusUi } from "../runtime";
import {
  harnessLabel,
  isLivePresence,
  isRemoteMember,
  isUnreachablePresence,
  memberShortName,
  remoteNodeOf,
  resolveAgentLiveSubagents,
  runtimeCapabilities,
  runtimeForMember,
  shortSession,
  visibleMembers,
} from "../model";
import {
  JobRoleIcon,
  jobRoleColorVar,
} from "@/ui/design/patterns/badges/jobRoleVisuals";
import {
  resolveJobRole,
  useJobRoles,
} from "@/stores/workbench/appChrome/jobRolesSettings";
import { SubagentListPopover } from "@/ui/features/subagents";
import { HarnessBadge, NodeBadge, Presence, RemoteMachineMark } from "../shared";
import { Identicon } from "../identicon";
import { isOwnerPeerLink, peerLinksLookupScopeKey, usePeerLinksMap } from "../linksApi";
import { avatarForMember } from "../store";
import { countWaitingMessagesDuringCompaction } from "../sessionStreamStore";
import {
  compactingTooltip,
  findExactRuntimeForMember,
  isRuntimeCompactionLive,
  waitingMessagesTooltip,
} from "./CompactingStrip";

const NOOP_SUBSCRIBE = () => () => {};

export function AgentsGrid({ ui }: { ui: NexusUi }) {
  const snapshot = useNexusSnapshot(ui.store);
  const offline = Boolean(snapshot.gatewayOffline);
  const jobRoles = useJobRoles();
  const compactionSubscribe = ui.sessionStream?.subscribeCompactionState;
  const getCompactionRevision = ui.sessionStream?.getCompactionLiveRevision;
  const streamSubscribe = ui.sessionStream?.subscribe ?? NOOP_SUBSCRIBE;
  const streamVersionRef = useRef(0);
  useSyncExternalStore(
    useCallback(
      (onStoreChange: () => void) =>
        compactionSubscribe
          ? compactionSubscribe(onStoreChange)
          : streamSubscribe(() => {
              streamVersionRef.current += 1;
              onStoreChange();
            }),
      [compactionSubscribe, streamSubscribe],
    ),
    () =>
      getCompactionRevision
        ? getCompactionRevision()
        : streamVersionRef.current,
    () => 0,
  );
  const members = visibleMembers(snapshot.members);
  const hasRemoteMembers = members.some(isRemoteMember);
  const peerLinks = usePeerLinksMap(
    ui.ctx?.backend,
    snapshot.status?.connected ? (snapshot.status.gatewayUrl ?? null) : null,
    peerLinksLookupScopeKey(
      snapshot.sourceEpoch,
      snapshot.status?.sourceGeneration,
      ui.store.cacheAuthority,
    ),
    hasRemoteMembers,
  );
  return (
    <div className="nx-agents-grid">
      {members.map((member) => {
        const exactRuntime = findExactRuntimeForMember(snapshot.runtimes, member);
        const runtime = exactRuntime ?? runtimeForMember(member, snapshot.runtimes);
        const subagents =
          offline || !isLivePresence(member.presence)
            ? []
            : resolveAgentLiveSubagents({ runtime, member });
        const compactionLive = isRuntimeCompactionLive({
          gatewayOffline: offline,
          connected: snapshot.status?.connected !== false,
          memberPresence: member.presence,
          runtime: exactRuntime,
        });
        const remoteNode = remoteNodeOf(member);
        const laneKey =
          compactionLive &&
          ui.sessionStream &&
          typeof ui.sessionLaneKey === "function"
            ? ui.sessionLaneKey(
                member.name,
                member.agentId && member.sessionId
                  ? {
                      agentId: member.agentId,
                      sessionId: member.sessionId,
                      ...(remoteNode ? { node: remoteNode } : {}),
                    }
                  : undefined,
              )
            : null;
        const laneStream = laneKey ? ui.sessionStream.getSnapshot(laneKey) : null;
        const activeCompaction = compactionLive
          ? (laneStream?.compaction.active ?? null)
          : null;
        const waitingCount =
          laneKey && laneStream && activeCompaction
            ? countWaitingMessagesDuringCompaction(laneStream, (id) =>
                ui.sessionStream.isQueueCommandDismissed(laneKey, id),
              )
            : 0;
        const unreachable = isUnreachablePresence(member.presence);
        const resolvedJobRole = resolveJobRole(jobRoles, member.jobRole);
        return (
          <div
            className="nx-agent-card"
            key={`${remoteNode ? `remote:${remoteNode}:` : ""}${member.agentId ?? "agent"}:${member.sessionId}`}
          >
            <div className="nx-agent-head">
              <span className="nx-agent-av nx-remote-av-wrap">
                <Identicon
                  name={avatarForMember(member, snapshot.avatars).seed}
                />
                <RemoteMachineMark node={remoteNode} />
              </span>
              <b title={member.name}>{remoteNode ? memberShortName(member) : member.name}</b>
              <NodeBadge node={remoteNode} />
              <HarnessBadge kind={member.agent} />
              {!offline && (
                <Presence
                  on={isLivePresence(member.presence)}
                  presence={member.presence}
                />
              )}
              {!offline && unreachable ? (
                <span
                  className="nx-unreachable-pill"
                  data-testid={`nexus-agent-card-unreachable-${member.name}`}
                >
                  Unreachable
                </span>
              ) : null}
              {activeCompaction ? (
                <span
                  className="nx-agent-card-compacting"
                  data-testid="nexus-agent-card-compacting"
                  title={compactingTooltip(activeCompaction.trigger)}
                >
                  <span
                    className="nx-compact-spin nx-agent-card-compact-spin"
                    aria-hidden="true"
                  />
                  <span>Compacting</span>
                  {waitingCount > 0 ? (
                    <span
                      className="nx-compact-wait nx-agent-card-compact-wait"
                      data-testid="nexus-agent-card-compacting-waiting"
                      title={waitingMessagesTooltip(waitingCount)}
                    >
                      <Mail className="nx-compact-wait-icon" aria-hidden="true" />
                      <span>{waitingCount}</span>
                    </span>
                  ) : null}
                </span>
              ) : null}
            </div>
            {resolvedJobRole ? (
              <div
                className="nx-agent-meta-line"
                data-testid={`nexus-agent-card-job-role-${member.name}`}
              >
                <span className="nx-agent-meta-role">
                  <span
                    className="nx-job-role-dot"
                    style={{ backgroundColor: jobRoleColorVar(resolvedJobRole.color) }}
                    aria-hidden="true"
                  />
                  <JobRoleIcon
                    icon={resolvedJobRole.icon}
                    size={11}
                    style={{ color: jobRoleColorVar(resolvedJobRole.color) }}
                  />
                  <span>{resolvedJobRole.label}</span>
                </span>
                {member.agent && member.agent !== "human" ? (
                  <>
                    <span className="nx-adp-sep" aria-hidden="true">·</span>
                    <span>{harnessLabel(member.agent)}</span>
                  </>
                ) : null}
                {runtime?.model ? (
                  <>
                    <span className="nx-adp-sep" aria-hidden="true">·</span>
                    <span className="nx-agent-meta-model">{runtime.model}</span>
                  </>
                ) : null}
              </div>
            ) : null}
            {!offline && <div className="nx-agent-work">
              {member.currentWork ??
                (member.presence === "busy" ? "Working" : "Idle")}
            </div>}
            {subagents.length > 0 ? (
              <div className="nx-agent-runtime">
                <SubagentListPopover
                  items={subagents}
                  triggerVariant="badge"
                  testId={`nexus-agent-card-subagents-${member.name}`}
                />
              </div>
            ) : null}
            <div className="nx-agent-foot">
              <button
                type="button"
                className="nx-ghostbtn"
                onClick={() =>
                  ui.openAgentSession(member.name, {
                    agentId: member.agentId ?? "",
                    sessionId: member.sessionId,
                    ...(remoteNode ? { node: remoteNode } : {}),
                  })
                }
              >
                {!isRemoteMember(member) ||
                isOwnerPeerLink(remoteNode ? peerLinks?.get(remoteNode) : null)
                  ? "Open session"
                  : "Open DM"}
              </button>
              <details className="nx-agent-tech">
                <summary>Details</summary>
                <div className="nx-agent-runtime">
                  <code>{shortSession(member.sessionId)}</code>
                  {runtime ? (
                    <span className="nx-lane-tag">{runtime.transport}</span>
                  ) : null}
                  {!offline && <span className="nx-caps">
                    {runtime
                      ? runtimeCapabilities(runtime).join(" · ")
                      : "prompt · observe"}
                  </span>}
                </div>
              </details>
            </div>
          </div>
        );
      })}
    </div>
  );
}
