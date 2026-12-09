import type { AgentHealthAlert } from "@/ports/attention";
import {
  harnessLabel,
  isHumanMember,
  isRemoteMember,
  remoteNodeOf,
  visibleMembers,
  type NexusMember,
} from "./model";
import { NEXUS_AGENT_LINK_KIND } from "./projectNexusLinkWrite";
import type { NexusUi } from "./runtime";
import { HarnessMark } from "./shared";
import { avatarForMember } from "./store";

const NO_ALERTS: readonly AgentHealthAlert[] = [];

/**
 * Roster presence that needs the person (T-480 item 4). The daemon reports
 * these: a harness on a setup or sign-in screen (T-546) and an agent that is
 * running but takes no input (T-547). Plain offline is not an alert: paused
 * and retired agents are offline on purpose.
 */
const SETUP_PRESENCE = new Set(["needs_setup", "setup_required", "needs_login", "login_required", "needs_sign_in"]);
const UNREACHABLE_PRESENCE = new Set(["unreachable", "not_responding", "unresponsive"]);

export function healthKind(presence: string | null | undefined): AgentHealthAlert["kind"] | null {
  const value = presence?.trim().toLowerCase() ?? "";
  if (SETUP_PRESENCE.has(value)) return "setup";
  if (UNREACHABLE_PRESENCE.has(value)) return "unreachable";
  return null;
}

function currentHealthSource(store: NexusUi["store"]) {
  const snapshot = store.getSnapshot();
  if (store.replacingPublishedAuthority) return null;
  if (!snapshot.status?.connected || !snapshot.status.gatewayUrl) return null;
  if (
    (snapshot.sourceEpoch !== undefined || snapshot.rosterEpoch !== undefined) &&
    snapshot.rosterEpoch !== (snapshot.sourceEpoch ?? 0)
  ) {
    return null;
  }
  return {
    gateway: snapshot.status.gatewayUrl,
    sourceEpoch: snapshot.sourceEpoch,
    rosterEpoch: snapshot.rosterEpoch,
    snapshot,
  };
}

/** Window-lifetime projection of the roster's health states. */
export function createAgentHealthSource(ui: NexusUi) {
  const { store } = ui;
  const listeners = new Set<() => void>();
  // Same agent, same state: the first time Lens saw it, so the wait does not reset.
  const firstSeen = new Map<string, number>();
  let lastMembers: readonly NexusMember[] | undefined;
  let lastAvatars: unknown;
  let lastGateway: string | null | undefined;
  let lastSourceEpoch: number | undefined;
  let lastRosterEpoch: number | null | undefined;
  let lastReplacing: boolean | undefined;
  let lastSessions: string[] = [];
  let snapshot = NO_ALERTS;
  let active = true;

  function refresh() {
    if (!active) return;
    const raw = store.getSnapshot();
    const live = currentHealthSource(store);
    const gateway = live?.gateway ?? null;
    const replacing = Boolean(store.replacingPublishedAuthority);
    if (
      raw.members === lastMembers &&
      raw.avatars === lastAvatars &&
      gateway === lastGateway &&
      raw.sourceEpoch === lastSourceEpoch &&
      raw.rosterEpoch === lastRosterEpoch &&
      replacing === lastReplacing
    ) {
      return;
    }
    lastMembers = raw.members;
    lastAvatars = raw.avatars;
    lastGateway = gateway;
    lastSourceEpoch = raw.sourceEpoch;
    lastRosterEpoch = raw.rosterEpoch;
    lastReplacing = replacing;
    const keys = new Set<string>();
    const nextSessions: string[] = [];
    const now = Date.now();
    const next = live ? visibleMembers(live.snapshot.members).flatMap((member): AgentHealthAlert[] => {
      const kind = isHumanMember(member) ? null : healthKind(member.presence);
      if (!kind || !member.agentId) return [];
      const memberNode = remoteNodeOf(member);
      const scope = memberNode ? `remote:${memberNode}` : "local";
      const key = `health:${live.gateway}:${scope}:${member.agentId}:${kind}`;
      keys.add(key);
      if (!firstSeen.has(key)) firstSeen.set(key, now);
      const harness = member.agent;
      const sessionId = member.sessionId?.trim() || "";
      nextSessions.push(sessionId);
      const capturedGateway = live.gateway;
      const capturedEpoch = live.sourceEpoch;
      return [{
        key,
        kind,
        title: kind === "setup" ? `${member.name} needs setup in its terminal` : `${member.name} is running but not taking input`,
        detail: kind === "setup"
          ? "Its harness is on a setup or sign-in screen. Open its lane and switch to its terminal to finish; messages wait until it is back."
          : "Messages to it are not being read. Open its lane to check its status or switch to its terminal.",
        agent: {
          name: member.name,
          seed: avatarForMember(member, live.snapshot.avatars).seed,
          harnessLabel: harnessLabel(harness),
          ...(harness === "agy" ? {} : { harnessMark: <HarnessMark kind={harness} /> }),
        },
        runtimeLink: { kind: NEXUS_AGENT_LINK_KIND, source: live.gateway, targetId: member.agentId },
        sinceMs: firstSeen.get(key)!,
        ...(sessionId ? {
          open: () => {
            if (!active) return;
            const currentSource = currentHealthSource(store);
            if (!currentSource || currentSource.gateway !== capturedGateway || currentSource.sourceEpoch !== capturedEpoch) return;
            const matches = visibleMembers(currentSource.snapshot.members).filter(
              (entry) =>
                entry.agentId === member.agentId &&
                (entry.sessionId?.trim() || "") === sessionId &&
                remoteNodeOf(entry) === memberNode,
            );
            if (matches.length !== 1) return;
            const current = matches[0]!;
            if (isHumanMember(current) || healthKind(current.presence) === null) return;
            const currentSessionId = current.sessionId?.trim();
            if (!current.agentId || !currentSessionId) return;
            const currentNode = remoteNodeOf(current);
            const openMode =
              !isRemoteMember(current) || ui.isOwnerRemoteNode?.(currentNode)
                ? "session"
                : "dm";
            ui.openConversation(openMode, current.name, {
              agentId: current.agentId,
              sessionId: currentSessionId,
              ...(currentNode ? { node: currentNode } : {}),
            });
          },
        } : {}),
      }];
    }) : [];
    for (const key of firstSeen.keys()) if (!keys.has(key)) firstSeen.delete(key);
    const same = next.length === snapshot.length && next.every((alert, i) =>
      alert.key === snapshot[i]!.key &&
      alert.title === snapshot[i]!.title &&
      alert.detail === snapshot[i]!.detail &&
      alert.agent.seed === snapshot[i]!.agent.seed &&
      nextSessions[i] === lastSessions[i] &&
      Boolean(alert.open) === Boolean(snapshot[i]!.open));
    if (same) return;
    lastSessions = nextSessions;
    snapshot = next.length ? next : NO_ALERTS;
    for (const listener of listeners) listener();
  }

  const offRoster = store.subscribe(refresh);
  refresh();
  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    dispose() {
      active = false;
      offRoster();
      snapshot = NO_ALERTS;
      firstSeen.clear();
      for (const listener of listeners) listener();
      listeners.clear();
    },
  };
}
