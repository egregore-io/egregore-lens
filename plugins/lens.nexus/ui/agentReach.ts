// What Lens needs to let the person write to an agent from anywhere: who
// there is, who was written to last, the live chat with one of them, and the
// answers that came while its chat was not in sight.
import { createElement, useMemo, useSyncExternalStore } from "react";
import { LookedAtContext, type AgentNotice, type AgentReach, type DockedChatProps, type ReachableAgent } from "@/stores/workbench/agentReach";
import { SurfaceFrameContext } from "@/ui/workbench/frame/surfaceHeader";
import { resolveAgentActivity } from "./agentActivity";
import { isBridgeOnlyAuthority, isLocalGatewayAuthority } from "./bridgeAgents";
import { makeConversation } from "./components/Conversation";
import { switcherOrder } from "./components/PhoneAgentSwitcher";
import { useNexusSnapshot } from "./hooks";
import { isLivePresence, isRemoteMember, isSignInRequiredPresence, isUnreachablePresence, remoteNodeOf, SIGN_IN_REQUIRED_LABEL, type NexusMember } from "./model";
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
const same = (url: string) => url.trim().replace(/\/+$/, "");
/** Without a Gateway Lens reads this computer's agents over the bridge: a local address then names the same agents. */
const leadsHere = (asked: string, here: string | null) => here && !isBridgeOnlyAuthority(asked) && !isBridgeOnlyAuthority(here)
  ? same(asked) === same(here)
  : isLocalGatewayAuthority(asked) && isLocalGatewayAuthority(here);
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
      : away ? "Offline" : activity.working ? "Working" : activity.laneState.id === "waiting" ? "Waiting on you" : "Quiet",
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
  const openMember = (member: NexusMember | null, gatewayUrl?: string | null) => {
    const snapshot = ui.store.getSnapshot();
    if (!member?.agentId || !member.sessionId || (gatewayUrl && !leadsHere(gatewayUrl, gatewayOf(snapshot)))) return false;
    return openRosterAgent(ui, member, { gatewayUrl: gatewayOf(snapshot), sourceEpoch: snapshot.sourceEpoch ?? 0, offline: Boolean(snapshot.gatewayOffline) });
  };
  const Conversation = makeConversation(ui);
  function resolveDock(snapshot: NexusSnapshot, agentKey: string, gatewayUrl: string | null, sourceEpoch: number) {
    const member = memberOf(snapshot, agentKey);
    if (!member || (isRemoteMember(member) && !remoteNodeOf(member)) || ui.store.replacingPublishedAuthority || snapshot.statusRetryPending) return null;
    return resolveCurrentAgentOpenAuthority({
      snapshot, member, capturedGatewayUrl: gatewayUrl, capturedSourceEpoch: sourceEpoch,
    });
  }

  function DockedChat({ agentKey, seat, gatewayUrl, sourceEpoch, active, lookedAt }: DockedChatProps) {
    const snapshot = useNexusSnapshot(ui.store);
    const frame = useMemo(() => ({
      key: `corner-chat:${agentKey}`, placement: "rail" as const, underAppHeader: false,
    }), [agentKey]);
    const resolved = resolveDock(snapshot, agentKey, gatewayUrl, sourceEpoch);
    const current = seat && resolved?.authority.sessionId !== seat ? null : resolved;
    if (!current) return createElement("div", { role: "status", className: "nx-banner" }, "Chat unavailable. Reopen it from the current list of agents.");
    const { name, authority } = current;
    const mode = authority.node && !ui.isOwnerRemoteNode(authority.node) ? "dm" : "session";
    const { params, chatBinding } = ui.buildConversationOpenSpec(mode, name, { authority });
    return createElement(SurfaceFrameContext.Provider, { value: frame },
      createElement(LookedAtContext.Provider, { value: lookedAt },
        createElement(Conversation, {
          key: authority.sessionId,
          params, chatBinding,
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
    openChat: (key, gatewayUrl) => openMember(memberOf(ui.store.getSnapshot(), key), gatewayUrl),
    openChatNamed: (name, gatewayUrl) => openMember(ui.memberForAgent(name), gatewayUrl),
    dockChat(key) {
      const snapshot = ui.store.getSnapshot();
      const member = memberOf(snapshot, key);
      if (!member?.agentId || !member.sessionId) return false;
      return openRosterAgent(ui, member, {
        gatewayUrl: gatewayOf(snapshot), sourceEpoch: snapshot.sourceEpoch ?? 0, offline: Boolean(snapshot.gatewayOffline),
      }, "rail");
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
