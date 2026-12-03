// T-960: the Nexus rail's Agents list shows local agents first, then remote
// agents grouped by node under a "Remote · <node>" header. Remote groups start
// collapsed. The operator can hide all remote agents, one node, or one remote
// agent from the rail; each has a matching "Show …" in the Agents filter menu.
// Hiding is a rail-only view choice: search, @mention and the Agents page still
// list every agent. The choice is stored with the rail's other view state
// (plugin storage), so it survives restarts. Node and agent choices belong to
// the Gateway whose roster named them (one bucket per Gateway URL); "hide all
// remote agents" applies everywhere.
import { isRemoteMember, remoteNodeOf, type NexusMember } from "./model";

export const REMOTE_RAIL_KEY = "rail.remoteAgents";

export type HiddenRemoteAgent = Readonly<{ key: string; label: string }>;

/** One Gateway's rail choices: node names and agent ids mean something only
 *  on the Gateway whose roster named them, so each Gateway keeps its own. */
export type GatewayRemoteRailPrefs = Readonly<{
  /** Nodes whose agents are hidden from the rail. */
  hiddenNodes: readonly string[];
  /** Single remote agents hidden from the rail. */
  hiddenAgents: readonly HiddenRemoteAgent[];
  /** Nodes whose group the operator opened (groups start collapsed). */
  openNodes: readonly string[];
}>;

export type RemoteRailPrefs = Readonly<{
  /** Every remote agent is hidden from the rail, on every Gateway. */
  hideAll: boolean;
  /** Per-Gateway choices, keyed by the Gateway URL that served the roster. */
  byGateway: Readonly<Record<string, GatewayRemoteRailPrefs>>;
}>;

/** What the rail applies for the current Gateway. */
export type RemoteRailView = Readonly<{ hideAll: boolean }> & GatewayRemoteRailPrefs;

const EMPTY_GATEWAY_PREFS: GatewayRemoteRailPrefs = Object.freeze({
  hiddenNodes: Object.freeze([]) as readonly string[],
  hiddenAgents: Object.freeze([]) as readonly HiddenRemoteAgent[],
  openNodes: Object.freeze([]) as readonly string[],
});

export const DEFAULT_REMOTE_RAIL_PREFS: RemoteRailPrefs = Object.freeze({
  hideAll: false,
  byGateway: Object.freeze({}),
});

/** A remote agent without a node name still groups somewhere truthful, but
 *  that group is never a stored identity (no node or agent hide). Its key can
 *  never be a real node name (node names are trimmed text, never NUL). */
export const UNRESOLVED_NODE = "\u0000unresolved";

/** The text a group header shows for its node. */
export function remoteGroupLabel(node: string): string {
  return node === UNRESOLVED_NODE ? "unknown" : node;
}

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

function readGatewayPrefs(raw: unknown): GatewayRemoteRailPrefs {
  if (!raw || typeof raw !== "object") return EMPTY_GATEWAY_PREFS;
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
    hiddenNodes: stringList(value.hiddenNodes),
    hiddenAgents,
    openNodes: stringList(value.openNodes),
  };
}

/** Stored prefs are read defensively: anything malformed reads as the default. */
export function readRemoteRailPrefs(raw: unknown): RemoteRailPrefs {
  if (!raw || typeof raw !== "object") return DEFAULT_REMOTE_RAIL_PREFS;
  const value = raw as Record<string, unknown>;
  const byGateway: Record<string, GatewayRemoteRailPrefs> = {};
  if (value.byGateway && typeof value.byGateway === "object") {
    for (const [gateway, prefs] of Object.entries(value.byGateway as Record<string, unknown>)) {
      const key = gatewayKey(gateway);
      if (key) byGateway[key] = readGatewayPrefs(prefs);
    }
  }
  return { hideAll: value.hideAll === true, byGateway };
}

function gatewayKey(gateway: string | null | undefined): string | null {
  const clean = gateway?.trim();
  return clean ? clean : null;
}

/** The choices that apply on `gateway` (none for an unknown Gateway). */
export function remoteRailView(prefs: RemoteRailPrefs, gateway: string | null | undefined): RemoteRailView {
  const key = gatewayKey(gateway);
  return { hideAll: prefs.hideAll, ...((key && prefs.byGateway[key]) || EMPTY_GATEWAY_PREFS) };
}

function updateGateway(
  prefs: RemoteRailPrefs,
  gateway: string | null | undefined,
  change: (current: GatewayRemoteRailPrefs) => GatewayRemoteRailPrefs,
): RemoteRailPrefs {
  const key = gatewayKey(gateway);
  if (!key) return prefs;
  return {
    ...prefs,
    byGateway: { ...prefs.byGateway, [key]: change(prefs.byGateway[key] ?? EMPTY_GATEWAY_PREFS) },
  };
}

/** The group a remote member sits in; null for a local member. */
export function remoteRailNode(member: NexusMember): string | null {
  if (!isRemoteMember(member)) return null;
  return remoteNodeOf(member) ?? UNRESOLVED_NODE;
}

/**
 * A remote agent's durable rail identity on its Gateway: its real node plus
 * its agent id (the session changes on restart). Null when either is unknown,
 * so a guessed identity is never stored.
 */
export function remoteAgentRailKey(member: NexusMember): string | null {
  if (!isRemoteMember(member)) return null;
  const node = remoteNodeOf(member);
  const id = member.agentId?.trim();
  return node && id ? `${node}/${id}` : null;
}

/** Only a real node name can be hidden on its own. */
export function canHideRemoteNode(node: string): boolean {
  return node !== UNRESOLVED_NODE;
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
  prefs: RemoteRailView,
): RailMemberGroups {
  const local: NexusMember[] = [];
  const byNode = new Map<string, NexusMember[]>();
  let hiddenCount = 0;
  const hiddenNodes = new Set(prefs.hiddenNodes);
  const hiddenAgents = new Set(prefs.hiddenAgents.map((entry) => entry.key));
  for (const member of members) {
    const node = remoteRailNode(member);
    if (node === null) {
      local.push(member);
      continue;
    }
    const realNode = remoteNodeOf(member);
    const key = remoteAgentRailKey(member);
    if (
      prefs.hideAll ||
      (realNode && hiddenNodes.has(realNode)) ||
      (key && hiddenAgents.has(key))
    ) {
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

export function setRemoteHideAll(prefs: RemoteRailPrefs, hidden: boolean): RemoteRailPrefs {
  return { ...prefs, hideAll: hidden };
}

export function setRemoteGroupOpen(
  prefs: RemoteRailPrefs,
  gateway: string | null | undefined,
  node: string,
  open: boolean,
): RemoteRailPrefs {
  return updateGateway(prefs, gateway, (current) => ({
    ...current,
    openNodes: withItem(current.openNodes, node, open),
  }));
}

export function setRemoteNodeHidden(
  prefs: RemoteRailPrefs,
  gateway: string | null | undefined,
  node: string,
  hidden: boolean,
): RemoteRailPrefs {
  if (hidden && !canHideRemoteNode(node)) return prefs;
  return updateGateway(prefs, gateway, (current) => ({
    ...current,
    hiddenNodes: withItem(current.hiddenNodes, node, hidden),
  }));
}

export function hideRemoteAgent(
  prefs: RemoteRailPrefs,
  gateway: string | null | undefined,
  member: NexusMember,
): RemoteRailPrefs {
  const key = remoteAgentRailKey(member);
  if (!key) return prefs;
  return updateGateway(prefs, gateway, (current) => ({
    ...current,
    hiddenAgents: [
      ...current.hiddenAgents.filter((entry) => entry.key !== key),
      { key, label: member.name },
    ],
  }));
}

export function showRemoteAgent(
  prefs: RemoteRailPrefs,
  gateway: string | null | undefined,
  key: string,
): RemoteRailPrefs {
  return updateGateway(prefs, gateway, (current) => ({
    ...current,
    hiddenAgents: current.hiddenAgents.filter((entry) => entry.key !== key),
  }));
}
