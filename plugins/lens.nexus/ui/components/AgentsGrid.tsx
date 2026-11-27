// Agent cards on harbor's real contract: identity (agent.show) + runtime rows
// (transport, heartbeat presence) + capability tags (attach inferred from
// pty transport until the declared capabilities[] lands).
import { useNexusSnapshot } from "../hooks";
import type { NexusUi } from "../runtime";
import {
  isLivePresence,
  runtimeCapabilities,
  shortSession,
  visibleMembers,
} from "../model";
import { HarnessBadge, Presence } from "../shared";
import { Identicon } from "../identicon";
import { avatarForMember } from "../store";

export function AgentsGrid({ ui }: { ui: NexusUi }) {
  const snapshot = useNexusSnapshot(ui.store);
  const members = visibleMembers(snapshot.members);
  const runtimesByName = new Map(
    snapshot.runtimes.map((runtime) => [runtime.name, runtime]),
  );
  return (
    <div className="nx-agents-grid">
      {members.map((member) => {
        const runtime = runtimesByName.get(member.name);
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
              {!snapshot.gatewayOffline && <Presence on={isLivePresence(member.presence)} />}
              {member.role ? (
                <span className="nx-lane-tag">{member.role}</span>
              ) : null}
            </div>
            {!snapshot.gatewayOffline && <div className="nx-agent-work">
              {member.currentWork ??
                (member.presence === "busy" ? "busy" : "idle")}
            </div>}
            <div className="nx-agent-runtime">
              <code>{shortSession(member.sessionId)}</code>
              {runtime ? (
                <span className="nx-lane-tag">{runtime.transport}</span>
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
              {!snapshot.gatewayOffline && <span className="nx-caps">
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
