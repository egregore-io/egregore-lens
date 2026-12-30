// What Lens needs to let the person write to an agent from anywhere: who
// there is, who was written to last, the live chat with one of them, and the
// answers that came while its chat was not in sight.
import { createElement, useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import type { AgentNotice, AgentReach, DockedChatProps, ReachableAgent } from "@/stores/workbench/agentReach";
import { SurfaceFrameContext } from "@/ui/workbench/frame/surfaceHeader";
import { resolveAgentActivity } from "./agentActivity";
import { DockedChatLookedAtContext, makeConversation, returnDraftToSession } from "./components/Conversation";
import { exactAgentSideChatBinding } from "./exactAgentSideChat";
import { switcherOrder } from "./components/PhoneAgentSwitcher";
import { useNexusSnapshot } from "./hooks";
import { isLivePresence, isRemoteMember, isSignInRequiredPresence, isUnreachablePresence, remoteNodeOf, SIGN_IN_REQUIRED_LABEL, type NexusMember } from "./model";
import { createNexusAgentPeekSession } from "./nexusAgentPeek";
import { resolveCurrentAgentOpenAuthority } from "./components/AgentContextMenu";
import { openRosterAgent } from "./openRosterAgent";
import type { NexusSessionLaneAuthority, NexusUi } from "./runtime";
import { avatarForMember, type NexusSnapshot } from "./store";
import { useSwitcherRecency } from "./switcherRecency";
import { noteWrittenTo, readWrittenTo, subscribeWrittenTo } from "./writtenTo";

const NOBODY: readonly string[] = [];
const NONE: readonly AgentNotice[] = [];
/** So many notices are kept; the oldest go first. */
const KEPT = 30;

const keyOf = (member: Pick<NexusMember, "agentId" | "name" | "node" | "remote">) => {
  const id = member.agentId?.trim() || member.name.trim();
  const node = remoteNodeOf(member);
  return node ? `${id}@${node}` : id;
};
const gatewayOf = ({ status }: NexusSnapshot) => status?.connected === true ? status.gatewayUrl?.trim() || null : null;

function reachable(member: NexusMember, snapshot: NexusSnapshot): ReachableAgent {
  const { avatars, gatewayOffline } = snapshot;
  const activity = resolveAgentActivity({ member, gatewayOffline: Boolean(gatewayOffline) });
  const away = Boolean(gatewayOffline) || isUnreachablePresence(member.presence) || !isLivePresence(member.presence);
  return {
    gatewayUrl: gatewayOf(snapshot), sourceEpoch: snapshot.sourceEpoch ?? 0,
    key: keyOf(member), seat: member.sessionId ?? "", name: member.name, agentId: member.agentId ?? null,
    seed: avatarForMember(member, avatars).seed, working: activity.working, offline: away,
    state: gatewayOffline ? "Offline" : isUnreachablePresence(member.presence) ? "Unreachable"
      : isSignInRequiredPresence(member.presence) ? SIGN_IN_REQUIRED_LABEL
      : away ? "Offline" : activity.working ? "Working" : activity.laneState.id === "waiting" ? "Waiting on you" : "Idle",
  };
}

const rank = ({ working, offline }: ReachableAgent) => working ? 0 : offline ? 2 : 1;

/** Those written to from here first, the newest on top; then those Nexus last saw speaking with the person. */
export function writtenToLast(agents: readonly ReachableAgent[], written: Readonly<Record<string, number>>, spoken: ReadonlyMap<string, number> | null): string[] {
  const here = agents.filter(({ key }) => written[key] !== undefined).sort((a, b) => written[b.key]! - written[a.key]!);
  const others = agents.filter(({ key, name }) => written[key] === undefined && spoken?.has(name)).sort((a, b) => spoken!.get(b.name)! - spoken!.get(a.name)!);
  return [...here, ...others].map(({ key }) => key);
}

/** One line of what an agent wrote. */
const firstWords = (text: string) => {
  const line = text.replace(/[*_`#>]+/g, "").split("\n").map((part) => part.trim()).find(Boolean) ?? "";
  return line.length > 160 ? `${line.slice(0, 159).trimEnd()}…` : line;
};

export function createAgentReach(ui: NexusUi): AgentReach & { dispose(): void } {
  const listeners = new Set<() => void>();
  let notices = NONE;
  let count = 0;
  const publish = (next: readonly AgentNotice[]) => {
    notices = next;
    for (const listener of [...listeners]) listener();
  };
  const memberOf = (snapshot: NexusSnapshot, key: string) => snapshot.members.find((member) => keyOf(member) === key) ?? null;
  const Conversation = makeConversation(ui);
  function resolveDock(snapshot: NexusSnapshot, agentKey: string, gatewayUrl: string | null, sourceEpoch: number) {
    const member = memberOf(snapshot, agentKey);
    if (!member || (isRemoteMember(member) && !remoteNodeOf(member)) || ui.store.replacingPublishedAuthority || snapshot.statusRetryPending) return null;
    return resolveCurrentAgentOpenAuthority({
      snapshot, member, capturedGatewayUrl: gatewayUrl, capturedSourceEpoch: sourceEpoch,
    });
  }

  function DockedChat({ agentKey, gatewayUrl, sourceEpoch, active, lookedAt, onVisible }: DockedChatProps) {
    const snapshot = useNexusSnapshot(ui.store);
    const frame = useMemo(() => ({
      key: `docked-chat:${agentKey}`, placement: "rail" as const, underAppHeader: false,
    }), [agentKey]);
    const current = resolveDock(snapshot, agentKey, gatewayUrl, sourceEpoch);
    const visible = active && !!current;
    useLayoutEffect(() => {
      if (!visible || !onVisible) return;
      onVisible(agentKey);
      return () => onVisible(null);
    }, [agentKey, visible, onVisible]);
    if (!current) return createElement("div", { role: "status", className: "nx-banner" }, "Chat unavailable. Reopen it from the current list of agents.");
    const { name, authority } = current;
    return createElement(SurfaceFrameContext.Provider, { value: frame },
      createElement(DockedChatLookedAtContext.Provider, { value: lookedAt },
        createElement(Conversation, {
          key: authority.sessionId,
          params: { mode: "session", target: name, ...authority },
          chatBinding: exactAgentSideChatBinding(authority, name),
          active, updateParams: () => {},
        }),
      ),
    );
  }

  /** Chats written to and still without their answer. Each is listened to until it came, also with its window closed. */
  const waiting = new Map<string, { target: string; authority?: NexusSessionLaneAuthority; messageId?: string; release(): void }>();
  const stopWritten = ui.onWritten(({ lane, target, clientMessageId, authority }) => {
    const snapshot = ui.store.getSnapshot();
    const member = ui.memberForAgent(target, authority);
    if (!member) return;
    const agentKey = keyOf(member);
    noteWrittenTo(gatewayOf(snapshot), agentKey, Date.now());
    const remaining = notices.filter((notice) => notice.agentKey !== agentKey);
    if (remaining.length !== notices.length) publish(remaining.length ? remaining : NONE);
    const existing = waiting.get(lane);
    waiting.set(lane, {
      target,
      authority,
      messageId: clientMessageId,
      release: existing?.release ?? ui.retainSessionObserver(target, authority?.sessionId ?? member.sessionId ?? null, authority),
    });
  });
  const stopEnds = ui.answersElsewhere.onEnd((lane, outcome, messageId) => {
    const sent = waiting.get(lane);
    if (!sent) return;
    if (sent.messageId && messageId && sent.messageId !== messageId) return;
    waiting.delete(lane);
    const member = ui.memberForAgent(sent.target, sent.authority);
    if (member) {
      const anchorId = sent.messageId ?? messageId;
      const rows = outcome === "answered"
        ? ui.sessionConversationRows(sent.target, ui.identityName(), sent.authority)
        : [];
      let last: (typeof rows)[number] | undefined;
      if (outcome === "answered" && anchorId) {
        const matches: number[] = [];
        for (let i = 0; i < rows.length; i += 1) {
          const row = rows[i];
          if (row.mine && (row.messageId === anchorId || row.clientMessageId === anchorId)) {
            matches.push(i);
          }
        }
        if (matches.length === 1) {
          const afterPrompt = rows.slice(matches[0] + 1);
          const nextPromptIndex = afterPrompt.findIndex((row) => row.mine);
          const turnRows = nextPromptIndex >= 0 ? afterPrompt.slice(0, nextPromptIndex) : afterPrompt;
          last = turnRows.filter((row) => !row.mine && !row.tool && !row.evidence && !row.channel && row.body.trim()).at(-1);
        }
      }
      count += 1;
      const notice: AgentNotice = {
        key: `${outcome}:${lane}:${Date.now()}:${count}`, kind: outcome === "failed" ? "failed" : "answer", agentKey: keyOf(member), agentId: member.agentId ?? null,
        name: member.name, seed: avatarForMember(member, ui.store.getSnapshot().avatars).seed, at: Date.now(),
        text: outcome === "failed" ? "stopped before the answer was complete" : firstWords(last?.body ?? "") || "answered you",
      };
      // One line for each agent: the newest.
      publish([...notices.filter(({ agentKey }) => agentKey !== notice.agentKey), notice].slice(-KEPT));
    }
    sent.release();
  });

  return {
    useAgents(wanted) {
      const snapshot = useNexusSnapshot(ui.store);
      const gateway = gatewayOf(snapshot);
      const { members, avatars, gatewayOffline } = snapshot;
      const agents = useMemo(() => switcherOrder(members).filter(({ kind }) => kind !== "human").map((member) => reachable(member, snapshot))
        .sort((a, b) => rank(a) - rank(b)), [avatars, gatewayOffline, members, gateway, snapshot.sourceEpoch]);
      const names = useMemo(() => wanted ? [...new Set(agents.map(({ name }) => name))] : NOBODY, [agents, wanted]);
      const spoken = useSwitcherRecency(ui, gateway, Boolean(gatewayOffline), names).times;
      const written = useSyncExternalStore(subscribeWrittenTo, () => readWrittenTo(gateway), () => readWrittenTo(gateway));
      const recent = useMemo(() => writtenToLast(agents, written, spoken), [agents, spoken, written]);
      return useMemo(() => ({ agents, recent }), [agents, recent]);
    },
    openSession(key) {
      const snapshot = ui.store.getSnapshot();
      const member = memberOf(snapshot, key);
      const gatewayUrl = gatewayOf(snapshot);
      if (!member?.agentId || !member.sessionId || !gatewayUrl) return null;
      const node = remoteNodeOf(member) ?? undefined;
      return createNexusAgentPeekSession(ui, member.name, { gatewayUrl, agentId: member.agentId, sessionId: member.sessionId, ...(node ? { node } : {}) },
        (now) => memberOf(now, key));
    },
    openChat(key, gatewayUrl) {
      const snapshot = ui.store.getSnapshot();
      const member = memberOf(snapshot, key);
      const same = (url: string | null | undefined) => url?.trim().replace(/\/+$/, "");
      if (!member?.agentId || !member.sessionId || (gatewayUrl && same(gatewayUrl) !== same(gatewayOf(snapshot)))) return false;
      return openRosterAgent(ui, member, { gatewayUrl: gatewayOf(snapshot), sourceEpoch: snapshot.sourceEpoch ?? 0, offline: Boolean(snapshot.gatewayOffline) });
    },
    dockChat(key, { text, files, clear }) {
      const snapshot = ui.store.getSnapshot();
      const member = memberOf(snapshot, key);
      const gatewayUrl = gatewayOf(snapshot);
      if (!member?.agentId || !member.sessionId) return false;
      if (!openRosterAgent(ui, member, { gatewayUrl, sourceEpoch: snapshot.sourceEpoch ?? 0, offline: Boolean(snapshot.gatewayOffline) }, "rail")) return false;
      // Only now, so that nothing typed leaves this chat for one that did not open. Its box takes the words over when it is drawn.
      if (gatewayUrl && !isRemoteMember(member) && (text.trim() || files.getSnapshot().attachments.length)) {
        returnDraftToSession(ui, { gatewayUrl, agentId: member.agentId, sessionId: member.sessionId }, text, "", files);
        clear();
      }
      return true;
    },
    prepareDockedChat(agent, { text, files, clear }) {
      const current = resolveDock(ui.store.getSnapshot(), agent.key, agent.gatewayUrl ?? null, agent.sourceEpoch ?? 0);
      if (!current || current.authority.sessionId !== agent.seat || current.authority.agentId !== agent.agentId) return false;
      if (text.trim() || files.getSnapshot().attachments.length) {
        returnDraftToSession(ui, current.authority, text, "", files);
        clear();
      }
      return true;
    },
    renderCornerDraft(agent, render) {
      const current = resolveDock(ui.store.getSnapshot(), agent.key, agent.gatewayUrl ?? null, agent.sourceEpoch ?? 0);
      if (!current || current.authority.sessionId !== agent.seat || current.authority.agentId !== agent.agentId) return null;
      const { name, authority } = current;
      const viewer = ui.store.cacheAuthority;
      return createElement(SurfaceFrameContext.Provider, {
        value: { key: `corner-chat:${agent.key}`, placement: "rail", underAppHeader: false },
      }, createElement(Conversation, {
        key: authority.sessionId, params: { mode: "session", target: name, ...authority },
        chatBinding: exactAgentSideChatBinding(authority, name),
        active: false, updateParams: () => {},
        renderDraft: draft => render(draft, (text, files) => {
          // A rejected send can outlive the corner. Restore it to the exact
          // original session, even when a different view owns the editor now.
          if (viewer === ui.store.cacheAuthority && !ui.store.replacingPublishedAuthority) {
            returnDraftToSession(ui, authority, text, "", files);
          }
          files.dispose();
        }),
      }));
    },
    renderDockedChat(props) {
      return createElement(DockedChat, props);
    },
    notices: {
      getSnapshot: () => notices,
      subscribe(listener) {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
      dismiss(keys) {
        const next = notices.filter(({ key }) => !keys.includes(key));
        if (next.length !== notices.length) publish(next.length ? next : NONE);
      },
    },
    dispose() {
      stopWritten();
      stopEnds();
      for (const { release } of waiting.values()) release();
      waiting.clear();
      publish(NONE);
    },
  };
}
