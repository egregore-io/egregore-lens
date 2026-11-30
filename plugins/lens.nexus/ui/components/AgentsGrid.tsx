// Agent cards on harbor's real contract: identity (agent.show) + runtime rows
// (transport, heartbeat presence) + capability tags (attach inferred from
// pty transport until the declared capabilities[] lands).
import { useCallback, useRef, useSyncExternalStore } from "react";
import { Mail } from "lucide-react";
import { useNexusSnapshot } from "../hooks";
import type { NexusUi } from "../runtime";
import {
  isLivePresence,
  resolveAgentLiveSubagents,
  runtimeCapabilities,
  runtimeForMember,
  shortSession,
  visibleMembers,
} from "../model";
import { SubagentListPopover } from "@/ui/features/subagents";
import { HarnessBadge, Presence } from "../shared";
import { Identicon } from "../identicon";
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
  const streamSubscribe = ui.sessionStream?.subscribe ?? NOOP_SUBSCRIBE;
  const streamVersionRef = useRef(0);
  useSyncExternalStore(
    useCallback(
      (onStoreChange: () => void) =>
        streamSubscribe(() => {
          streamVersionRef.current += 1;
          onStoreChange();
        }),
      [streamSubscribe],
    ),
    () => streamVersionRef.current,
    () => 0,
  );
  const members = visibleMembers(snapshot.members);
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
        const laneKey =
          compactionLive &&
          ui.sessionStream &&
          typeof ui.sessionLaneKey === "function"
            ? ui.sessionLaneKey(
                member.name,
                member.agentId && member.sessionId
                  ? { agentId: member.agentId, sessionId: member.sessionId }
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
        return (
          <div
            className="nx-agent-card"
            key={`${member.agentId ?? "agent"}:${member.sessionId}`}
          >
            <div className="nx-agent-head">
              <span className="nx-agent-av">
                <Identicon
                  name={avatarForMember(member, snapshot.avatars).seed}
                />
              </span>
              <b>{member.name}</b>
              <HarnessBadge kind={member.agent} />
              {!offline && <Presence on={isLivePresence(member.presence)} />}
              {member.role ? (
                <span className="nx-lane-tag">{member.role}</span>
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
            {!offline && <div className="nx-agent-work">
              {member.currentWork ??
                (member.presence === "busy" ? "busy" : "idle")}
            </div>}
            <div className="nx-agent-runtime">
              <code>{shortSession(member.sessionId)}</code>
              {runtime ? (
                <span className="nx-lane-tag">{runtime.transport}</span>
              ) : null}
              {subagents.length > 0 ? (
                <SubagentListPopover
                  items={subagents}
                  triggerVariant="badge"
                  testId={`nexus-agent-card-subagents-${member.name}`}
                />
              ) : null}
            </div>
            <div className="nx-agent-foot">
              <button
                type="button"
                className="nx-ghostbtn"
                onClick={() =>
                  ui.openAgentSession(member.name, {
                    agentId: member.agentId ?? "",
                    sessionId: member.sessionId,
                  })
                }
              >
                Open session
              </button>
              {!offline && <span className="nx-caps">
                {runtime
                  ? runtimeCapabilities(runtime).join(" · ")
                  : "prompt · observe"}
              </span>}
            </div>
          </div>
        );
      })}
    </div>
  );
}
