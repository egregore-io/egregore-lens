import { NexusMark } from "./NexusNetwork";
import { GatewayOfflineMark, GatewayPushUnsupportedBanner } from "./StatusBanner";
import { useEffect, useMemo, useState } from "react";
import { Identicon } from "../identicon";
import { useNexusSnapshot } from "../hooks";
import {
  agentActivityLine,
  isLivePresence,
  isRemoteMember,
  remoteNodeOf,
  agentMembers,
} from "../model";
import type { SurfaceRenderProps } from "../plugin-api";
import {
  conversationTitle,
  type ConversationMode,
  type NexusUi,
} from "../runtime";
import { isOwnerPeerLink, peerLinksLookupScopeKey, usePeerLinksMap } from "../linksApi";
import { avatarForMember } from "../store";
import { HarnessBadge, Presence } from "../shared";
import { makeConversation } from "./Conversation";
import { makeFramedConversation } from "../laneHeader";
import { LaunchAgentForm } from "./LaunchAgentForm";

const nonempty = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

function selectedChat(params: SurfaceRenderProps["params"], gatewayUrl: string | null | undefined): {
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
  // Names are labels, not execution authority. Restored sessions must retain
  // the exact selected tuple and source; never fall back to a same-name row.
  if (mode === "session" && (!nonempty(params.agentId) || !nonempty(params.sessionId)
    || !nonempty(params.gatewayUrl) || params.gatewayUrl !== gatewayUrl)) return null;
  return { mode, target };
}

export function makeNexusContextPane(ui: NexusUi) {
  return function NexusContextPane(props: SurfaceRenderProps) {
    const snapshot = useNexusSnapshot(ui.store);
    const SideChat = useMemo(
      () => (ui.ctx ? makeFramedConversation(ui, makeConversation(ui)) : makeConversation(ui)),
      [ui],
    );
    const gatewayUrl = snapshot.status?.gatewayUrl;
    const selected = selectedChat(props.params, gatewayUrl);
    const [showLaunch, setShowLaunch] = useState(false);
    const [launched, setLaunched] = useState(false);
    const agents = agentMembers(snapshot.members, snapshot.runtimes).sort((left, right) =>
      left.name.localeCompare(right.name, undefined, { sensitivity: "base" }),
    );
    const hasRemoteAgents = agents.some(isRemoteMember);
    const peerLinks = usePeerLinksMap(
      ui.ctx?.backend,
      snapshot.status?.connected ? (gatewayUrl ?? null) : null,
      peerLinksLookupScopeKey(
        snapshot.sourceEpoch,
        snapshot.status?.sourceGeneration,
        ui.store.cacheAuthority,
      ),
      !selected && hasRemoteAgents,
    );
    useEffect(() => {
      if (!snapshot.status) void ui.store.refresh();
    }, [snapshot.status]);

    useEffect(() => {
      if (snapshot.gatewayOffline) setShowLaunch(false);
    }, [snapshot.gatewayOffline]);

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

    return (
      <div
        className="nexus-context-pane nx-chat-chooser"
        data-testid="nexus-chat-chooser"
      >
        <header className="nx-chat-chooser-head">
          <span className="nx-chat-chooser-mark" aria-hidden="true">
            <NexusMark/>
          </span>
          <div className="nx-chat-chooser-title">
            <h2>Nexus</h2>
            <p>Select a thread or agent</p>
            {typeof props.params.suggestedName === "string" && props.params.suggestedName ? (
              <p>Suggested: {props.params.suggestedName}</p>
            ) : null}
          </div>
        </header>

        {snapshot.gatewayOffline && <GatewayOfflineMark onRetry={() => void ui.store.refresh()} />}
        {!snapshot.gatewayOffline && snapshot.status?.connected && snapshot.gatewayPushUnsupported && (
          <GatewayPushUnsupportedBanner />
        )}
        <div className="nx-chat-chooser-body">
          {props.params.mode === "session" || launched ? (
            <p role="status">Select the agent from the current Gateway to open its exact session.</p>
          ) : null}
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
                      { mode: "thread", target: thread.name, agentId: null, sessionId: null, gatewayUrl: null, node: null, me: null, suggestedName: null },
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
                disabled={snapshot.gatewayOffline}
                aria-expanded={showLaunch && !snapshot.gatewayOffline}
                onClick={() => setShowLaunch((open) => !open)}
              >
                + Launch agent
              </button>
            </div>
            {showLaunch && !snapshot.gatewayOffline ? (
              <LaunchAgentForm
                ui={ui}
                submitLabel="Launch"
                onLaunched={() => {
                  setShowLaunch(false);
                  // Launch replies carry only name/session, not verified agent
                  // and Gateway authority. The refreshed roster is for humans
                  // to select; never infer the new lane from its name.
                  setLaunched(true);
                }}
              />
            ) : null}
            <div className="nx-chat-choice-list">
              {agents.map((member) => {
                const remoteNode = remoteNodeOf(member);
                const remoteAgent = isRemoteMember(member);
                const openMode: ConversationMode =
                  !remoteAgent ||
                  isOwnerPeerLink(remoteNode ? peerLinks?.get(remoteNode) : null)
                    ? "session"
                    : "dm";
                return (
                <div
                  key={`${remoteNode ? `remote:${remoteNode}:` : ""}${member.agentId ?? "agent"}:${member.sessionId}`}
                  className="nx-chat-choice-row"
                >
                  <button
                    type="button"
                    className="nx-chat-choice nx-chat-choice-agent"
                    aria-label={`Open agent ${member.name}`}
                    disabled={!nonempty(member.agentId) || !nonempty(member.sessionId) || !nonempty(gatewayUrl)}
                    onClick={() =>
                      props.updateParams(
                        {
                          mode: openMode,
                          target: member.name,
                          agentId: member.agentId,
                          sessionId: member.sessionId,
                          gatewayUrl,
                          node: remoteNode ?? null,
                          me: null,
                          suggestedName: null,
                        },
                        { title: conversationTitle(openMode, member.name) },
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
                        {!snapshot.gatewayOffline && <Presence on={isLivePresence(member.presence)} presence={member.presence} />}
                      </span>
                      {!snapshot.gatewayOffline && <span className="nx-chat-choice-sub">
                        {agentActivityLine(member)}
                      </span>}
                      <span className="nx-chat-choice-meta">
                        <HarnessBadge kind={member.agent} />
                      </span>
                    </span>
                  </button>
                  <button
                    type="button"
                    className="nx-chat-choice-dm"
                    disabled={snapshot.gatewayOffline}
                    aria-label={`DM ${member.name}`}
                    title={`Direct message ${member.name} on the bus`}
                    // The HUMAN DM entry (Maintainer, dm m_c85870f9): the signed-in
                    // human messages this agent over the bus DM lane. The
                    // agent-viewpoint synthetic DM (params.me) stays a
                    // read-only view reached from transcripts, never here.
                    onClick={() => ui.openConversation("dm", member.name)}
                  >
                    ✉
                  </button>
                </div>
                );
              })}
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
