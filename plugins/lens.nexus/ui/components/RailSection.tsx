// The Nexus rail section — ONE top-level section holding everything nexus
// (wire-locked): channels grouped by project, then Agents (each row opens
// the agent's SESSION — the operator's direct line; there are no DMs).
import { useEffect, useState } from "react";
import { useNexusSnapshot } from "../hooks";
import type { NexusUi } from "../runtime";
import { groupThreadsByProject, shortSession, visibleMembers } from "../model";
import { HarnessMark, Presence } from "../shared";

export function makeRailSection(ui: NexusUi) {
  return function NexusRailSection() {
    const snapshot = useNexusSnapshot(ui.store);
    const [creating, setCreating] = useState(false);
    const [draftName, setDraftName] = useState("");
    useEffect(() => {
      if (!snapshot.status) void ui.store.refresh();
    }, []);

    const submitNewChannel = async () => {
      const name = draftName.trim();
      if (!name) { setCreating(false); return; }
      setDraftName("");
      setCreating(false);
      await ui.createThread(name);
    };
    const groups = groupThreadsByProject(
      snapshot.threads,
      (name) => ui.projectForThread(name),
    );
    const members = visibleMembers(snapshot.members);
    return (
      <div className="nx-rail-block" data-testid="nexus-rail">
        <div className="nx-rail-glabel">
          Channels
          <button
            type="button"
            className="nx-rail-add"
            title="New channel"
            aria-label="New channel"
            onClick={() => setCreating((v) => !v)}
          >
            +
          </button>
        </div>
        {creating ? (
          <input
            className="nx-rail-new-input"
            autoFocus
            placeholder="channel name…"
            value={draftName}
            onChange={(e) => setDraftName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void submitNewChannel();
              if (e.key === "Escape") { setDraftName(""); setCreating(false); }
            }}
            onBlur={() => void submitNewChannel()}
          />
        ) : null}
        {[...groups.entries()].map(([project, threads]) => (
          <div key={project}>
            <div className="nx-rail-glabel nx-rail-sublabel">
              {project}
              <span className="nx-count">{threads.length}</span>
            </div>
            {threads.map((thread) => (
              <button
                key={thread.name}
                type="button"
                className="nx-chan-row"
                onClick={() => ui.openConversation("thread", thread.name)}
              >
                <span className="nx-hash">#</span>
                <span className="nx-name">{thread.name}</span>
                <span className="nx-rail-count">{thread.members.length}</span>
              </button>
            ))}
          </div>
        ))}
        <div className="nx-rail-glabel">Agents</div>
        {members.map((member) => (
          <div className="nx-sess-row" key={member.agentId}>
            <button
              type="button"
              className="nx-sess-open"
              title={`${member.name} · ${member.agent} · ${member.sessionId}`}
              onClick={() => ui.openConversation("session", member.name)}
            >
              <HarnessMark kind={member.agent} />
              <span className="nx-sess-stack">
                <span className="nx-sess-title">
                  {member.name} <Presence on={member.presence === "online"} />
                </span>
                <span className="nx-sess-sub">
                  {member.agent} · {shortSession(member.sessionId)}
                </span>
              </span>
            </button>
          </div>
        ))}
      </div>
    );
  };
}
