// The right-rail Nexus pane (companionOf the dashboard, regionClaim
// exclusive): members of the open channel + the fired-notification log.
// Member rows click through to the agent's SESSION (there are no DMs);
// project chips + FLEET tag per the projects-integration ruling.
import { useEffect } from "react";
import { useNexusSnapshot } from "../hooks";
import type { NexusUi } from "../runtime";
import { shortSession, visibleMembers } from "../model";
import { HarnessBadge, HarnessMark, Presence } from "../shared";

export function makeNexusPane(ui: NexusUi) {
  return function NexusPane() {
    const snapshot = useNexusSnapshot(ui.store);
    useEffect(() => {
      if (!snapshot.status) void ui.store.refresh();
    }, []);
    const members = visibleMembers(snapshot.members);
    return (
      <div className="nx-side" data-testid="nexus-pane">
        <div className="nx-colhead">
          <span className="nx-colhead-main">Members</span>
          <span className="nx-colhead-sub">
            agent session lane — project-linked agent activity counts toward
            that project's fleet activity
          </span>
        </div>
        <div className="nx-member-list">
          {members.map((member) => {
            const project = ui.projectForAgent(member.name);
            return (
              <div
                key={member.agentId}
                className="nx-member nx-member-link"
                role="button"
                tabIndex={0}
                onClick={() => ui.openConversation("session", member.name)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    ui.openConversation("session", member.name);
                  }
                }}
              >
                <span className="nx-member-ico">
                  <HarnessMark kind={member.agent} />
                </span>
                <span className="nx-member-body">
                  <span className="nx-member-row1">
                    <b>{member.name}</b>
                    <HarnessBadge kind={member.agent} />
                    <Presence on={member.presence === "online"} />
                  </span>
                  {member.currentWork ? (
                    <span className="nx-member-work">{member.currentWork}</span>
                  ) : null}
                  <span className="nx-member-meta">
                    <code>{shortSession(member.sessionId)}</code>
                    {" · "}
                    <span
                      className={`nx-state${member.presence === "online" ? " nx-state-active" : ""}`}
                    >
                      {member.presence === "online" ? "active" : member.presence}
                    </span>
                  </span>
                  {project ? (
                    <span className="nx-member-foot">
                      <span className="nx-proj-chip">⌂ {project}</span>
                      <span className="nx-fleet-tag">fleet</span>
                    </span>
                  ) : null}
                </span>
              </div>
            );
          })}
        </div>
        <div className="nx-colhead">
          <span className="nx-colhead-main">Notifications — fired log</span>
        </div>
        <div className="nx-log-list">
          {/* Fired log fills from the observe stream (P1.5); honest empty. */}
          <div className="nx-sys">no notifications fired yet</div>
        </div>
      </div>
    );
  };
}
