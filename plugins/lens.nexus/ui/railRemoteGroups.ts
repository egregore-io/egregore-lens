// T-960: the Nexus rail's Agents list shows local agents first, then remote
// agents grouped by node under a "Remote · <node>" header. Remote groups start
// collapsed. The operator can hide all remote agents, one node, or one remote
// agent from the rail; each has a matching "Show …" in the Agents filter menu.
// Hiding is a rail-only view choice: search, @mention and the Agents page still
// list every agent. The choice is stored with the rail's other view state
// (plugin storage), so it survives restarts.
import { isRemoteMember, memberShortName, remoteNodeOf, type NexusMember } from "./model";

export const REMOTE_RAIL_KEY = "rail.remoteAgents";

export type HiddenRemoteAgent = Readonly<{ key: string; label: string }>;

export type RemoteRailPrefs = Readonly<{
  /** Every remote agent is hidden from the rail. */
  hideAll: boolean;
  /** Nodes whose agents are hidden from the rail. */
  hiddenNodes: readonly string[];
  /** Single remote agents hidden from the rail. */
  hiddenAgents: readonly HiddenRemoteAgent[];
  /** Nodes whose group the operator opened (groups start collapsed). */
  openNodes: readonly string[];
}>;

export const DEFAULT_REMOTE_RAIL_PREFS: RemoteRailPrefs = Object.freeze({
  hideAll: false,
  hiddenNodes: Object.freeze([]) as readonly string[],
  hiddenAgents: Object.freeze([]) as readonly HiddenRemoteAgent[],
  openNodes: Object.freeze([]) as readonly string[],
});

/** A remote agent without a node name still groups somewhere truthful. */
const UNKNOWN_NODE = "remote";

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const clean = item.trim().toLowerCase();
    if (clean && !out.includes(clean)) out.push(clean);
  }
  return out;
}

/** Stored prefs are read defensively: anything malformed reads as the default. */
export function readRemoteRailPrefs(raw: unknown): RemoteRailPrefs {
  if (!raw || typeof raw !== "object") return DEFAULT_REMOTE_RAIL_PREFS;
  const value = raw as Record<string, unknown>;
  const hiddenAgents: HiddenRemoteAgent[] = [];
  if (Array.isArray(value.hiddenAgents)) {
    for (const item of value.hiddenAgents) {
      if (!item || typeof item !== "object") continue;
      const { key, label } = item as Record<string, unknown>;
      if (typeof key !== "string" || !key.trim()) continue;
      if (hiddenAgents.some((entry) => entry.key === key)) continue;
      hiddenAgents.push({
        key,
        label: typeof label === "string" && label.trim() ? label : key,
      });
    }
  }
  return {
    hideAll: value.hideAll === true,
    hiddenNodes: stringList(value.hiddenNodes),
    hiddenAgents,
    openNodes: stringList(value.openNodes),
  };
}

/** The group a remote member sits in; null for a local member. */
export function remoteRailNode(member: NexusMember): string | null {
  if (!isRemoteMember(member)) return null;
  return remoteNodeOf(member) ?? UNKNOWN_NODE;
}

/**
 * A remote agent's durable rail identity: its node plus its agent id (the
 * session changes on restart), or its short name when no id is known.
 */
export function remoteAgentRailKey(member: NexusMember): string | null {
  const node = remoteRailNode(member);
  if (!node) return null;
  const id = member.agentId?.trim() || memberShortName(member);
  return `${node}/${id}`;
}

export type RemoteRailGroup = Readonly<{
  node: string;
  members: readonly NexusMember[];
  open: boolean;
}>;

export type RailMemberGroups = Readonly<{
  local: readonly NexusMember[];
  groups: readonly RemoteRailGroup[];
  /** Members the rail hides (all remote, a node, or one agent). */
  hiddenCount: number;
}>;

/**
 * Splits the already filtered and sorted Agents list: locals in their order,
 * then one group per node (A–Z) holding that node's visible agents in the
 * same order. A group whose agents are all hidden is not drawn.
 */
export function groupRailMembers(
  members: readonly NexusMember[],
  prefs: RemoteRailPrefs,
): RailMemberGroups {
  const local: NexusMember[] = [];
  const byNode = new Map<string, NexusMember[]>();
  let hiddenCount = 0;
  const hiddenNodes = new Set(prefs.hiddenNodes);
  const hiddenAgents = new Set(prefs.hiddenAgents.map((entry) => entry.key));
  for (const member of members) {
    const node = remoteRailNode(member);
    if (!node) {
      local.push(member);
      continue;
    }
    const key = remoteAgentRailKey(member);
    if (prefs.hideAll || hiddenNodes.has(node) || (key && hiddenAgents.has(key))) {
      hiddenCount += 1;
      continue;
    }
    const list = byNode.get(node);
    if (list) list.push(member);
    else byNode.set(node, [member]);
  }
  const openNodes = new Set(prefs.openNodes);
  const groups = [...byNode.entries()]
    .sort(([left], [right]) => left.localeCompare(right, undefined, { sensitivity: "base" }))
    .map(([node, nodeMembers]) => ({ node, members: nodeMembers, open: openNodes.has(node) }));
  return { local, groups, hiddenCount };
}

function withItem(list: readonly string[], item: string, present: boolean): string[] {
  const rest = list.filter((entry) => entry !== item);
  return present ? [...rest, item] : rest;
}

export function setRemoteGroupOpen(prefs: RemoteRailPrefs, node: string, open: boolean): RemoteRailPrefs {
  return { ...prefs, openNodes: withItem(prefs.openNodes, node, open) };
}

export function setRemoteHideAll(prefs: RemoteRailPrefs, hidden: boolean): RemoteRailPrefs {
  return { ...prefs, hideAll: hidden };
}

export function setRemoteNodeHidden(prefs: RemoteRailPrefs, node: string, hidden: boolean): RemoteRailPrefs {
  return { ...prefs, hiddenNodes: withItem(prefs.hiddenNodes, node, hidden) };
}

export function hideRemoteAgent(prefs: RemoteRailPrefs, member: NexusMember): RemoteRailPrefs {
  const key = remoteAgentRailKey(member);
  if (!key) return prefs;
  return {
    ...prefs,
    hiddenAgents: [
      ...prefs.hiddenAgents.filter((entry) => entry.key !== key),
      { key, label: member.name },
    ],
  };
}

export function showRemoteAgent(prefs: RemoteRailPrefs, key: string): RemoteRailPrefs {
  return { ...prefs, hiddenAgents: prefs.hiddenAgents.filter((entry) => entry.key !== key) };
}
