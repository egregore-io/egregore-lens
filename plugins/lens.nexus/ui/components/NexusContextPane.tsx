import { useEffect, useMemo, useState } from "react";
import { Identicon } from "../identicon";
import { useNexusSnapshot } from "../hooks";
import {
  agentActivityLine,
  isLivePresence,
  shortSession,
  visibleMembers,
} from "../model";
import type { SurfaceRenderProps } from "../plugin-api";
import {
  conversationTitle,
  type ConversationMode,
  type NexusUi,
} from "../runtime";
import { avatarForMember } from "../store";
import { HarnessBadge, Presence } from "../shared";
import { makeSideChat } from "./Conversation";
import { LaunchAgentForm } from "./LaunchAgentForm";

function selectedChat(params: SurfaceRenderProps["params"]): {
  mode: ConversationMode;
  target: string;
} | null {
  const mode =
    params.mode === "session" ||
    params.mode === "dm" ||
    params.mode === "thread"
      ? params.mode
      : null;
  const target = typeof params.target === "string" ? params.target : "";
  if (!mode || !target) return null;
  return { mode, target };
}

export function makeNexusContextPane(ui: NexusUi) {
  return function NexusContextPane(props: SurfaceRenderProps) {
    const snapshot = useNexusSnapshot(ui.store);
    const SideChat = useMemo(() => makeSideChat(ui), [ui]);
    const selected = selectedChat(props.params);
    const [showLaunch, setShowLaunch] = useState(false);
    useEffect(() => {
      if (!snapshot.status) void ui.store.refresh();
    }, [snapshot.status]);

    if (selected) {
      return (
        <SideChat
          {...props}
          params={{
            ...props.params,
            mode: selected.mode,
            target: selected.target,
          }}
        />
      );
    }

    const visibleThreads = snapshot.threads.filter(
      (thread) => !ui.archivedThreadNames().has(thread.name),
    );
    const agents = visibleMembers(snapshot.members).sort((left, right) =>
      left.name.localeCompare(right.name, undefined, { sensitivity: "base" }),
    );

    return (
      <div
        className="nexus-context-pane nx-chat-chooser"
        data-testid="nexus-chat-chooser"
      >
        <header className="nx-chat-chooser-head">
          <span className="nx-chat-chooser-mark" aria-hidden="true">
            ⬡
          </span>
          <div className="nx-chat-chooser-title">
            <h2>Nexus</h2>
            <p>Select a thread or agent</p>
          </div>
        </header>

        <div className="nx-chat-chooser-body">
          <section
            className="nx-chat-chooser-section"
            aria-labelledby="nexus-threads-heading"
          >
            <div className="nx-chat-chooser-section-head">
              <h3 id="nexus-threads-heading">Threads</h3>
              <span className="nx-count">{visibleThreads.length}</span>
            </div>
            <div className="nx-chat-choice-list">
              {visibleThreads.map((thread) => (
                <button
                  key={thread.name}
                  type="button"
                  className="nx-chat-choice"
                  aria-label={`Open thread #${thread.name}`}
                  onClick={() =>
                    props.updateParams(
                      { mode: "thread", target: thread.name },
                      { title: conversationTitle("thread", thread.name) },
                    )
                  }
                >
                  <span className="nx-chat-choice-glyph" aria-hidden="true">
                    #
                  </span>
                  <span className="nx-chat-choice-main">
                    <span className="nx-chat-choice-title">{thread.name}</span>
                    <span className="nx-chat-choice-sub">
                      {thread.members.length} member
                      {thread.members.length === 1 ? "" : "s"}
                    </span>
                  </span>
                </button>
              ))}
              {visibleThreads.length === 0 ? (
                <div className="nx-chat-choice-empty">
                  No threads available.
                </div>
              ) : null}
            </div>
          </section>

          <section
            className="nx-chat-chooser-section"
            aria-labelledby="nexus-agents-heading"
          >
            <div className="nx-chat-chooser-section-head">
              <h3 id="nexus-agents-heading">Agents</h3>
              <span className="nx-count">{agents.length}</span>
              <button
                type="button"
                className="nx-ghostbtn nx-chat-chooser-launch-toggle"
                aria-expanded={showLaunch}
                onClick={() => setShowLaunch((open) => !open)}
              >
                + Launch agent
              </button>
            </div>
            {showLaunch ? (
              <LaunchAgentForm
                ui={ui}
                submitLabel="Launch"
                onLaunched={(result) => {
                  setShowLaunch(false);
                  props.updateParams(
                    { mode: "session", target: result.name },
                    { title: conversationTitle("session", result.name) },
                  );
                }}
              />
            ) : null}
            <div className="nx-chat-choice-list">
              {agents.map((member) => (
                <div
                  key={member.agentId ?? member.sessionId}
                  className="nx-chat-choice-row"
                >
                  <button
                    type="button"
                    className="nx-chat-choice nx-chat-choice-agent"
                    aria-label={`Open agent ${member.name}`}
                    onClick={() =>
                      props.updateParams(
                        { mode: "session", target: member.name },
                        { title: conversationTitle("session", member.name) },
                      )
                    }
                  >
                    <span className="nx-chat-choice-avatar" aria-hidden="true">
                      <Identicon
                        name={avatarForMember(member, snapshot.avatars).seed}
                      />
                    </span>
                    <span className="nx-chat-choice-main">
                      <span className="nx-chat-choice-title">
                        {member.name}
                        <Presence on={isLivePresence(member.presence)} />
                      </span>
                      <span className="nx-chat-choice-sub">
                        {agentActivityLine(member)}
                      </span>
                      <span className="nx-chat-choice-meta">
                        <code>{shortSession(member.sessionId)}</code>
                        <HarnessBadge kind={member.agent} />
                      </span>
                    </span>
                  </button>
                  <button
                    type="button"
                    className="nx-chat-choice-dm"
                    aria-label={`DM ${member.name}`}
                    title={`Direct message ${member.name} on the bus`}
                    // The HUMAN DM entry (Prism, dm m_c85870f9): the signed-in
                    // human messages this agent over the bus DM lane. The
                    // agent-viewpoint synthetic DM (params.me) stays a
                    // read-only view reached from transcripts, never here.
                    onClick={() => ui.openConversation("dm", member.name)}
                  >
                    ✉
                  </button>
                </div>
              ))}
              {agents.length === 0 ? (
                <div className="nx-chat-choice-empty">No agents available.</div>
              ) : null}
            </div>
          </section>
        </div>
      </div>
    );
  };
}
