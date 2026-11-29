import type { AgentHealthAlert } from "@/ports/attention";
import { harnessLabel, visibleMembers, type NexusMember } from "./model";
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

/** Window-lifetime projection of the roster's health states. */
export function createAgentHealthSource(ui: NexusUi) {
  const { store } = ui;
  const listeners = new Set<() => void>();
  // Same agent, same state: the first time Lens saw it, so the wait does not reset.
  const firstSeen = new Map<string, number>();
  let lastMembers: readonly NexusMember[] | undefined;
  let lastAvatars: unknown;
  let lastGateway: string | null | undefined;
  let snapshot = NO_ALERTS;
  let active = true;

  function refresh() {
    if (!active) return;
    const roster = store.getSnapshot();
    const gateway = roster.status?.connected ? roster.status.gatewayUrl ?? null : null;
    if (roster.members === lastMembers && roster.avatars === lastAvatars && gateway === lastGateway) return;
    lastMembers = roster.members;
    lastAvatars = roster.avatars;
    lastGateway = gateway;
    const keys = new Set<string>();
    const now = Date.now();
    const next = gateway ? visibleMembers(roster.members).flatMap((member): AgentHealthAlert[] => {
      const kind = member.agent === "human" ? null : healthKind(member.presence);
      if (!kind || !member.agentId) return [];
      const key = `health:${gateway}:${member.agentId}:${kind}`;
      keys.add(key);
      if (!firstSeen.has(key)) firstSeen.set(key, now);
      const harness = member.agent;
      return [{
        key,
        kind,
        title: kind === "setup" ? `${member.name} needs setup in its terminal` : `${member.name} is running but not taking input`,
        detail: kind === "setup"
          ? "Its harness is on a setup or sign-in screen. Finish it in the terminal; messages wait until it is back."
          : "Messages to it are not being read. Open its terminal to see what it is stuck on.",
        agent: {
          name: member.name,
          seed: avatarForMember(member, roster.avatars).seed,
          harnessLabel: harnessLabel(harness),
          ...(harness === "agy" ? {} : { harnessMark: <HarnessMark kind={harness} /> }),
        },
        runtimeLink: { kind: NEXUS_AGENT_LINK_KIND, source: gateway, targetId: member.agentId },
        sinceMs: firstSeen.get(key)!,
        open: () => {
          if (!active) return;
          const rosterNow = store.getSnapshot();
          if (!rosterNow.status?.connected || rosterNow.status.gatewayUrl !== gateway) return;
          const current = visibleMembers(rosterNow.members).find((entry) => entry.agentId === member.agentId);
          if (!current?.agentId || !current.sessionId?.trim()) return;
          ui.openConversation("session", current.name, { agentId: current.agentId, sessionId: current.sessionId });
        },
      }];
    }) : [];
    for (const key of firstSeen.keys()) if (!keys.has(key)) firstSeen.delete(key);
    const same = next.length === snapshot.length && next.every((alert, i) =>
      alert.key === snapshot[i]!.key && alert.title === snapshot[i]!.title && alert.agent.seed === snapshot[i]!.agent.seed);
    if (same) return;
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
