// An agent's ended sessions: finding them, and reading one. The page is not
// the live conversation. That one follows an agent to its running session,
// which is right for old tabs and links and wrong here.
import { PageComing } from "@/ui/design/patterns/layout";
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { MessageCircle } from "lucide-react";
import { Button } from "@/ui/design/primitives/controls";
import { useSurfaceFrameUnderAppHeader } from "@/ui/workbench/frame/surfaceHeader";
import { ChatPanel } from "@/ui/features/chat/ChatPanel";
import { humanErrorMessage } from "@/lib/humanErrors";
import { buildNexusChatContract } from "../../chatContract";
import { isLivePresence, isRemoteMember, type NexusMember, type NexusRuntime } from "../../model";
import type { NexusUi } from "../../runtime";
import { isRosterCurrentForAuthority, type NexusSnapshot } from "../../store";
import { useNexusSnapshot } from "../../hooks";
import { findExactRuntimeForMember } from "../CompactingStrip";
import { openProfile } from "../NexusDirectory";
import { LinkButton, Note } from "./ProfileParts";
import { stamp } from "./profileSession";
import "./profile.css";

type EndedSession = NexusRuntime & { runtimeId: string };

/** Asked of Nexus when the list opens: the shared roster holds running sessions only. */
export function useEarlierSessions(ui: NexusUi, snapshot: NexusSnapshot, member: NexusMember) {
  const [sessions, setSessions] = useState<readonly EndedSession[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const { agentId, sessionId } = member;
  const gatewayUrl = snapshot.status?.connected && !snapshot.gatewayOffline ? snapshot.status.gatewayUrl : null;
  const readable = !isRemoteMember(member);
  useEffect(() => {
    let live = true;
    setSessions(null);
    setFailed(false);
    if (!agentId || !gatewayUrl || !readable) return;
    const read =
      typeof ui.readAgentRuntimes === "function"
        ? ui.readAgentRuntimes({ agentId, includeStopped: true, expectedGatewayUrl: gatewayUrl })
        : ui.ctx.backend.invoke<{ runtimes?: NexusRuntime[] }>(
            "runtimes",
            { endedForAgent: agentId, expectedGatewayUrl: gatewayUrl },
            { read: true },
          );
    void read
      .then(
        (page) => {
          if (!live) return;
          if (!Array.isArray(page?.runtimes)) return setFailed(true);
          setSessions(
            page.runtimes
              .filter((r): r is EndedSession => Boolean(r.runtimeId) && r.agentId === agentId && r.runtimeId !== sessionId && (r.active === false || Boolean(r.stoppedAt)))
              .sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0)));
        },
        () => live && setFailed(true),
      );
    return () => {
      live = false;
    };
  }, [ui, agentId, sessionId, gatewayUrl, readable, attempt]);
  return { sessions, gatewayUrl, failed, retry: () => setAttempt((n) => n + 1) };
}

/** `gatewayUrl` is the Gateway the list was read from. */
export function openEarlierSession(ui: NexusUi, gatewayUrl: string | null | undefined, member: NexusMember, session: EndedSession) {
  if (!gatewayUrl || !member.agentId) return;
  ui.ctx.nav.openSurface(
    "nexus",
    {
      view: "earlier-session",
      gatewayUrl,
      name: member.name,
      agentId: member.agentId,
      sessionId: session.runtimeId,
      ...(session.startedAt ? { startedAt: String(session.startedAt) } : {}),
    },
    { title: "Nexus" },
  );
}

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

/** One ended session's saved conversation. There is nothing here to send with. */
export function EarlierSessionView({ ui, params }: { ui: NexusUi; params: Record<string, unknown> }) {
  const snapshot = useNexusSnapshot(ui.store);
  const [gatewayUrl, agentId, sessionId] = [text(params.gatewayUrl), text(params.agentId), text(params.sessionId)];
  const connected = snapshot.status?.connected === true && !snapshot.gatewayOffline && snapshot.status.gatewayUrl === gatewayUrl;
  // A saved tab can outlive its Gateway. An agent id is only this agent on the
  // Gateway the session is from, and only while that Gateway's roster is current.
  const rosterCurrent = connected && !ui.store.replacingPublishedAuthority && isRosterCurrentForAuthority(snapshot);
  const member = rosterCurrent ? snapshot.members.find((m) => m.agentId === agentId && !isRemoteMember(m)) : undefined;
  const runtime = member && findExactRuntimeForMember(snapshot.runtimes, member);
  const live = member?.sessionId && member.sessionId !== sessionId && isLivePresence(member.presence) &&
    runtime?.active !== false && !runtime?.stoppedAt ? member : null;
  const name = member?.name ?? text(params.name);
  const authority = useMemo(() => ({ gatewayUrl, agentId, sessionId }), [gatewayUrl, agentId, sessionId]);
  const lane = ui.sessionLaneKey(name, authority);
  const stream = ui.sessionStream;
  const readLane = useCallback(() => stream.getSnapshot(lane), [stream, lane]);
  const state = useSyncExternalStore(stream.subscribe, readLane, readLane);
  const local = connected && ui.canUseBridgeHistory?.(agentId, sessionId, authority);
  const subscribeHistory = useCallback((listener: () => void) =>
    local ? ui.subscribeBridgeLiveSession(agentId, sessionId, listener) : () => {},
  [ui, local, agentId, sessionId]);
  const historyRevision = useCallback(() => local ? ui.bridgeLiveSessionRevision(agentId, sessionId) : 0,
    [ui, local, agentId, sessionId]);
  const revision = useSyncExternalStore(subscribeHistory, historyRevision, historyRevision);
  const history = local ? ui.bridgeSessionHistoryState(agentId, sessionId) : null;
  const [read, setRead] = useState<"reading" | "done" | { error: string }>("reading");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!connected || !name || local) return;
    let live = true;
    setRead("reading");
    // Reads what was saved for this exact session. It is not observed: it has ended.
    ui.refreshSessionDelta(name, authority).then(
      () => live && setRead("done"),
      (cause: unknown) => live && setRead({ error: humanErrorMessage(cause, "Its saved conversation could not be read.") }),
    );
    return () => {
      live = false;
    };
  }, [ui, name, authority, connected, attempt, local]);

  const underAppHeader = useSurfaceFrameUnderAppHeader() ?? true;
  const operator = ui.identityName();
  // eslint-disable-next-line react-hooks/exhaustive-deps -- state stands for the lane these rows are read from
  const rows = useMemo(() => ui.sessionConversationRows(name, operator, authority), [ui, name, operator, authority, state, revision, local]);
  const identity = ui.resolveConversationIdentity("session", name, authority);
  const contract = identity && rows.length
    ? buildNexusChatContract({
        chatPlane: ui.ctx.chatPlane!,
        mode: "session",
        target: name,
        identity,
        operatorName: operator,
        rows,
        readOnly: true,
        inFlight: false,
        onSubmit: async () => { throw new Error("An earlier session is read-only"); },
        pagination: {
          hasBefore: history?.hasMore ?? state.hasBefore,
          loadingBefore: history?.loadingOlder ?? state.loadingBefore,
          loadBefore: () => ui.loadEarlierSessionPage(name, authority),
        },
      })
    : null;
  const started = stamp(Number(text(params.startedAt)) || null);
  return (
    <div className="nx-pf-earlier" data-standalone={underAppHeader ? "true" : undefined} data-testid="nexus-earlier-session">
      <nav className="nx-pf-crumbs" aria-label="Location">
        <button type="button" onClick={() => ui.ctx.nav.openSurface("nexus", { view: "agents" }, { title: "Nexus" })}>Agents</button>
        <span aria-hidden="true">/</span>
        {member ? <button type="button" onClick={() => openProfile(ui, member)}>{name}</button> : <span>{name}</span>}
        <span aria-hidden="true">/</span>
        <span aria-current="page">{started ? `Session of ${started}` : "Earlier session"}</span>
      </nav>
      <div className="nx-pf-earlier-body">
        {contract && identity ? (
          <ChatPanel contract={contract} surfaceId={identity.surfaceId} className="nx-chat-plane" topChromeInsetPx={0} composer={<></>} />
        ) : !connected ? <Note>Reconnect to read this session.</Note>
          : local && history?.error ? (
            <Note alert>
              {history.error} <LinkButton onClick={() => void ui.retryBridgeSessionHistory(agentId, sessionId)}>Try again</LinkButton>
            </Note>
          ) : local && history?.status !== "ready" ? <PageComing shape="text" label="Reading this session…" />
          : !local && typeof read === "object" ? (
            <Note alert>
              {read.error} <LinkButton onClick={() => setAttempt((n) => n + 1)}>Try again</LinkButton>
            </Note>
          ) : !local && read === "reading" ? <PageComing shape="text" label="Reading this session…" />
          : <Note>No messages were saved for this session.</Note>}
      </div>
      <div className="nx-pf-earlier-foot" role="note">
        <span>
          <b>Earlier session, read-only</b>
          <small>Continuing it is not available yet.</small>
        </span>
        {live ? (
          <Button
            variant="outline"
            size="sm"
            onClick={() => ui.openAgentSession(live.name, { gatewayUrl, agentId, sessionId: live.sessionId! })}
          >
            <MessageCircle size={15} aria-hidden="true" />
            Current conversation
          </Button>
        ) : null}
      </div>
    </div>
  );
}
