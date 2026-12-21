// The thread inspector (right pane) — TI-1/2/3 of the Threads & Agents route
// spec: MEMBERS ONLY (the fired-notification log lives on the dashboard, not
// here). The list is scoped to the ACTIVE THREAD's members when a thread is
// open (whole visible roster otherwise, e.g. from the dashboard). Clicking an
// agent row swaps this pane IN PLACE to that agent's brief (never a workspace
// redirect); "← Members" returns. The operator row is labeled and NOT
// navigable.
import { useEffect, useState, useSyncExternalStore } from "react";
import { useNexusSnapshot } from "../hooks";
import type { NexusUi } from "../runtime";
import {
  harnessKind,
  isLivePresence,
  isSignInRequiredPresence,
  SIGN_IN_REQUIRED_LABEL,
  agentMembers,
  visibleMembers,
} from "../model";
import { HarnessMark, Presence } from "../shared";
import { Identicon } from "../identicon";
import { AgentBrief } from "../agentBrief";

export function makeNexusPane(ui: NexusUi) {
  return function NexusPane() {
    const snapshot = useNexusSnapshot(ui.store);
    const lane = useSyncExternalStore(
      (listener) => ui.onLaneChange(listener),
      () => ui.activeLane(),
      () => ui.activeLane(),
    );
    const [brief, setBrief] = useState<string | null>(null);
    useEffect(() => {
      if (!snapshot.status) void ui.store.refresh();
    }, []);
    // Leaving the thread resets the drill-in — the pane always reopens on
    // the member list (transcript and composer stay put per TI-3).
    useEffect(() => {
      setBrief(null);
    }, [lane?.target]);

    if (brief && !snapshot.gatewayOffline) {
      return (
        <div className="nx-side" data-testid="nexus-pane">
          <AgentBrief
            ui={ui}
            name={brief}
            backLabel="Members"
            onBack={() => setBrief(null)}
          />
        </div>
      );
    }

    const thread =
      lane?.mode === "thread"
        ? (snapshot.threads.find(
            (candidate) => candidate.name === lane.target,
          ) ?? null)
        : null;
    const roster = visibleMembers(snapshot.members);
    const members = thread
      ? roster.filter((member) => thread.members.includes(member.name))
      : agentMembers(snapshot.members, snapshot.runtimes);

    return (
      <div className="nx-side" data-testid="nexus-pane">
        <div className="nx-colhead">
          <span className="nx-colhead-main">
            {thread ? "Members" : "Agents on the bus"}
          </span>
          <span className="nx-colhead-sub">
            {thread
              ? "People in this thread — humans and the agents posting into it"
              : "Live roster connected to this Gateway"}
          </span>
        </div>
        <div className="nx-member-list">
          {members.length === 0 ? (
            <div className="nx-member nx-member-empty">
              {thread
                ? "No members in this thread yet."
                : "No one visible on the bus."}
            </div>
          ) : null}
          {members.map((member) => {
            const isOperator = harnessKind(member.agent) === "human";
            // the shared sign-in mapping; the row's brief holds the sign-in action.
            const signIn = !snapshot.gatewayOffline && !isOperator && isSignInRequiredPresence(member.presence);
            const row = (
              <>
                <span className="nx-member-ico nx-member-identicon">
                  <Identicon name={member.name} />
                </span>
                <span className="nx-member-body">
                  <span className="nx-member-row1">
                    <b>{member.name}</b>
                    {isOperator ? (
                      <span className="nx-badge nx-badge-operator">
                        operator
                      </span>
                    ) : (
                      <span className="nx-hrow-harness" title={member.agent} aria-hidden="true">
                        <HarnessMark kind={harnessKind(member.agent)} />
                      </span>
                    )}
                    {!snapshot.gatewayOffline && <Presence on={isLivePresence(member.presence)} presence={member.presence} />}
                  </span>
                  <span
                    className="nx-member-meta"
                    data-sign-in={signIn ? "true" : undefined}
                  >
                    {signIn ? SIGN_IN_REQUIRED_LABEL : thread ? "in this thread" : "on the bus"}
                  </span>
                </span>
              </>
            );
            // TI-2: operator rows are NOT navigable; agent rows drill into
            // the brief IN PLACE (TI-3).
            return isOperator || snapshot.gatewayOffline ? (
              <div
                key={member.agentId ?? member.sessionId}
                className="nx-member"
              >
                {row}
              </div>
            ) : (
              <div
                key={member.agentId ?? member.sessionId}
                className="nx-member nx-member-link"
                role="button"
                tabIndex={0}
                onClick={() => setBrief(member.name)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") setBrief(member.name);
                }}
              >
                {row}
              </div>
            );
          })}
        </div>
      </div>
    );
  };
}
