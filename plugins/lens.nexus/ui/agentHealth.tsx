import type { AgentHealthAlert } from "@/ports/attention";
import {
  harnessLabel,
  isHumanMember,
  isRemoteMember,
  isSignInRequiredPresence,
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
 * Roster presence that needs the person (item 4). The daemon reports
 * these: a harness on a setup or sign-in screen and an agent that is
 * running but takes no input. Plain offline is not an alert: paused
 * and retired agents are offline on purpose.
 */
const UNREACHABLE_PRESENCE = new Set(["unreachable", "not_responding", "unresponsive"]);

export function healthKind(
  presence: string | null | undefined,
  options?: { remote?: boolean },
): AgentHealthAlert["kind"] | null {
  const value = presence?.trim().toLowerCase() ?? "";
  if (isSignInRequiredPresence(value)) return "setup";
  if (UNREACHABLE_PRESENCE.has(value)) {
    return options?.remote ? null : "unreachable";
  }
  return null;
}

/**
 * Health state for a roster member. A remote agent whose link is down is a
 * computer connectivity problem, not an agent health alert; a remote agent
 * whose computer is connected and reports sign-in required still alerts.
 */
export function memberHealthKind(
  member: NexusMember | null | undefined,
): AgentHealthAlert["kind"] | null {
  if (!member || isHumanMember(member)) return null;
  return healthKind(member.presence, { remote: isRemoteMember(member) });
}

/**
 * The sign-in action: open the agent's lane, where the composer shows
 * its health alert and the terminal to finish in. The Needs-you alert and every
 * roster row or card that shows "Sign-in required" go through here. Returns
 * false when the member is not an agent in a health state or has no session.
 */
export function openAgentHealthLane(
  ui: Pick<NexusUi, "openConversation" | "isOwnerRemoteNode">,
  member: NexusMember,
): boolean {
  if (memberHealthKind(member) === null) return false;
  const sessionId = member.sessionId?.trim();
  if (!member.agentId || !sessionId) return false;
  const node = remoteNodeOf(member);
  const openMode = !isRemoteMember(member) || ui.isOwnerRemoteNode?.(node) ? "session" : "dm";
  ui.openConversation(openMode, member.name, {
    agentId: member.agentId,
    sessionId,
    ...(node ? { node } : {}),
  });
  return true;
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
      const kind = memberHealthKind(member);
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
            openAgentHealthLane(ui, matches[0]!);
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
