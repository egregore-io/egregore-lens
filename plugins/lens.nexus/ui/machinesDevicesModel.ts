/**
 * Pure projection model for Settings > Machines and Devices.
 *
 * Zero React, zero side effects, zero store reads. Projects `DevicesStore`,
 * `PeerLinksStore`, and `NexusStore` snapshots into the Map, Cards, and List
 * views plus detail panels for devices, linked machines, the way in, this
 * computer, passkeys, pending requests, and active invitations.
 */

import {
  displayHost,
  pairingSupported,
  reachableAddress,
  type DeviceEnrollment,
  type DeviceKind,
  type OwnerDevice,
  type RemoteAccessPolicy,
} from "./devicesApi";
import type { DevicesStoreSnapshot } from "./devicesStore";
import {
  cleanNexusVersion,
  formatRelativeSeen,
  formatTimeLeft,
  nexusVersionsDiffer,
  type PeerInvite,
  type PeerLink,
} from "./linksApi";
import { linkErrorWords } from "./linkErrorWords";
import type { PeerLinksStoreSnapshot } from "./peerLinksStore";
import {
  agentMembers,
  isRemoteMember,
  remoteNodeOf,
  type NexusMember,
  type NexusRuntime,
  type NexusThread,
} from "./model";
import { OPT_IN_EGREGORE_RELAY_URL } from "./ownerAuthPolicy";

export type ReachWayKind =
  | "none"
  | "egregore_relay"
  | "self_hosted_relay"
  | "proxy"
  | "direct";

export type ReachWaySpec = Readonly<{
  kind: ReachWayKind;
  name: string;
  hint: string;
  needsAddress: boolean;
}>;

export const REACH_WAY_SPECS: readonly ReachWaySpec[] = [
  {
    kind: "none",
    name: "Your network only",
    hint: "Nothing leaves your network.",
    needsAddress: false,
  },
  {
    kind: "egregore_relay",
    name: "Egregore relay",
    hint: "Reach this computer from anywhere.",
    needsAddress: false,
  },
  {
    kind: "self_hosted_relay",
    name: "Your own relay",
    hint: "Yours, or your company’s.",
    needsAddress: true,
  },
  {
    kind: "proxy",
    name: "A tunnel",
    hint: "Tailscale, Cloudflare Tunnel, ngrok: one you already use.",
    needsAddress: true,
  },
  {
    kind: "direct",
    name: "Your own address",
    hint: "A web address you run in front of this computer.",
    needsAddress: true,
  },
];

export type TheWayInModel = Readonly<{
  enabled: boolean;
  way: ReachWayKind;
  wayName: string;
  wayHint: string;
  usesEgregoreRelay: boolean;
  needsRelayConsent: boolean;
  address: string;
  reachableHost: string | null;
  /** The whole address phones open; `address` is what the person typed. */
  reachableAddress: string | null;
  pairingReady: boolean;
  tunnelState: string | null;
  tunnelError: string | null;
  policyRevision: number;
}>;

export type PendingDeviceRequestModel = Readonly<{
  enrollmentId: string;
  label: string;
  confirmationCode: string;
  deviceKind: DeviceKind;
  whenLabel: string;
}>;

export type PairedDeviceRowModel = Readonly<{
  id: string;
  label: string;
  deviceKind: DeviceKind;
  online: boolean;
  canSee: boolean;
  canMessage: boolean;
  seenLabel: string;
  pairedLabel: string;
  summaryLine: string;
  raw: OwnerDevice;
}>;

export type RemovedDeviceRowModel = Readonly<{
  id: string;
  label: string;
  removedLabel: string;
}>;

export type PasskeyRowModel = Readonly<{
  id: string;
  label: string;
  detailLine: string;
}>;

export type MachineAgentRowModel = Readonly<{
  agentId: string;
  name: string;
  subtitle: string;
  member: NexusMember;
}>;

export type LinkedMachineRowModel = Readonly<{
  id: string;
  node: string;
  mine: boolean;
  ownerName: string | null;
  connected: boolean;
  status: PeerLink["status"];
  remoteNexusVersion: string | null;
  versionDiffers: boolean;
  queuedDmCount: number;
  sinceLabel: string | null;
  /** Why it cannot connect, in plain words. */
  trouble: string | null;
  agents: readonly MachineAgentRowModel[];
  sharedThreads: readonly string[];
  summaryLine: string;
  raw: PeerLink;
}>;

export type PeerInviteRowModel = Readonly<{
  id: string;
  inviteId: string;
  node: string;
  mine: boolean;
  timeLeftLabel: string;
}>;

export type LocalAgentModel = Readonly<{ agentId: string; name: string }>;

export type ThisComputerModel = Readonly<{
  /** The agents here that another computer can be shown. */
  agents: readonly LocalAgentModel[];
  name: string;
  localAgentCount: number;
  nexusVersion: string | null;
  reachableAddress: string | null;
  connected: boolean;
  nodeId: string;
  signingFingerprint: string;
}>;

export type MachinesHeroModel =
  | Readonly<{ kind: "request"; request: PendingDeviceRequestModel }>
  | Readonly<{ kind: "queued"; machine: LinkedMachineRowModel }>
  | Readonly<{ kind: "connected"; count: number; summary: string }>
  | Readonly<{ kind: "only_this" }>;

export type MachinesDevicesViewModel = Readonly<{
  gatewayRequired: boolean;
  connectedCount: number;
  connectedDevicesCount: number;
  connectedMachinesCount: number;
  statusSummary: string;
  wayIn: TheWayInModel;
  thisComputer: ThisComputerModel;
  pendingRequests: readonly PendingDeviceRequestModel[];
  devices: readonly PairedDeviceRowModel[];
  filteredDevices: readonly PairedDeviceRowModel[];
  removedDevices: readonly RemovedDeviceRowModel[];
  passkeys: readonly PasskeyRowModel[];
  ownerEnrolled: boolean;
  machines: readonly LinkedMachineRowModel[];
  filteredMachines: readonly LinkedMachineRowModel[];
  invites: readonly PeerInviteRowModel[];
  availableChannels: readonly string[];
  hero: MachinesHeroModel;
}>;

const ONLINE_WINDOW_MS = 5 * 60_000;
const EGREGORE_RELAY_HOST = displayHost(OPT_IN_EGREGORE_RELAY_URL);

export function classifyReachWay(
  policy: RemoteAccessPolicy | null | undefined,
): ReachWayKind {
  if (!policy) return "none";
  if (policy.carrierMode === "proxy") return "proxy";
  if (policy.carrierMode === "direct" && policy.publicUrl?.trim()) {
    return "direct";
  }
  if (policy.carrierMode === "relay") {
    const url = policy.relayUrl?.trim() || "";
    if (
      url === OPT_IN_EGREGORE_RELAY_URL ||
      (url && displayHost(url) === EGREGORE_RELAY_HOST)
    ) {
      return "egregore_relay";
    }
    if (url) return "self_hosted_relay";
  }
  return "none";
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

function formatDay(at: number | null | undefined): string {
  if (typeof at !== "number" || !Number.isFinite(at) || at <= 0) return "recently";
  return new Date(at).toLocaleDateString(undefined, {
    day: "numeric",
    month: "long",
  });
}

export function formatSinceTimestamp(
  timestamp: number | null | undefined,
  now: number,
): string | null {
  if (typeof timestamp !== "number" || !Number.isFinite(timestamp) || timestamp <= 0) {
    return null;
  }
  const ms = timestamp < 1e11 ? timestamp * 1000 : timestamp;
  const date = new Date(ms);
  const nowDate = new Date(now);
  const time = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const sameDay =
    date.getFullYear() === nowDate.getFullYear() &&
    date.getMonth() === nowDate.getMonth() &&
    date.getDate() === nowDate.getDate();
  if (sameDay) return time;
  const startOfToday = new Date(
    nowDate.getFullYear(),
    nowDate.getMonth(),
    nowDate.getDate(),
  ).getTime();
  const days = Math.ceil((startOfToday - ms) / 86_400_000);
  if (days === 1) return `yesterday, ${time}`;
  const day = date.toLocaleDateString(undefined, { day: "numeric", month: "short" });
  return `${day}, ${time}`;
}

function scopesPhrase(canSee: boolean, canMessage: boolean): string {
  if (canSee && canMessage) return "sees and messages your agents";
  if (canSee) return "sees your agents";
  if (canMessage) return "messages your agents";
  return "can do nothing yet";
}

export type BuildMachinesDevicesModelInput = Readonly<{
  connected: boolean;
  gatewayAvailable?: boolean;
  members: readonly NexusMember[];
  runtimes: readonly NexusRuntime[];
  threads: readonly NexusThread[];
  devicesState: DevicesStoreSnapshot;
  peerLinksState: PeerLinksStoreSnapshot;
  search: string;
  now?: number;
}>;

export function buildMachinesDevicesViewModel(
  input: BuildMachinesDevicesModelInput,
): MachinesDevicesViewModel {
  const now = input.now ?? Date.now();
  const overview = input.devicesState.overview;
  const policy = overview?.remoteAccess ?? null;
  const way = classifyReachWay(policy);
  const spec =
    REACH_WAY_SPECS.find((s) => s.kind === way) ?? REACH_WAY_SPECS[0]!;
  const remoteOn = policy?.enabled === true;
  const effectiveAddr = reachableAddress(policy);
  const targetRelayHost =
    way === "egregore_relay"
      ? displayHost(policy?.relayUrl || OPT_IN_EGREGORE_RELAY_URL).toLowerCase()
      : way === "self_hosted_relay"
        ? displayHost(policy?.relayUrl).toLowerCase()
        : "";
  const relayConsentValid = Boolean(
    targetRelayHost &&
      typeof policy?.relayConsentAt === "number" &&
      Number.isFinite(policy.relayConsentAt) &&
      policy.relayConsentAt > 0 &&
      (policy.relayConsentHost?.trim().toLowerCase() ?? "") === targetRelayHost,
  );
  const needsRelayConsent =
    (way === "egregore_relay" || way === "self_hosted_relay") &&
    !relayConsentValid;

  const wayIn: TheWayInModel = {
    enabled: remoteOn,
    way,
    wayName: spec.name,
    wayHint: spec.hint,
    usesEgregoreRelay: way === "egregore_relay",
    needsRelayConsent,
    address:
      way === "self_hosted_relay"
        ? (policy?.relayUrl?.trim() ?? "")
        : way === "proxy" || way === "direct"
          ? (policy?.publicUrl?.trim() ?? "")
          : "",
    reachableHost: effectiveAddr ? displayHost(effectiveAddr) : null,
    reachableAddress: effectiveAddr ?? null,
    pairingReady: pairingSupported(overview),
    tunnelState: policy?.tunnelStatus?.state ?? null,
    tunnelError: policy?.tunnelStatus?.lastError ?? null,
    policyRevision: policy?.policyRevision ?? 0,
  };

  const allAgents = agentMembers(input.members, input.runtimes);
  const localAgents = allAgents.filter((m) => !isRemoteMember(m));
  const localVersion = cleanNexusVersion(input.peerLinksState.localNexusVersion);

  const thisComputer: ThisComputerModel = {
    name: input.peerLinksState.localNode?.trim() || "This computer",
    localAgentCount: localAgents.length,
    agents: localAgents.flatMap(({ agentId, name }) => agentId ? [{ agentId, name }] : []),
    nexusVersion: localVersion,
    reachableAddress: effectiveAddr ? displayHost(effectiveAddr) : null,
    connected: input.connected,
    nodeId: overview?.nodeId ?? "",
    signingFingerprint:
      overview?.signingFingerprint || input.peerLinksState.fingerprint || "",
  };

  const pendingRequests: PendingDeviceRequestModel[] = (
    overview?.enrollments ?? []
  )
    .filter((e: DeviceEnrollment) => e.status === "claimed")
    .map((e) => ({
      enrollmentId: e.enrollmentId,
      label: e.label?.trim() || "New device",
      confirmationCode: e.confirmationCode,
      deviceKind: e.deviceKind ?? "phone",
      whenLabel: formatRelativeSeen(e.claimedAt ?? e.createdAt, now, "words") ?? "just now",
    }));

  const rawDevices = overview?.devices ?? [];
  const activeDevices = rawDevices.filter((d) => d.status === "active");
  const ownerPasskeys = activeDevices.filter((d) => d.role === "owner");
  const nonOwnerDevices = activeDevices.filter((d) => d.role !== "owner");

  const devices: PairedDeviceRowModel[] = nonOwnerDevices
    .map((d) => {
      const online = Boolean(
        remoteOn &&
          d.lastSeenAt &&
          now - d.lastSeenAt < ONLINE_WINDOW_MS,
      );
      const canSee = d.scopes.includes("read");
      const canMessage = d.scopes.includes("message");
      const seenLabel =
        formatRelativeSeen(d.lastSeenAt, now, "words") ??
        formatDay(d.approvedAt);
      const summaryLine = online
        ? `Connected, ${scopesPhrase(canSee, canMessage)}`
        : !remoteOn
          ? "Cannot connect, the way in is closed"
          : `Last used ${seenLabel}`;
      return {
        id: d.deviceId,
        label: d.label,
        deviceKind: d.deviceKind,
        online,
        canSee,
        canMessage,
        seenLabel,
        pairedLabel: formatDay(d.approvedAt),
        summaryLine,
        raw: d,
      };
    })
    .sort((a, b) => Number(b.online) - Number(a.online));

  const removedDevices: RemovedDeviceRowModel[] = rawDevices
    .filter((d) => d.status === "revoked")
    .map((d) => ({
      id: d.deviceId,
      label: d.label,
      removedLabel: formatDay(d.revokedAt),
    }));

  const passkeys: PasskeyRowModel[] = ownerPasskeys.map((pk) => {
    const made = `made ${formatDay(pk.createdAt)}`;
    const used = pk.lastSeenAt
      ? `used ${formatRelativeSeen(pk.lastSeenAt, now, "words") ?? formatDay(pk.lastSeenAt)}`
      : "not used yet";
    return {
      id: pk.deviceId,
      label: pk.label,
      detailLine: `${made}, ${used}`,
    };
  });

  const ownerEnrolled = input.devicesState.ownerAuth
    ? input.devicesState.ownerAuth.ownerEnrolled
    : passkeys.length > 0;

  const remoteByNode = new Map<string, NexusMember[]>();
  for (const m of allAgents) {
    if (!isRemoteMember(m)) continue;
    const node = remoteNodeOf(m)?.trim().toLowerCase();
    if (!node) continue;
    const bucket = remoteByNode.get(node) ?? [];
    bucket.push(m);
    remoteByNode.set(node, bucket);
  }

  const machines: LinkedMachineRowModel[] = input.peerLinksState.links
    .map((link) => {
      const key = link.node.trim().toLowerCase();
      const connected = link.status === "connected";
      const detail = input.peerLinksState.detailsByNode[link.node];
      const sharedThreads = (detail?.sharedThreads ?? []).map(
        (t) => t.threadName,
      );
      const agents: MachineAgentRowModel[] = (remoteByNode.get(key) ?? []).map(
        (member) => ({
          agentId: member.agentId ?? member.name,
          name: member.name,
          subtitle: connected
            ? member.currentWork?.trim() || "Quiet"
            : "Not reachable",
          member,
        }),
      );
      const queuedDmCount =
        typeof link.queuedDmCount === "number" && link.queuedDmCount > 0
          ? link.queuedDmCount
          : 0;
      const unreachableAt = link.lastDisconnectedAt ?? link.lastConnectedAt;
      const unreachableSince = connected
        ? null
        : formatSinceTimestamp(unreachableAt, now);
      const sinceLabel = formatRelativeSeen(
        connected ? link.lastConnectedAt : unreachableAt,
        now,
        "words",
      );
      const remoteNexusVersion = cleanNexusVersion(link.remoteNexusVersion);
      const versionDiffers = nexusVersionsDiffer(
        remoteNexusVersion,
        localVersion,
      );
      const agentCount = Math.max(agents.length, link.remoteAgentCount || 0);
      const mine = link.mode === "owner";
      const ownerPrefix = !mine && link.ownerName ? `${link.ownerName}’s, ` : "";
      const unreachableCopy = unreachableSince
        ? `Can't be reached since ${unreachableSince}`
        : "Can't be reached";
      const summaryLine = connected
        ? `${ownerPrefix}${plural(agentCount, "agent")}${
            sharedThreads.length > 0
              ? `, ${plural(sharedThreads.length, "shared channel")}`
              : ""
          }`
        : `${unreachableCopy}${
            queuedDmCount > 0
              ? `, ${plural(queuedDmCount, "message")} ${queuedDmCount === 1 ? "waits" : "wait"}`
              : ""
          }`;
      return {
        id: `machine:${link.node}`,
        node: link.node,
        mine,
        ownerName: link.ownerName?.trim() || null,
        connected,
        status: link.status,
        remoteNexusVersion,
        versionDiffers,
        queuedDmCount,
        sinceLabel,
        trouble: connected ? null : linkErrorWords(link.lastError),
        agents,
        sharedThreads,
        summaryLine,
        raw: link,
      };
    })
    .sort((a, b) => b.queuedDmCount - a.queuedDmCount || Number(b.connected) - Number(a.connected));

  const invites: PeerInviteRowModel[] = input.peerLinksState.invites
    .filter((inv: PeerInvite) => (inv.status ?? "active") === "active")
    .map((inv) => ({
      id: `invite:${inv.inviteId}`,
      inviteId: inv.inviteId,
      node: inv.node || "another computer",
      mine: inv.mode === "owner",
      timeLeftLabel: formatTimeLeft(inv.expiresAt, now),
    }));

  const q = input.search.trim().toLowerCase();
  const filteredDevices = q
    ? devices.filter((d) =>
        `${d.label} ${d.deviceKind} ${d.summaryLine}`.toLowerCase().includes(q),
      )
    : devices;
  const filteredMachines = q
    ? machines.filter((m) =>
        [m.node, m.ownerName ?? "", ...m.agents.map((a) => a.name)]
          .join(" ")
          .toLowerCase()
          .includes(q),
      )
    : machines;

  const gatewayRequired = !(input.gatewayAvailable ?? input.connected);
  const connectedDevicesCount = devices.filter((d) => d.online).length;
  const connectedMachinesCount = machines.filter((m) => m.connected).length;
  const connectedCount = connectedDevicesCount + connectedMachinesCount;
  const wayInStateWord = remoteOn ? "open" : "closed";
  const statusSummary = gatewayRequired
    ? "Only this computer · Paired devices and linked computers need the Nexus Gateway"
    : connectedMachinesCount > 0 && connectedDevicesCount > 0
      ? `${plural(connectedMachinesCount, "linked computer")}, ${plural(connectedDevicesCount, "device")} connected`
      : connectedMachinesCount > 0
        ? `${plural(connectedMachinesCount, "linked computer")} · Phones and browsers ${wayInStateWord}`
        : connectedDevicesCount > 0
          ? `${plural(connectedDevicesCount, "device")} connected`
          : machines.length > 0
            ? `No linked computers reachable · Phones and browsers ${wayInStateWord}`
            : `Only this computer · Phones and browsers ${wayInStateWord}`;

  const queuedOffline = machines.find((m) => !m.connected && m.queuedDmCount > 0);
  const hero: MachinesHeroModel = pendingRequests[0]
    ? { kind: "request", request: pendingRequests[0] }
    : queuedOffline
      ? { kind: "queued", machine: queuedOffline }
      : connectedCount > 0
        ? {
            kind: "connected",
            count: connectedCount,
            summary: remoteOn
              ? `Phones and browsers come in through ${wayIn.wayName}.`
              : "The way in is closed for phones and browsers.",
          }
        : { kind: "only_this" };

  const availableChannels = input.threads
    .map((t) => t.name)
    .filter((name) => Boolean(name && name.trim()));

  return {
    gatewayRequired,
    connectedCount,
    connectedDevicesCount,
    connectedMachinesCount,
    statusSummary,
    wayIn,
    thisComputer,
    pendingRequests,
    devices,
    filteredDevices,
    removedDevices,
    passkeys,
    ownerEnrolled,
    machines,
    filteredMachines,
    invites,
    availableChannels,
    hero,
  };
}
