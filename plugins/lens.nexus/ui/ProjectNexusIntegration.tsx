import { openButtonHandlers } from "@/ui/design/primitives/overlays";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { NewsRings } from "@/ui/design/motion/Rings";
import { createContext, memo, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type KeyboardEvent, type ReactElement, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { humanDisplayName } from "@/lib/humanLabels";
import { ProjectLandscape } from "@lens/plugin";
import { PeekFor } from "@/ui/features/references/chips/kindChips";
import type { ReferenceScope } from "@/ui/features/references/references";
import { Check, ChevronDown, Ellipsis, MessageSquare, Plus, Search, Users, UserRoundCheck } from "lucide-react";
import { Button, Input } from "@lens/plugin";
import { IconButton } from "@lens/plugin";
import { ConfirmDialog } from "@lens/plugin";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger, Popover, PopoverContent, PopoverTrigger } from "@lens/plugin";
import { useProjectWidgetSlots } from "@lens/plugin";
import {
  alsoInText,
  LINK_PICKER_FOOT,
  useProjectLinkPickerHost,
  type ProjectLinkPickerHost,
  type ProjectLinkPickerSession,
} from "@/ui/features/projects/rail/projectLinkPickerHost";
import { getOperatorProfileStore } from "./operatorProfileStore";
import type { NexusUi } from "./runtime";
import {
  agentLifecycleTargetKey,
  exactRuntimeForAgentLifecycle,
  formatAgentLifecycleStatus,
  resolveAgentLifecycleAvailability,
  type AgentLifecycleOperation,
  type AgentLifecycleSettledResult,
  type RuntimeLifecycleAction,
} from "./agentLifecycle";
import {
  AgentContextMenuContent,
  AgentJobRoleDropdownSubmenu,
  AgentLifecycleDialog,
  agentMenuAuthorityKey,
  canDispatchAgentMenuAction,
  isRenamingMember,
  resolveCurrentAgentOpenAuthority,
  useAgentMenuActions,
  type AgentRenameState,
} from "./components/AgentContextMenu";
import { useRestartConfirm } from "./components/RestartAgentSheet";
import {
  resolveJobRole,
  useJobRoles,
} from "@/stores/workbench/appChrome/jobRolesSettings";
import { AgentDetailsPeek, type AgentDetailsPeekProps } from "./components/AgentDetailsPeek";
import { SignInRequiredMark } from "./components/SignInRequiredMark";
import { ProjectAgentLauncher } from "./components/ProjectAgentLauncher";
import {
  TeamUsageCells,
  TeamUsageHead,
  useProjectTeamUsage,
  type TeamAgentUsage,
} from "@/ui/features/analytics/TeamUsage";
import { NewChannelModal } from "./components/NewChannelModal";
import type {
  ProjectAgentWorkdir,
  ProjectCommentDeliveryInput,
  ProjectCommentDeliveryResult,
  ProjectFileOwnerAgent,
  ProjectFileOwnerDeliveryInput,
  ProjectFleetCompaction,
  ProjectFleetLinkRow,
  ProjectIntegrationBinding,
  ProjectIntegrationOpenInput,
  ProjectIntegrationOpenTarget,
  ProjectIntegrationRenderProps,
  ProjectIntegrationRuntimeLink,
  ProjectOperatorIdentity,
  ProjectRuntimeLinkActions,
} from "./plugin-api";
import {
  countWaitingMessagesDuringCompaction,
  type NexusCompactionEpisode,
  type NexusSessionStreamStore,
} from "./sessionStreamStore";
import {
  compactingTooltip,
  findExactRuntimeForMember,
  isRuntimeCompactionLive,
  waitingMessagesTooltip,
} from "./components/CompactingStrip";
import { openMachineInSettingsCommand } from "./nexusSettingsCommands";
import {
  isOwnerPeerLink,
  peerLinksLookupScopeKey,
  usePeerLinkLookup,
} from "./linksApi";
import {
  harnessKind,
  isHumanMember,
  isLivePresence,
  isRemoteMember,
  isSignInRequiredPresence,
  isUnreachablePresence,
  memberIdentity,
  remoteMachineUnreachableLabel,
  remoteNodeOf,
  resolveAgentLiveSubagents,
  runtimeForMember,
  SIGN_IN_REQUIRED_LABEL,
  visibleMembers,
  type NexusMember,
  type NexusThread,
  type NexusRuntime,
} from "./model";
import {
  agentAttentionEndpoint,
  laneWaitingCount,
  subscribeLaneAttention,
  useLaneWaitingCount,
} from "./laneAttention";
import { AgentWaitingMark } from "./shared";
import { classifyRuntimeTransport } from "./sessionRuntimeMode";
import {
  avatarForMember,
  isRosterCurrentForAuthority,
  localAgentLink,
  isThreadsCurrentForAuthority,
  type DestructiveAgentConsent,
  membershipThread,
  type NexusSnapshot,
} from "./store";
import { memberPresenceMark, rosterFromCapturedSource } from "./conversationHeader";
import { exactAgentSideChatTarget, exactThreadSideChatTarget } from "./exactAgentSideChat";
import { loopTargetGateway } from "./loopsApi";
import { ProjectJobs } from "./JobsPageDeco";
import { jobTargetMember } from "./JobParts";
import { memberBinding } from "./components/AgentActionsMenu";
import { Identicon, identiconMark } from "./identicon";
import { NEXUS_AGENT_LINK_KIND, NEXUS_THREAD_LINK_KIND, gatewaySourceProblem, refusalNotice, type Notice } from "./projectNexusLinkWrite";
import { normalizeGatewayUrl } from "./runtimeSnapshotState";
import type { RailConversation, RailUnreadMark, RailUnreadTracker } from "./railUnread";

export { NEXUS_AGENT_LINK_KIND, NEXUS_THREAD_LINK_KIND, gatewaySourceProblem } from "./projectNexusLinkWrite";

// Project runtime links (contract C35, docs/contracts/project-runtime-link-port.md).
//
// A link is (project, kind, source, target). For Nexus, `source` is the
// connected `status.gatewayUrl` exactly as the store reports it, and:
// - `nexus-agent`: target = the agent's durable Gateway identity (`agentId`).
//   The saved link is agent-level. Open resolves that exact agentId in the
//   CURRENT roster of the SAME source and captures its then-current session.
//   Names are labels only and never used for matching.
// - `nexus-thread`: target = the thread's exact NAME, the only identifier the
//   Gateway exposes for a thread (its internal id is not on the wire). A link
//   resolves only on the SAME source, to the one thread of that exact name
//   in the current list; it is never matched by a near name. Open returns the
//   thread as its own right-panel tab bound to {Gateway, name}; the side
//   conversation reads, posts and subscribes through the backend's source-
//   fenced thread routes (expectedGatewayUrl). A renamed thread no longer
//   resolves (relink it); a thread deleted and re-created under the same name
//   on the same Gateway is not told apart.
// A null source (legacy row) is "unresolved": shown, never matched by name,
// never opened, never removed from here.

const NEXUS_PLUGIN_ID = "lens.nexus";
const NEXUS_INTEGRATION_ID = "nexus";
export type ProjectThreadMessage = {
  key: string;
  author: string;
  body: string;
  when: number;
};

export type ProjectNexusUi = {
  store: {
    getSnapshot(): NexusSnapshot;
    subscribe(listener: () => void): () => void;
    refresh(): Promise<void>;
    seedStartingMember?(input: {
      name: string;
      agentId: string;
      sessionId: string;
      agent: string;
      project?: string | null;
      role?: string | null;
      gatewayUrl?: string | null;
    }): void;
    readonly replacingPublishedAuthority?: boolean;
    readonly cacheAuthority?: string | null;
  };
  conversationRows(
    mode: "thread",
    target: string,
  ): Promise<readonly ProjectThreadMessage[]>;
  /** The plugin's backend door; working-directory reads use `agent_runtimes` (C35). */
  ctx?: {
    backend: { invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> };
    events?: import("./plugin-api").PluginContext["events"];
    /** Opens the plugin's own surfaces (the All jobs door, C-008). */
    nav?: Pick<import("./plugin-api").PluginContext["nav"], "openSurface">;
    fail?: (action: string, error: unknown) => void;
  };
  /**
   * The operator's DM to one agent by its stable id, with the Gateway's
   * receipt (`nexus.dm_agent`). Absent on a UI that cannot send comments.
   */
  sendAgentDm?(input: {
    voiceContext?: ProjectCommentDeliveryInput["voiceContext"];
    agentId: string;
    name: string;
    node?: string;
    message: string;
    idempotencyKey: string;
    gatewayUrl: string;
  }): Promise<unknown>;
  /** Unread marks for the linked rows; absent: the rows draw no mark. */
  unread?: Pick<RailUnreadTracker, "track" | "mark" | "subscribe" | "getVersion">;
  /** Live session stream for projecting exact-lane compaction state; optional in tests. */
  sessionStream?: Pick<NexusSessionStreamStore, "getSnapshot" | "subscribe" | "isQueueCommandDismissed"> &
    Partial<Pick<NexusSessionStreamStore, "subscribeCompactionState" | "getCompactionLiveRevision">>;
  sessionLaneKey?: (
    target: string,
    authority?: { agentId: string; sessionId: string; gatewayUrl?: string; node?: string },
  ) => string;
  archivedThreadNames?(): ReadonlySet<string>;
  addThreadMember?(name: string, member: string, source?: import("./store").ChannelMembershipSource): Promise<void>;
  /** Create a channel on the connected Gateway (used by the project Channels `+`). */
  createThread?(
    name: string,
    members?: string[],
    options?: { expectedGatewayUrl?: string | null; open?: boolean },
  ): Promise<void>;
  /** Delete a channel on the connected Gateway (project rail channel deletion). */
  deleteThread?(
    name: string,
    options?: {
      expectedGatewayUrl?: string | null;
      expectedThreadId?: string | null;
      navigate?: boolean;
    },
  ): Promise<void>;
  /** Agent context menu actions (shared with the Nexus rail). */
  launchAgent?(
    args: import("./model").NexusAgentLaunchArgs,
  ): Promise<import("./model").NexusAgentLaunchResult>;
  readAgentRuntimes?(input: {
    agentId?: string | null;
    name?: string | null;
    includeStopped?: boolean;
    expectedGatewayUrl?: string | null;
  }): Promise<{ runtimes: NexusRuntime[] }>;
  openAgentSession?(
    target: string | undefined,
    authority?: { agentId: string; sessionId: string; gatewayUrl?: string; node?: string },
    options?: { asTab?: boolean },
  ): void;
  openAgentSessionInRail?(
    target: string | undefined,
    authority?: { agentId: string; sessionId: string; gatewayUrl?: string; node?: string },
    placement?: "rail" | "float",
  ): void;
  isOwnerRemoteNode?(node: string | null | undefined): boolean;
  openSideChat?(
    mode: "session" | "thread" | "dm",
    target: string | undefined,
    me?: string,
    view?: "brief",
    options?: {
      placement?: "tab" | "split";
      authority?: { agentId: string; sessionId: string; gatewayUrl?: string; node?: string };
      moveToRegion?: boolean;
    },
  ): void;
  renameAgent?(
    source: string,
    currentName: string,
    nextName: string,
  ): Promise<string | null>;
  setAgentJobRole?(
    agentRef: string,
    jobRole: string | null,
    expectedGatewayUrl?: string,
  ): Promise<void>;
  killAgent?(source: string, authority?: { node?: string | null }): Promise<void>;
  deleteAgent?(
    source: string,
    currentName: string,
    consent?: DestructiveAgentConsent,
  ): Promise<void>;
  deleteAgentConfirmed?(
    source: string,
    currentName: string,
    consent: DestructiveAgentConsent,
  ): Promise<void>;
  runAgentLifecycleAction?(
    member: Pick<
      NexusMember,
      "agentId" | "sessionId" | "kind" | "agent" | "name" | "remote" | "node"
    >,
    action: RuntimeLifecycleAction,
  ): Promise<AgentLifecycleOperation | null>;
  switchSessionMode?(
    target: string,
    mode: "headed" | "headless",
    authority?: {
      agentId: string;
      sessionId: string;
      gatewayUrl?: string;
      node?: string;
    },
  ): Promise<unknown>;
  subscribeAgentLifecycle?(listener: () => void): () => void;
  getAgentLifecycleSnapshot?(): ReadonlyMap<string, AgentLifecycleOperation>;
  getAgentLifecycleSettledResult?(
    gatewayUrl: string,
    agentId: string,
    sessionId: string,
    node?: string | null,
  ): AgentLifecycleSettledResult | null;
  identityName?(): string;
  onIdentityChange?(listener: () => void): () => void;
};

export type NexusLinkResolution =
  | { state: "resolved"; cached?: true; kind: "nexus-agent"; member: NexusMember; gatewayUrl: string }
  | { state: "resolved"; cached?: true; kind: "nexus-thread"; thread: NexusThread; gatewayUrl: string }
  | { state: "unavailable"; reason: string }
  | { state: "unresolved" };

export type ProjectNexusLinkEntry = {
  link: ProjectIntegrationRuntimeLink;
  resolution: NexusLinkResolution;
};

const UNRESOLVED_COPY = "Unresolved source — relink required";

/** The connected Gateway, so a row's hover peek reads its agent or channel there (Operator: every chip peeks). */
const RowPeekScope = createContext<ReferenceScope | null>(null);

function isNexusLinkKind(kind: string): boolean {
  return kind === NEXUS_AGENT_LINK_KIND || kind === NEXUS_THREAD_LINK_KIND;
}

function storedLinkAgentName(link: ProjectIntegrationRuntimeLink): string | null {
  const raw = link.metadata?.label;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === link.target_id || trimmed === link.kind || trimmed.includes("@")) {
    return null;
  }
  return trimmed;
}

/**
 * Resolve a local `nexus-agent` link against the connected Gateway's live roster:
 * 1. Exact `agentId` match (strictly local, never remote peers).
 * 2. If that `agentId` is gone (e.g. agent relaunched under a new id), uniquely
 *    match by stored agent name among live local non-human members on the SAME
 *    Gateway. Ambiguous same-name local agents fail closed.
 */
function resolveLocalAgentMember(
  link: ProjectIntegrationRuntimeLink,
  members: readonly NexusMember[],
): { member: NexusMember } | { unavailable: string } {
  // Persisted project links cannot carry a peer node, so keep link binding
  // strictly local-only (never bind a local link to a remote agent).
  const localMembers = visibleMembers(members).filter((member) => !isRemoteMember(member));
  const byId = localMembers.filter((member) => member.agentId === link.target_id);
  if (byId.length === 1) return { member: byId[0]! };
  if (byId.length > 1) {
    return { unavailable: "More than one session; open it from Nexus" };
  }
  const name = storedLinkAgentName(link);
  if (!name) return { unavailable: "Not on this Gateway" };
  const candidates = localMembers.filter(
    (member) => !isHumanMember(member) && typeof member.agentId === "string" && member.agentId.trim().length > 0,
  );
  const exactName = candidates.filter((member) => member.name.trim() === name);
  if (exactName.length === 1) return { member: exactName[0]! };
  if (exactName.length > 1) {
    return { unavailable: `More than one agent named ${name} on this Gateway` };
  }
  const lower = name.toLowerCase();
  const foldedName = candidates.filter((member) => member.name.trim().toLowerCase() === lower);
  if (foldedName.length === 1) return { member: foldedName[0]! };
  if (foldedName.length > 1) {
    return { unavailable: `More than one agent named ${name} on this Gateway` };
  }
  return { unavailable: "Not on this Gateway" };
}

/** Resolves one link against the store's CURRENT connected Gateway. */
export function resolveNexusLink(
  link: ProjectIntegrationRuntimeLink,
  snapshot: NexusSnapshot,
  allowCachedDisplay = false,
): NexusLinkResolution {
  // `undefined` covers a host older than C35 that sends no source at all.
  if (link.source === null || link.source === undefined) return { state: "unresolved" };
  const status = snapshot.status;
  const cached = allowCachedDisplay && snapshot.gatewayOffline === true && !status?.connected;
  const gatewayUrl = status?.connected || cached ? status?.gatewayUrl : null;
  if (typeof gatewayUrl !== "string" || gatewayUrl.length === 0) {
    return { state: "unavailable", reason: "Nexus is not connected" };
  }
  if (link.source !== gatewayUrl && (link.kind !== NEXUS_AGENT_LINK_KIND ||
      !localAgentLink(snapshot, link.source, { agentId: link.target_id }))) {
    return { state: "unavailable", reason: "Linked on another Gateway" };
  }
  if (link.kind === NEXUS_AGENT_LINK_KIND) {
    const resolved = resolveLocalAgentMember(link, snapshot.members);
    if ("unavailable" in resolved) {
      return { state: "unavailable", reason: resolved.unavailable };
    }
    const member = resolved.member;
    if (!member.sessionId?.trim() || !member.name.trim()) {
      return { state: "unavailable", reason: "No current session" };
    }
    return { state: "resolved", ...(cached && { cached: true as const }), kind: NEXUS_AGENT_LINK_KIND, member, gatewayUrl };
  }
  if (link.kind === NEXUS_THREAD_LINK_KIND) {
    const matches = snapshot.threads.filter((thread) => thread.name === link.target_id);
    if (matches.length === 0) return { state: "unavailable", reason: "Not on this Gateway" };
    if (matches.length > 1) return { state: "unavailable", reason: "More than one channel of this name" };
    return { state: "resolved", ...(cached && { cached: true as const }), kind: NEXUS_THREAD_LINK_KIND, thread: matches[0]!, gatewayUrl };
  }
  return { state: "unavailable", reason: "Not a Nexus link" };
}

/** This project's Nexus links, resolved, in stored order. */
export function projectNexusLinks(
  runtimeLinks: readonly ProjectIntegrationRuntimeLink[],
  snapshot: NexusSnapshot,
  projectId: string,
): { agents: ProjectNexusLinkEntry[]; threads: ProjectNexusLinkEntry[] } {
  const entries = runtimeLinks
    .filter((link) => link.project_id === projectId && isNexusLinkKind(link.kind))
    .map((link) => ({ link, resolution: resolveNexusLink(link, snapshot, true) }));
  return {
    agents: entries.filter((entry) => entry.link.kind === NEXUS_AGENT_LINK_KIND),
    threads: entries.filter((entry) => entry.link.kind === NEXUS_THREAD_LINK_KIND),
  };
}

/** The conversation an exactly resolved link names, on its Gateway: a
 * channel by its exact name, an agent's chat by its exact agent and session. */
function railConversationOf(
  resolution: NexusLinkResolution,
): { gatewayUrl: string; conversation: RailConversation } | null {
  if (resolution.state !== "resolved" || resolution.cached) return null;
  if (resolution.kind === NEXUS_THREAD_LINK_KIND) {
    return { gatewayUrl: resolution.gatewayUrl, conversation: { kind: "thread", name: resolution.thread.name } };
  }
  const { agentId, sessionId } = resolution.member;
  return agentId ? { gatewayUrl: resolution.gatewayUrl, conversation: { kind: "agent", agentId, sessionId } } : null;
}

/** The conversations the rail's resolved links name, on their Gateway. */
export function projectNexusRailConversations(
  entries: readonly ProjectNexusLinkEntry[],
): { gatewayUrl: string; conversation: RailConversation }[] {
  return entries.flatMap(({ resolution }) => {
    const named = railConversationOf(resolution);
    return named ? [named] : [];
  });
}

const noSubscription = () => () => undefined;
const noVersion = () => 0;

export function dedupeProjectThreadMessages<T extends { key: string }>(
  rows: readonly T[],
): T[] {
  const seen = new Set<string>();
  return rows.filter((row) => {
    if (seen.has(row.key)) return false;
    seen.add(row.key);
    return true;
  });
}

/**
 * `selectedId` is a LINK id. The link is read from the host's current
 * `runtimeLinks` for this open, never from a render cache. Anything that
 * cannot be established exactly opens the provider's own home with no target:
 * never a substitute conversation, and never a launch, revive, terminal
 * attach or send.
 */
export function openProjectNexusLink(
  snapshot: NexusSnapshot,
  input: ProjectIntegrationOpenInput,
): ProjectIntegrationOpenTarget {
  const home: ProjectIntegrationOpenTarget = {
    extensionId: NEXUS_PLUGIN_ID,
    surfaceId: "nexus",
    params: { projectId: input.projectId },
  };
  if (!input.selectedId) return home;
  const link = (input.runtimeLinks ?? []).find((candidate) => candidate.id === input.selectedId);
  if (!link || link.project_id !== input.projectId || !isNexusLinkKind(link.kind)) return home;
  const resolution = resolveNexusLink(link, snapshot, true);
  // Only an exactly resolved link opens.
  if (resolution.state !== "resolved") return home;
  // A thread opens as its own RIGHT-panel tab, one per exact Gateway + name;
  // the dashboard stays in the centre.
  if (resolution.kind === NEXUS_THREAD_LINK_KIND) {
    const threadId = resolution.thread.threadId?.trim() || undefined;
    return exactThreadSideChatTarget(
      {
        gatewayUrl: resolution.gatewayUrl,
        thread: resolution.thread.name,
        ...(threadId ? { threadId } : {}),
      },
      input.projectId,
    );
  }
  // The agent's chat opens as its own RIGHT-panel tab, one per exact
  // Gateway + agent + session; the dashboard stays in the centre.
  const { member, gatewayUrl } = resolution;
  const memberNode = remoteNodeOf(member);
  return exactAgentSideChatTarget(
    {
      gatewayUrl,
      agentId: member.agentId!,
      sessionId: member.sessionId,
      ...(memberNode ? { node: memberNode } : {}),
    },
    member.name,
    input.projectId,
  );
}

export type ProjectNexusCompactionReader = Pick<
  ProjectNexusUi,
  "sessionStream" | "sessionLaneKey"
>;

function activeMemberCompaction(
  member: NexusMember,
  gatewayUrl: string,
  snapshot: NexusSnapshot,
  source?: ProjectNexusCompactionReader,
): { episode: NexusCompactionEpisode; waitingCount: number } | undefined {
  const exactRuntime = findExactRuntimeForMember(snapshot.runtimes, member);
  if (
    !isRuntimeCompactionLive({
      gatewayOffline: snapshot.gatewayOffline,
      connected: snapshot.status?.connected === true,
      memberPresence: member.presence,
      runtime: exactRuntime,
    }) ||
    !member.agentId?.trim() ||
    !member.sessionId?.trim() ||
    !source?.sessionStream ||
    !source?.sessionLaneKey ||
    !rosterFromCapturedSource(snapshot, gatewayUrl)
  ) {
    return undefined;
  }
  const memberNode = remoteNodeOf(member);
  const laneKey = source.sessionLaneKey(member.name, {
    gatewayUrl,
    agentId: member.agentId,
    sessionId: member.sessionId,
    ...(memberNode ? { node: memberNode } : {}),
  });
  const laneStream = source.sessionStream.getSnapshot(laneKey);
  const active = laneStream.compaction.active;
  if (!active) return undefined;
  const waitingCount = countWaitingMessagesDuringCompaction(laneStream, (id) =>
    source.sessionStream!.isQueueCommandDismissed(laneKey, id),
  );
  return { episode: active, waitingCount };
}

function toFleetCompaction(
  active: { episode: NexusCompactionEpisode; waitingCount: number } | undefined,
): ProjectFleetCompaction | undefined {
  if (!active) return undefined;
  return {
    ...(active.episode.trigger ? { trigger: active.episode.trigger } : {}),
    ...(active.waitingCount > 0 ? { waitingCount: active.waitingCount } : {}),
  };
}

function activeFleetCompaction(
  member: NexusMember,
  gatewayUrl: string,
  snapshot: NexusSnapshot,
  source?: ProjectNexusCompactionReader,
): ProjectFleetCompaction | undefined {
  return toFleetCompaction(
    activeMemberCompaction(member, gatewayUrl, snapshot, source),
  );
}

/** The member's avatar for the Fleet row, when the roster has one. */
function fleetAvatar(member: NexusMember, snapshot: NexusSnapshot): Pick<ProjectFleetLinkRow, "avatar"> {
  if (!snapshot.avatars.has(memberIdentity(member))) return {};
  const avatar = avatarForMember(member, snapshot.avatars);
  return {
    avatar: avatar.kind === "image"
      ? { kind: "image", seed: avatar.seed, dataUrl: avatar.dataUrl }
      : { kind: "identicon", seed: avatar.seed },
  };
}

/**
 * Fleet rows for the `nexus-agent` links the host passes in, resolved by the
 * same rules as the panel. `online` = live presence (online or busy), never
 * "working"; `offline` only when the roster positively reports it; anything
 * that cannot be established is `unavailable`. Thread links are ignored.
 */
export function projectNexusFleetRows(
  links: readonly ProjectIntegrationRuntimeLink[],
  snapshot: NexusSnapshot,
  compactionSource?: ProjectNexusCompactionReader,
): ProjectFleetLinkRow[] {
  return links
    .filter((link) => link.kind === NEXUS_AGENT_LINK_KIND)
    .map((link): ProjectFleetLinkRow => {
      const resolution = resolveNexusLink(link, snapshot);
      if (resolution.state === "unresolved") {
        return { linkId: link.id, label: storedLabel(link), state: "unresolved" };
      }
      if (resolution.state === "unavailable") {
        return { linkId: link.id, label: storedLabel(link), state: "unavailable" };
      }
      if (resolution.kind !== NEXUS_AGENT_LINK_KIND) {
        return { linkId: link.id, label: storedLabel(link), state: "unavailable" };
      }
      const { member } = resolution;
      // Detail = the harness of the EXACT resolved member, worded like the
      // members list chip; none when the member reports no harness.
      const harness = member.agent?.trim() ? harnessKind(member.agent) : null;
      // Amendment 1: the provider mark replaces that text, only for a mapped
      // harness and only from a roster read from the link's own source (the
      // header's provenance rule); the detail stays its fallback text.
      const currentRoster = rosterFromCapturedSource(snapshot, resolution.gatewayUrl);
      const mark = harness && currentRoster
        ? memberPresenceMark(member)
        : null;
      const detail = {
        ...(harness ? { detail: harness, ...(mark ? { detailMark: mark } : {}) } : {}),
        ...fleetAvatar(member, snapshot),
      };
      if (isLivePresence(member.presence)) {
        const runtime = currentRoster ? runtimeForMember(member, snapshot.runtimes) : null;
        const subagents = currentRoster ? resolveAgentLiveSubagents({ runtime, member }) : [];
        const compacting = activeFleetCompaction(
          member,
          resolution.gatewayUrl,
          snapshot,
          compactionSource,
        );
        const waiting =
          currentRoster &&
          laneWaitingCount(agentAttentionEndpoint(resolution.gatewayUrl, member)) > 0;
        const activity = waiting
          ? ("waiting" as const)
          : currentRoster && member.presence === "busy"
            ? ("working" as const)
            : undefined;
        return {
          linkId: link.id,
          label: member.name,
          state: "online",
          ...(member.agentId ? { agentId: member.agentId } : {}),
          ...(member.sessionId ? { sessionId: member.sessionId } : {}),
          ...(subagents.length > 0 ? { subagents } : {}),
          ...(activity ? { activity } : {}),
          ...(currentRoster && member.currentWork?.trim() ? { currentWork: member.currentWork.trim() } : {}),
          ...(compacting ? { compacting } : {}),
          ...(member.jobRole?.trim() ? { jobRole: member.jobRole.trim() } : {}),
          ...detail,
        };
      }
      if (member.presence === "offline") {
        return {
          linkId: link.id,
          label: member.name,
          state: "offline",
          ...(member.jobRole?.trim() ? { jobRole: member.jobRole.trim() } : {}),
          ...detail,
        };
      }
      if (isSignInRequiredPresence(member.presence)) {
        // the host's ProjectFleetLinkState is a closed enum it validates
        // (online | offline | unavailable | unresolved). Sign-in required has no
        // value of its own, so the row takes the closest one, "unavailable"
        // (never "offline"), and carries the shared label as its detail (no
        // provider mark, which would replace it) so Projects reads "Sign-in required".
        return {
          linkId: link.id,
          label: member.name,
          state: "unavailable",
          ...(member.agentId ? { agentId: member.agentId } : {}),
          ...(member.sessionId ? { sessionId: member.sessionId } : {}),
          ...(member.jobRole?.trim() ? { jobRole: member.jobRole.trim() } : {}),
          detail: SIGN_IN_REQUIRED_LABEL,
          ...fleetAvatar(member, snapshot),
        };
      }
      return {
        linkId: link.id,
        label: member.name,
        state: "unavailable",
        ...(member.jobRole?.trim() ? { jobRole: member.jobRole.trim() } : {}),
        ...detail,
      };
    });
}

/** At most this many linked agents are read per working-directory request. */
export const WORKDIR_LINK_LIMIT = 32;

/**
 * Working directories of the `nexus-agent` links the host passes (C35
 * "Agent working directories"). Each link must resolve EXACTLY (same
 * Gateway, one member with that agentId and a session); its runtime rows are
 * read through the existing `agent_runtimes` command (Gateway runtime rows,
 * `cwd`) and the member's current session row is used, else the Gateway's
 * active row. Only an absolute `cwd` is reported. Rows read after the store
 * moved to another Gateway are dropped. Nothing is cached or polled.
 */
export async function projectNexusAgentWorkdirs(
  links: readonly ProjectIntegrationRuntimeLink[],
  snapshot: () => NexusSnapshot,
  readRuntimes: (agentId: string) => Promise<readonly NexusRuntime[]>,
): Promise<ProjectAgentWorkdir[]> {
  const start = snapshot();
  const wanted = links
    .filter((link) => link.kind === NEXUS_AGENT_LINK_KIND)
    .slice(0, WORKDIR_LINK_LIMIT)
    .flatMap((link) => {
      const resolution = resolveNexusLink(link, start);
      return resolution.state === "resolved" && resolution.kind === NEXUS_AGENT_LINK_KIND
        ? [{ link, resolution }]
        : [];
    });
  const read = await Promise.all(
    wanted.map(async ({ link, resolution }) => {
      const { member, gatewayUrl } = resolution;
      if (isRemoteMember(member)) return null;
      let rows: readonly NexusRuntime[];
      try {
        rows = await readRuntimes(member.agentId!);
      } catch {
        return null;
      }
      const own = Array.isArray(rows) ? rows.filter((row) => row?.agentId === member.agentId) : [];
      const runtime =
        own.find((row) => row.runtimeId === member.sessionId) ??
        own.find((row) => row.active === true) ??
        null;
      const path = runtime?.cwd;
      if (typeof path !== "string" || !path.startsWith("/")) return null;
      return { linkId: link.id, path, gatewayUrl };
    }),
  );
  const current = snapshot().status;
  const gateway = current?.connected ? current.gatewayUrl : null;
  return read.flatMap((row) =>
    row && row.gatewayUrl === gateway ? [{ linkId: row.linkId, path: row.path }] : [],
  );
}

const DM_LOST = "Couldn't confirm delivery: Nexus did not confirm the message; it may have been sent. Check before resending.";

function deliveryRefused(reason: string): ProjectCommentDeliveryResult {
  return { status: "refused", reason };
}

/**
 * Resolve an admitted link to its exact agent on the connected Gateway
 * (any presence: the bus holds a DM for an offline agent).
 * L1: NEVER substitutes a different same-name agentId after admission;
 * relaunch healing happens before admission or through an explicit retarget.
 */
function commentRecipient(
  link: ProjectIntegrationRuntimeLink,
  snapshot: NexusSnapshot,
): { member: NexusMember; gatewayUrl: string } | { refused: string } {
  if (link.kind !== NEXUS_AGENT_LINK_KIND) return { refused: "Only linked agents receive comments" };
  if (link.source === null || link.source === undefined) return { refused: UNRESOLVED_COPY };
  const status = snapshot.status;
  const gatewayUrl = status?.connected ? status.gatewayUrl : null;
  if (typeof gatewayUrl !== "string" || gatewayUrl.length === 0) return { refused: "Nexus is not connected" };
  if (link.source !== gatewayUrl && !localAgentLink(snapshot, link.source, { agentId: link.target_id })) return { refused: "Linked on another Gateway" };
  const targetId = link.target_id.trim();
  if (!targetId) return { refused: "Not on this Gateway" };
  const exact = snapshot.members.find(
    (member) => !isHumanMember(member) && !isRemoteMember(member) && member.agentId === targetId,
  );
  if (!exact || !exact.agentId?.trim()) return { refused: "Not on this Gateway" };
  return { member: exact, gatewayUrl };
}

/**
 * One comment delivery (C35/C40/L1): verify the admitted exact `agentId`
 * on the connected Gateway (one refresh when absent from the local snapshot),
 * then send strictly to that exact `agentId`. Never redirects a refused or
 * missing admitted ID to a different same-name agent under the old key.
 */
export async function sendProjectNexusComment(
  ui: ProjectNexusUi,
  input: ProjectCommentDeliveryInput,
): Promise<ProjectCommentDeliveryResult> {
  if (!ui.sendAgentDm) return deliveryRefused("This Nexus build cannot send comments");
  let resolved = commentRecipient(input.link, ui.store.getSnapshot());
  if ("refused" in resolved && input.link.kind === NEXUS_AGENT_LINK_KIND && input.link.source) {
    try {
      await ui.store.refresh();
    } catch {
      // The re-read below decides with whatever the store now holds.
    }
    resolved = commentRecipient(input.link, ui.store.getSnapshot());
  }
  if ("refused" in resolved) return deliveryRefused(resolved.refused);
  let raw: unknown;
  try {
    raw = await ui.sendAgentDm({
      agentId: resolved.member.agentId!,
      name: resolved.member.name,
      message: input.message,
      ...(input.voiceContext && { voiceContext: input.voiceContext }),
      idempotencyKey: input.idempotencyKey,
      gatewayUrl: resolved.gatewayUrl,
    });
  } catch {
    return { status: "unknown", reason: DM_LOST };
  }
  return readNexusCommentReceipt(raw);
}

function readNexusCommentReceipt(raw: unknown): ProjectCommentDeliveryResult {
  const answer = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  if (answer.status === "accepted") {
    return typeof answer.messageId === "string" && answer.messageId.trim()
      ? { status: "accepted", messageId: answer.messageId }
      : { status: "unknown", reason: DM_LOST };
  }
  if (answer.status === "refused" || answer.status === "unknown") {
    const reason = typeof answer.reason === "string" && answer.reason.trim() ? answer.reason : null;
    if (answer.status === "refused") return deliveryRefused(reason ?? "Nexus did not send the message");
    return { status: "unknown", reason: reason ?? DM_LOST };
  }
  return { status: "unknown", reason: DM_LOST };
}

/** Only the connected Gateway's current roster can name standalone owners or mention targets. */
function nexusRosterMembers(
  snapshot: NexusSnapshot,
  options: { includeHumans: boolean },
): readonly ProjectFileOwnerAgent[] {
  if (!isRosterCurrentForAuthority(snapshot)) return [];
  const gatewayUrl = snapshot.status?.gatewayUrl;
  if (!gatewayUrl) return [];
  const unique = new Map<string, ProjectFileOwnerAgent | null>();
  for (const member of visibleMembers(snapshot.members)) {
    const agentId = member.agentId;
    const human = isHumanMember(member);
    if ((!options.includeHumans && human) || !agentId?.trim() || agentId !== agentId.trim()) continue;
    const node = remoteNodeOf(member);
    if (isRemoteMember(member) && (!node || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(node))) continue;
    const key = JSON.stringify([agentId, node]);
    if (unique.has(key)) {
      unique.set(key, null);
      continue;
    }
    const name = member.name.trim();
    const pieces = name.split("@");
    // A projected name normally has its node suffix. If the projection
    // carries the node separately, use it explicitly. Never reinterpret a
    // local name as a peer or choose a suffix other than the proven node.
    const label = node
      ? pieces.length === 1 && name ? `${name}@${node}`
        : pieces.length === 2 && pieces[0] && pieces[1].toLowerCase() === node ? `${pieces[0]}@${node}`
          : null
      : pieces.length === 1 && name ? name : null;
    unique.set(key, label ? {
      gatewayUrl, agentId, node, label,
      state: isLivePresence(member.presence) ? "online"
        : isUnreachablePresence(member.presence) ? "unavailable" : "offline",
      ...(options.includeHumans ? { memberKind: human ? "human" : "agent" } : {}),
    } : null);
  }
  return Array.from(unique.values()).filter((row): row is ProjectFileOwnerAgent => row !== null);
}

function nexusFileOwnerAgents(snapshot: NexusSnapshot): readonly ProjectFileOwnerAgent[] {
  return nexusRosterMembers(snapshot, { includeHumans: false });
}

function nexusCommentRosterMembers(snapshot: NexusSnapshot): readonly ProjectFileOwnerAgent[] {
  return nexusRosterMembers(snapshot, { includeHumans: true });
}

/** L1: exact admitted endpoint match ONLY — never substitutes a different same-name agentId. */
function resolveFileOwnerRosterRow(
  snapshot: NexusSnapshot,
  input: ProjectFileOwnerDeliveryInput,
  includeHumans = false,
): ProjectFileOwnerAgent | null {
  const rows = nexusRosterMembers(snapshot, { includeHumans });
  return (
    rows.find(
      (agent) =>
        (agent.gatewayUrl === input.gatewayUrl || localAgentLink(snapshot, input.gatewayUrl, input)) &&
        agent.agentId === input.agentId &&
        agent.node === input.node,
    ) ?? null
  );
}

async function sendNexusFileOwnerComment(
  ui: ProjectNexusUi,
  input: ProjectFileOwnerDeliveryInput,
  includeHumans = false,
): Promise<ProjectCommentDeliveryResult> {
  if (!ui.sendAgentDm) return deliveryRefused("This Nexus build cannot send comments");
  let snapshot = ui.store.getSnapshot();
  if (snapshot.status?.writeAuthenticated !== true) {
    return deliveryRefused("Nexus is not connected for sending.");
  }
  let row = resolveFileOwnerRosterRow(snapshot, input, includeHumans);
  if (!row) {
    try {
      await ui.store.refresh();
    } catch {
      // Re-read below decides with whatever snapshot is available.
    }
    snapshot = ui.store.getSnapshot();
    if (snapshot.status?.writeAuthenticated !== true) {
      return deliveryRefused("Nexus is not connected for sending.");
    }
    row = resolveFileOwnerRosterRow(snapshot, input, includeHumans);
  }
  if (!row) return deliveryRefused("The file owner is no longer available on this Gateway.");
  try {
    return readNexusCommentReceipt(await ui.sendAgentDm({
      agentId: row.agentId,
      name: row.label,
      ...(row.node ? { node: row.node } : {}),
      message: input.message,
      ...(input.voiceContext && { voiceContext: input.voiceContext }),
      idempotencyKey: input.idempotencyKey,
      gatewayUrl: row.gatewayUrl,
    }));
  } catch {
    return { status: "unknown", reason: DM_LOST };
  }
}

function normalizeOperatorName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (lower === "operator" || lower === "user") return null;
  return trimmed;
}

function readProjectNexusOperator(ui: ProjectNexusUi): ProjectOperatorIdentity | null {
  if (ui.store.replacingPublishedAuthority) return null;
  const snapshot = ui.store.getSnapshot();
  if (!isRosterCurrentForAuthority(snapshot)) return null;
  const status = snapshot.status;
  if (status?.connected !== true || status.writeAuthenticated !== true) return null;
  const name = normalizeOperatorName(status.localOperatorName);
  const project = normalizeOperatorName(status.localOperatorProject);
  const source =
    typeof status.gatewayUrl === "string" ? normalizeGatewayUrl(status.gatewayUrl) : "";
  if (!name || !project || !source) return null;
  const profileSnap = ui.ctx?.backend ? getOperatorProfileStore(ui as NexusUi).getSnapshot() : null;
  const effectiveName =
    profileSnap?.connected &&
    profileSnap.profile?.name &&
    (!profileSnap.profile.source || profileSnap.profile.source === source)
      ? profileSnap.profile.name
      : name;
  return Object.freeze({ name: effectiveName, source });
}

export function createProjectNexusIntegrationBinding(
  ui: ProjectNexusUi,
): ProjectIntegrationBinding {
  let cachedOperator: ProjectOperatorIdentity | null = null;
  const profileStore = ui.ctx?.backend ? getOperatorProfileStore(ui as NexusUi) : null;
  return {
    Render: (props) => <ProjectNexusIntegrationView {...props} ui={ui} />,
    open: (input) => openProjectNexusLink(ui.store.getSnapshot(), input),
    operator: {
      getSnapshot: () => {
        const next = readProjectNexusOperator(ui);
        if (!next) {
          cachedOperator = null;
          return null;
        }
        if (
          cachedOperator &&
          cachedOperator.name === next.name &&
          (cachedOperator.source ?? null) === (next.source ?? null)
        ) {
          return cachedOperator;
        }
        cachedOperator = next;
        return cachedOperator;
      },
      subscribe: (listener) => {
        const offStore = ui.store.subscribe(listener);
        const offProfile = profileStore ? profileStore.subscribe(listener) : null;
        return () => {
          offStore();
          offProfile?.();
        };
      },
    },
    // The plugin's existing roster store is the only source: no second
    // poller and no persisted live state. Refresh is the store's own
    // (deduplicated) refresh, on demand.
    fleet: {
      getSnapshot: (links) => projectNexusFleetRows(links, ui.store.getSnapshot(), ui),
      subscribe: (listener) => {
        const unsubStore = ui.store.subscribe(listener);
        const unsubAttention = subscribeLaneAttention(listener);
        const unsubStream =
          ui.sessionStream?.subscribeCompactionState?.(listener) ??
          ui.sessionStream?.subscribe(listener);
        return () => {
          unsubStore();
          unsubAttention();
          unsubStream?.();
        };
      },
      refresh: async (links) => {
        await ui.store.refresh();
        return projectNexusFleetRows(links, ui.store.getSnapshot(), ui);
      },
      // On demand only (the project page's branch list): the existing
      // per-agent runtime read, never a poller or a cache.
      workdirs: async (links) => {
        const backend = ui.ctx?.backend;
        if (!backend && typeof ui.readAgentRuntimes !== "function") return null;
        if (!ui.store.getSnapshot().status) await ui.store.refresh();
        return projectNexusAgentWorkdirs(links, ui.store.getSnapshot, async (agentId) => {
          const result =
            typeof ui.readAgentRuntimes === "function"
              ? await ui.readAgentRuntimes({ agentId })
              : await backend!.invoke<{ runtimes?: NexusRuntime[] }>("agent_runtimes", { agentId });
          return result?.runtimes ?? [];
        });
      },
    },
    sessionProvenance: (sessionIds) =>
      nexusSessionProvenance(ui.store.getSnapshot().members, sessionIds),
    // Lens comments as the operator (C35/C40). Standalone file owners read
    // the same authoritative roster without requiring a project link.
    commentDelivery: {
      send: (input) => sendProjectNexusComment(ui, input),
      fileOwners: {
        getSnapshot: () => nexusFileOwnerAgents(ui.store.getSnapshot()),
        subscribe: (listener) => ui.store.subscribe(listener),
        refresh: () => ui.store.refresh(),
        send: (input) => sendNexusFileOwnerComment(ui, input, false),
      },
      roster: {
        getSnapshot: () => nexusCommentRosterMembers(ui.store.getSnapshot()),
        subscribe: (listener) => ui.store.subscribe(listener),
        refresh: () => ui.store.refresh(),
        send: (input) => sendNexusFileOwnerComment(ui, input, true),
      },
    },
  };
}

type ProjectNexusProps = ProjectIntegrationRenderProps & { ui: ProjectNexusUi };

export function ProjectNexusIntegrationView(props: ProjectNexusProps) {
  const { ui, projectId, runtimeLinks } = props;
  const snapshot = useSyncExternalStore(ui.store.subscribe, ui.store.getSnapshot, ui.store.getSnapshot);
  useEffect(() => {
    if (!snapshot.status && !snapshot.loading) void ui.store.refresh();
  }, [snapshot.loading, snapshot.status, ui]);
  const { agents, threads } = projectNexusLinks(runtimeLinks, snapshot, projectId);

  if (props.mode === "expanded") {
    if (!ui.ctx) return <p role="alert">The Nexus backend is unavailable.</p>;
    if (props.agentLaunch?.dialogOnly) return <ProjectAgentLauncher
      project={props.agentLaunch} projectId={projectId} ui={ui} snapshot={snapshot} pending={false}
      {...(props.runtimeLinkActions && { actions: props.runtimeLinkActions })} />;
    if (props.agentLaunch) return <div className="nx-project-team" key={projectId}>
      <ProjectNexusLinksView {...props} snapshot={snapshot} agents={agents} threads={threads} />
    </div>;
    const gateway = loopTargetGateway(snapshot);
    const targetLabels = new Map<string, string>();
    const targets = [...agents, ...threads].flatMap(({ resolution }) => {
      if (resolution.state !== "resolved") return [];
      if (resolution.kind === NEXUS_AGENT_LINK_KIND) {
        targetLabels.set(`agent:${resolution.member.name}`, resolution.member.name);
        if (resolution.member.agentId) {
          targetLabels.set(`agent:${resolution.member.agentId}`, resolution.member.name);
          targetLabels.set(resolution.member.agentId, resolution.member.name);
        }
        return [`agent:${resolution.member.name}`, ...(resolution.member.agentId ? [`agent:${resolution.member.agentId}`] : [])];
      }
      targetLabels.set(`thread:${resolution.thread.name}`, `#${resolution.thread.name}`);
      return [`thread:${resolution.thread.name}`];
    });
    const wakeTargets = [...agents, ...threads].flatMap(({ resolution }) => {
      if (resolution.state !== "resolved") return [];
      return resolution.kind === NEXUS_AGENT_LINK_KIND
        ? [`agent:${resolution.member.name}`]
        : [`thread:${resolution.thread.name}`];
    });
    return <ProjectJobs key={projectId} backend={ui.ctx.backend} projectId={projectId} projectName={props.projectName} targets={targets} targetLabels={targetLabels} wakeTargets={gateway ? wakeTargets : []}
      gatewayUrl={snapshot.status?.gatewayUrl ?? undefined}
      onOpenAllJobs={ui.ctx.nav ? () => ui.ctx?.nav?.openSurface("nexus", { view: "loops" }, { title: "Nexus" }) : undefined}
      onOpenAgent={ui.ctx.nav ? target => {
        const member = jobTargetMember(snapshot.members, target);
        const gatewayUrl = snapshot.status?.gatewayUrl;
        if (member?.agentId && gatewayUrl) ui.ctx?.nav?.openSurface("nexus", { view: "profile", gatewayUrl, ...memberBinding(member) }, { title: "Nexus" });
      } : undefined} />;
  }
  return <ProjectNexusLinksView {...props} snapshot={snapshot} agents={agents} threads={threads} />;
}

type OpenedChannelCreate = Readonly<{
  projectId: string;
  source: string;
  sourceEpoch: number;
  rosterEpoch: number | null;
  /** Linked agent name -> durable agentId captured when the modal opened. */
  agentIdsByName: ReadonlyMap<string, string>;
}>;

type PendingChannelLink = Readonly<{
  projectId: string;
  name: string;
  source: string;
  sourceEpoch: number;
  reason: string;
}>;

type DeletingChannelState = Readonly<{
  projectId: string;
  link: ProjectIntegrationRuntimeLink;
  name: string;
  threadId: string;
  source: string;
  sourceEpoch: number;
  rosterEpoch: number | null;
  busy: boolean;
  error: string | null;
}>;

type PendingChannelUnlink = Readonly<{
  projectId: string;
  linkId: string;
  linkCreatedAt: number;
  linkUpdatedAt: number;
  source: string;
  threadId: string;
  name: string;
}>;

function ProjectNexusLinksView({
  ui, projectId, runtimeLinks, mode, selectedId, onSelect, runtimeLinkActions, snapshot, agents, threads, agentLaunch,
}: ProjectNexusProps & { snapshot: NexusSnapshot } & ReturnType<typeof projectNexusLinks>) {
  const [notice, setNotice] = useState<Notice | null>(null);
  const [pending, setPending] = useState(false);
  const [openedCreate, setOpenedCreate] = useState<OpenedChannelCreate | null>(null);
  const [pendingChannelLink, setPendingChannelLink] = useState<PendingChannelLink | null>(null);
  const [pendingChannelUnlink, setPendingChannelUnlink] = useState<PendingChannelUnlink | null>(null);
  const [deletingChannel, setDeletingChannel] = useState<DeletingChannelState | null>(null);
  const deletingChannelBusyRef = useRef(false);
  const createChannelTriggerRef = useRef<HTMLButtonElement>(null);
  const latestVisitRef = useRef({ projectId, runtimeLinks });
  latestVisitRef.current = { projectId, runtimeLinks };
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const { HeaderAction, projectManager } = useProjectWidgetSlots();
  const source = snapshot.status?.gatewayUrl;
  const sourceEpoch = snapshot.sourceEpoch ?? 0;
  const rosterEpoch = snapshot.rosterEpoch ?? null;
  const sourceGeneration = snapshot.status?.sourceGeneration?.trim() || null;
  const offline = Boolean(snapshot.gatewayOffline) || snapshot.status?.connected !== true;
  const rosterCurrent = isRosterCurrentForAuthority(snapshot);
  const peekGateway = snapshot.status?.connected === true ? source ?? null : null;
  const agentActionsDisabled = offline || !rosterCurrent || !peekGateway;
  const sourceKey = agentActionsDisabled
    ? null
    : agentMenuAuthorityKey(snapshot, { requireGateway: true });
  const peekScope = useMemo<ReferenceScope | null>(() => (peekGateway ? { gateway: peekGateway } : null), [peekGateway]);
  const agentMenu = useAgentMenuActions(ui, agentActionsDisabled, sourceKey, () =>
    canDispatchAgentMenuAction(ui.store.getSnapshot(), {
      gatewayUrl: peekGateway,
      sourceEpoch,
      sourceGeneration,
    }),
  );
  const hasAgentActions = Boolean(ui.renameAgent && ui.killAgent && ui.deleteAgent);
  const hasChannelDeleteAction = Boolean(ui.deleteThread);
  const threadsCurrent = isThreadsCurrentForAuthority(snapshot);
  const channelActionsDisabled = offline || !threadsCurrent || !peekGateway;
  const createSourceProblem = gatewaySourceProblem(peekGateway);
  const createChannelDisabled =
    pending || offline || !rosterCurrent || !peekGateway || Boolean(createSourceProblem);
  const createModalOpen =
    openedCreate !== null &&
    !createChannelDisabled &&
    openedCreate.projectId === projectId &&
    openedCreate.source === peekGateway &&
    openedCreate.sourceEpoch === sourceEpoch &&
    openedCreate.rosterEpoch === rosterEpoch;
  useEffect(() => {
    if (!createModalOpen && openedCreate !== null) {
      setOpenedCreate(null);
    }
  }, [createModalOpen, openedCreate]);
  useEffect(() => {
    if (!deletingChannel || deletingChannel.busy) return;
    const liveThread =
      !channelActionsDisabled && peekGateway
        ? membershipThread(snapshot, deletingChannel.name, {
            gatewayUrl: peekGateway,
            sourceEpoch,
          })
        : undefined;
    if (
      channelActionsDisabled ||
      deletingChannel.projectId !== projectId ||
      deletingChannel.source !== peekGateway ||
      deletingChannel.sourceEpoch !== sourceEpoch ||
      deletingChannel.rosterEpoch !== rosterEpoch ||
      !runtimeLinks.some((row) => row.id === deletingChannel.link.id) ||
      !liveThread?.threadId ||
      liveThread.threadId !== deletingChannel.threadId
    ) {
      setDeletingChannel(null);
    }
  }, [channelActionsDisabled, deletingChannel, peekGateway, projectId, rosterEpoch, runtimeLinks, snapshot, sourceEpoch]);
  useEffect(() => {
    if (!pendingChannelUnlink) return;
    const currentRow = runtimeLinks.find((row) => row.id === pendingChannelUnlink.linkId);
    if (
      pendingChannelUnlink.projectId !== projectId ||
      !currentRow ||
      currentRow.created_at !== pendingChannelUnlink.linkCreatedAt ||
      currentRow.updated_at !== pendingChannelUnlink.linkUpdatedAt ||
      currentRow.source !== pendingChannelUnlink.source
    ) {
      setPendingChannelUnlink(null);
    }
  }, [pendingChannelUnlink, projectId, runtimeLinks]);
  useEffect(() => {
    if (
      pendingChannelLink &&
      (offline ||
        !rosterCurrent ||
        pendingChannelLink.projectId !== projectId ||
        pendingChannelLink.source !== peekGateway ||
        pendingChannelLink.sourceEpoch !== sourceEpoch)
    ) {
      setPendingChannelLink(null);
    }
  }, [offline, peekGateway, pendingChannelLink, projectId, rosterCurrent, sourceEpoch]);
  const unread = ui.unread;
  // Re-render on mark changes; the marks themselves are read per row below.
  useSyncExternalStore(unread?.subscribe ?? noSubscription, unread?.getVersion ?? noVersion, unread?.getVersion ?? noVersion);
  const streamVersionRef = useRef(0);
  const compactionSubscribe = ui.sessionStream?.subscribeCompactionState;
  const getCompactionRevision = ui.sessionStream?.getCompactionLiveRevision;
  const streamSubscribe = ui.sessionStream?.subscribe;
  useSyncExternalStore(
    useMemo(
      () =>
        compactionSubscribe
          ? compactionSubscribe
          : streamSubscribe
            ? (listener: () => void) =>
                streamSubscribe(() => {
                  streamVersionRef.current += 1;
                  listener();
                })
            : noSubscription,
      [compactionSubscribe, streamSubscribe],
    ),
    () => (getCompactionRevision ? getCompactionRevision() : streamVersionRef.current),
    () => 0,
  );
  const railConversations = projectNexusRailConversations([...threads, ...agents]);
  const railGateway = railConversations[0]?.gatewayUrl ?? null;
  const railKey = JSON.stringify(railConversations);
  useEffect(() => {
    if (!unread || railGateway === null) return;
    return unread.track(railGateway, railConversations.map(({ conversation }) => conversation));
    // railKey carries the conversations' identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [unread, railGateway, railKey]);
  const unreadFor = (resolution: NexusLinkResolution): RailUnreadMark | null => {
    const named = unread ? railConversationOf(resolution) : null;
    return named && unread ? unread.mark(named.gatewayUrl, named.conversation) : null;
  };
  const agentCompactionFor = (
    resolution: NexusLinkResolution,
  ): { compacting?: ProjectFleetCompaction; compaction: NexusCompactionEpisode | null } => {
    if (resolution.state !== "resolved" || resolution.cached || resolution.kind !== NEXUS_AGENT_LINK_KIND) {
      return { compaction: null };
    }
    const active = activeMemberCompaction(resolution.member, resolution.gatewayUrl, snapshot, ui);
    if (!active) return { compaction: null };
    return {
      compacting: toFleetCompaction(active),
      compaction: active.episode,
    };
  };

  // C-025: Unlink removes only the association; its notice offers Undo,
  // which links the same agent or channel (same source and target) again.
  const [undoUnlink, setUndoUnlink] = useState<{ projectId: string; link: ProjectIntegrationRuntimeLink; label: string; text: string } | null>(null);
  const remove = async (link: ProjectIntegrationRuntimeLink, label: string) => {
    if (!runtimeLinkActions || pending) return;
    setPending(true);
    setNotice(null);
    setUndoUnlink(null);
    const noun = link.kind === NEXUS_AGENT_LINK_KIND ? "agent" : "channel";
    try {
      const result = await runtimeLinkActions.remove({ id: link.id });
      if (result.status !== "committed") {
        setNotice(refusalNotice(result, "remove", label, noun));
      } else if (link.source) {
        const text = `Unlinked ${label}. The ${noun} itself stays.`;
        setNotice({ tone: "status", text });
        setUndoUnlink({ projectId, link, label, text });
      }
    } catch {
      setNotice({ tone: "alert", text: "Outcome unknown, not retried." });
    } finally {
      setPending(false);
    }
  };
  const undoRemove = async () => {
    const saved = undoUnlink;
    if (!runtimeLinkActions || pending || !saved || saved.projectId !== projectId || !saved.link.source) return;
    setUndoUnlink(null);
    setPending(true);
    const noun = saved.link.kind === NEXUS_AGENT_LINK_KIND ? "agent" : "channel";
    try {
      const metadata = Object.fromEntries(
        Object.entries(saved.link.metadata ?? {}).filter(([, value]) =>
          value === null || ["string", "number", "boolean"].includes(typeof value)),
      ) as Record<string, string | number | boolean | null>;
      const result = await runtimeLinkActions.add({
        kind: saved.link.kind, source: saved.link.source, targetId: saved.link.target_id, metadata,
      });
      setNotice(result.status === "committed"
        ? { tone: "status", text: `Linked ${saved.label} again.` }
        : refusalNotice(result, "add", saved.label, noun));
    } catch {
      setNotice({ tone: "alert", text: "Outcome unknown, not retried." });
    } finally {
      setPending(false);
    }
  };

  const canRemoveRow = Boolean(runtimeLinkActions && !projectManager?.compactRows);
  const canCreateChannel = Boolean(runtimeLinkActions && ui.createThread);

  const projectAgentMembers = useMemo(() => {
    const seen = new Set<string>();
    const list: NexusMember[] = [];
    for (const { resolution } of agents) {
      if (
        resolution.state === "resolved" &&
        !resolution.cached &&
        resolution.kind === NEXUS_AGENT_LINK_KIND &&
        !seen.has(resolution.member.name)
      ) {
        seen.add(resolution.member.name);
        list.push(resolution.member);
      }
    }
    return list;
  }, [agents]);

  const openCreateChannelModal = () => {
    if (createChannelDisabled || !peekGateway) return;
    const live = ui.store.getSnapshot();
    const liveSource = live.status?.connected ? live.status.gatewayUrl : null;
    const liveEpoch = live.sourceEpoch ?? 0;
    const liveRosterEpoch = live.rosterEpoch ?? null;
    if (
      !isRosterCurrentForAuthority(live) ||
      liveSource !== peekGateway ||
      liveEpoch !== sourceEpoch ||
      liveRosterEpoch !== rosterEpoch
    ) {
      return;
    }
    const agentIdsByName = new Map<string, string>();
    for (const { link, resolution } of agents) {
      if (
        resolution.state === "resolved" &&
        !resolution.cached &&
        resolution.kind === NEXUS_AGENT_LINK_KIND &&
        resolution.gatewayUrl === peekGateway &&
        !agentIdsByName.has(resolution.member.name)
      ) {
        agentIdsByName.set(
          resolution.member.name,
          resolution.member.agentId ?? link.target_id,
        );
      }
    }
    setPendingChannelLink(null);
    setOpenedCreate({
      projectId,
      source: peekGateway,
      sourceEpoch: liveEpoch,
      rosterEpoch: liveRosterEpoch,
      agentIdsByName,
    });
  };

  const applyChannelLinkResult = (
    result: Awaited<ReturnType<ProjectRuntimeLinkActions["add"]>>,
    channel: { projectId: string; name: string; source: string; sourceEpoch: number },
    isRetry: boolean,
  ) => {
    if (result.status === "committed") {
      setPendingChannelLink(null);
      setNotice({
        tone: "status",
        text: isRetry ? `Linked #${channel.name}.` : `Created #${channel.name}.`,
      });
      return;
    }
    const refusal = refusalNotice(result, "add", `#${channel.name}`, "channel");
    if (result.code === "retired") {
      // C35 retired(committed: true) means the link WAS written before the view
      // closed; never surface it as a definite failure or offer a duplicate retry.
      setPendingChannelLink(null);
      setNotice(
        result.committed
          ? refusal
          : {
              tone: "alert",
              text: isRetry
                ? refusal.text
                : `Created #${channel.name} on Nexus. ${refusal.text}`,
            },
      );
      return;
    }
    if (result.code === "unknown") {
      setPendingChannelLink({ ...channel, reason: refusal.text });
      setNotice({
        tone: "alert",
        text: `Created #${channel.name} on Nexus, but the project link outcome is unknown.`,
      });
      return;
    }
    setPendingChannelLink({ ...channel, reason: refusal.text });
    setNotice({
      tone: "alert",
      text: `Created #${channel.name} on Nexus, but linking it to this project failed: ${refusal.text}`,
    });
  };

  const createProjectChannel = async (name: string, selectedMembers: string[]) => {
    if (!runtimeLinkActions || !ui.createThread || !openedCreate) return;
    const captured = openedCreate;
    const current = ui.store.getSnapshot();
    const currentSource = current.status?.connected ? current.status.gatewayUrl : null;
    const currentEpoch = current.sourceEpoch ?? 0;
    const currentRosterEpoch = current.rosterEpoch ?? null;
    const { projectId: currentProjectId, runtimeLinks: currentRuntimeLinks } =
      latestVisitRef.current;

    if (
      !isRosterCurrentForAuthority(current) ||
      currentProjectId !== captured.projectId ||
      currentSource !== captured.source ||
      currentEpoch !== captured.sourceEpoch ||
      currentRosterEpoch !== captured.rosterEpoch
    ) {
      setOpenedCreate(null);
      setNotice({
        tone: "alert",
        text: "The Gateway or project changed; nothing was created.",
      });
      throw new Error("The Gateway or project changed; nothing was created.");
    }
    const problem = gatewaySourceProblem(currentSource);
    if (typeof currentSource !== "string" || problem) {
      throw new Error(
        `This Gateway address can't be saved as a link source: ${problem ?? "Nexus is not connected"}.`,
      );
    }

    // Revalidate every selected member against the current linked roster for
    // this exact project + Gateway so an agent unlinked or renamed after
    // selection is never dispatched.
    const currentAgents = projectNexusLinks(
      currentRuntimeLinks,
      current,
      captured.projectId,
    ).agents;
    const liveAgentsById = new Map<string, NexusMember>();
    for (const { link, resolution } of currentAgents) {
      if (
        resolution.state === "resolved" &&
        !resolution.cached &&
        resolution.kind === NEXUS_AGENT_LINK_KIND &&
        resolution.gatewayUrl === captured.source
      ) {
        liveAgentsById.set(
          resolution.member.agentId ?? link.target_id,
          resolution.member,
        );
      }
    }
    const validatedMembers: string[] = [];
    for (const selectedName of selectedMembers) {
      const expectedAgentId = captured.agentIdsByName.get(selectedName);
      const liveMember = expectedAgentId
        ? liveAgentsById.get(expectedAgentId)
        : undefined;
      if (!liveMember || liveMember.name !== selectedName) {
        throw new Error(
          `Selected agent "${selectedName}" is no longer linked under that name; reopen New channel and try again.`,
        );
      }
      validatedMembers.push(liveMember.name);
    }

    setNotice(null);
    setPendingChannelLink(null);
    await ui.createThread(name, validatedMembers, {
      expectedGatewayUrl: currentSource,
      open: false,
    });

    // If this rail view collapsed/unmounted or switched project/Gateway while
    // createThread was in flight, keep the confirmed Gateway receipt honest
    // and never start the separate project-link write on a retired visit.
    if (!mountedRef.current) return;
    const afterCreate = ui.store.getSnapshot();
    const afterSource = afterCreate.status?.connected ? afterCreate.status.gatewayUrl : null;
    const afterEpoch = afterCreate.sourceEpoch ?? 0;
    if (
      latestVisitRef.current.projectId !== captured.projectId ||
      afterSource !== captured.source ||
      afterEpoch !== captured.sourceEpoch ||
      !isRosterCurrentForAuthority(afterCreate)
    ) {
      setNotice({
        tone: "alert",
        text: `Created #${name} on Nexus, but the Gateway or project changed before it could be linked.`,
      });
      return;
    }

    // Channel now exists on Nexus. Link it to this project; if linking fails or
    // is refused, record link-only recovery so the user can finish linking
    // without attempting a second create_thread call.
    const channelRef = {
      projectId: captured.projectId,
      name,
      source: currentSource,
      sourceEpoch: captured.sourceEpoch,
    };
    try {
      const result = await runtimeLinkActions.add({
        kind: NEXUS_THREAD_LINK_KIND,
        source: currentSource,
        targetId: name,
        metadata: { label: name },
      });
      if (!mountedRef.current) return;
      applyChannelLinkResult(result, channelRef, false);
    } catch {
      if (!mountedRef.current) return;
      const reason = "Outcome unknown, not retried.";
      setPendingChannelLink({ ...channelRef, reason });
      setNotice({
        tone: "alert",
        text: `Created #${name} on Nexus, but the project link outcome is unknown.`,
      });
    }
  };

  const retryPendingChannelLink = async () => {
    if (!runtimeLinkActions || !pendingChannelLink || pending) return;
    const saved = pendingChannelLink;
    const current = ui.store.getSnapshot();
    const currentSource = current.status?.connected ? current.status.gatewayUrl : null;
    const currentEpoch = current.sourceEpoch ?? 0;
    if (
      !isRosterCurrentForAuthority(current) ||
      latestVisitRef.current.projectId !== saved.projectId ||
      currentSource !== saved.source ||
      currentEpoch !== saved.sourceEpoch
    ) {
      setPendingChannelLink(null);
      setNotice({
        tone: "alert",
        text: "The Gateway or project changed; link recovery retired.",
      });
      return;
    }
    setPending(true);
    setNotice(null);
    try {
      // Refresh the Gateway channel roster first so we prove the exact channel
      // name still exists on this Gateway before retrying link storage (no
      // create_thread replay).
      try {
        await ui.store.refresh();
      } catch {
        if (!mountedRef.current) return;
        setNotice({
          tone: "alert",
          text: `Could not verify #${saved.name} on Nexus; nothing was linked.`,
        });
        return;
      }
      if (!mountedRef.current) return;
      const fresh = ui.store.getSnapshot();
      const freshSource = fresh.status?.connected ? fresh.status.gatewayUrl : null;
      const freshEpoch = fresh.sourceEpoch ?? 0;
      if (
        !isRosterCurrentForAuthority(fresh) ||
        latestVisitRef.current.projectId !== saved.projectId ||
        freshSource !== saved.source ||
        freshEpoch !== saved.sourceEpoch
      ) {
        setPendingChannelLink(null);
        setNotice({
          tone: "alert",
          text: "The Gateway or project changed; link recovery retired.",
        });
        return;
      }
      if (fresh.errors.threads !== undefined) {
        setNotice({
          tone: "alert",
          text: `Could not verify #${saved.name} on Nexus (${fresh.errors.threads}); nothing was linked.`,
        });
        return;
      }
      if (!fresh.threads.some((thread) => thread.name === saved.name)) {
        setPendingChannelLink(null);
        setNotice({
          tone: "alert",
          text: `#${saved.name} is no longer on this Gateway (it may have been renamed or deleted); nothing was linked.`,
        });
        return;
      }

      const result = await runtimeLinkActions.add({
        kind: NEXUS_THREAD_LINK_KIND,
        source: saved.source,
        targetId: saved.name,
        metadata: { label: saved.name },
      });
      if (!mountedRef.current) return;
      applyChannelLinkResult(result, saved, true);
    } catch {
      if (!mountedRef.current) return;
      setNotice({ tone: "alert", text: "Outcome unknown, not retried." });
    } finally {
      if (mountedRef.current) setPending(false);
    }
  };

  const startDeleteChannel = (link: ProjectIntegrationRuntimeLink, threadName: string, threadId: string) => {
    const durableThreadId = threadId.trim();
    if (
      pending ||
      channelActionsDisabled ||
      !hasChannelDeleteAction ||
      !peekGateway ||
      !durableThreadId ||
      deletingChannelBusyRef.current
    ) {
      return;
    }
    const live = ui.store.getSnapshot();
    const liveSource = live.status?.connected ? live.status.gatewayUrl : null;
    const liveEpoch = live.sourceEpoch ?? 0;
    const liveRosterEpoch = live.rosterEpoch ?? null;
    const liveThread = liveSource
      ? membershipThread(live, threadName, { gatewayUrl: liveSource, sourceEpoch: liveEpoch })
      : undefined;
    if (
      live.gatewayOffline ||
      !isThreadsCurrentForAuthority(live) ||
      liveSource !== peekGateway ||
      liveEpoch !== sourceEpoch ||
      liveRosterEpoch !== rosterEpoch ||
      link.source !== liveSource ||
      !liveThread?.threadId ||
      liveThread.threadId !== durableThreadId
    ) {
      return;
    }
    setNotice(null);
    setPendingChannelUnlink(null);
    setDeletingChannel({
      projectId,
      link,
      name: threadName,
      threadId: durableThreadId,
      source: liveSource,
      sourceEpoch: liveEpoch,
      rosterEpoch: liveRosterEpoch,
      busy: false,
      error: null,
    });
  };

  const cancelDeleteChannel = () => {
    if (deletingChannelBusyRef.current) return;
    setDeletingChannel(null);
  };

  const isSameLinkAndNoReplacement = (saved: {
    projectId: string;
    linkId: string;
    linkCreatedAt: number;
    linkUpdatedAt: number;
    source: string;
    threadId: string;
    name: string;
  }): "ok" | "relinked" | "replaced" => {
    const currentRow = latestVisitRef.current.runtimeLinks.find(
      (row) => row.id === saved.linkId,
    );
    if (
      latestVisitRef.current.projectId !== saved.projectId ||
      !currentRow ||
      currentRow.created_at !== saved.linkCreatedAt ||
      currentRow.updated_at !== saved.linkUpdatedAt ||
      currentRow.source !== saved.source
    ) {
      return "relinked";
    }
    const fresh = ui.store.getSnapshot();
    const freshGateway = fresh.status?.connected ? fresh.status.gatewayUrl : null;
    if (
      isThreadsCurrentForAuthority(fresh) &&
      freshGateway === saved.source &&
      fresh.threads.some(
        (t) =>
          t.name === saved.name &&
          Boolean(t.threadId?.trim()) &&
          t.threadId!.trim() !== saved.threadId,
      )
    ) {
      return "replaced";
    }
    return "ok";
  };

  const retryPendingChannelUnlink = async () => {
    if (!runtimeLinkActions || !pendingChannelUnlink || pending) return;
    const saved = pendingChannelUnlink;
    const guard = isSameLinkAndNoReplacement(saved);
    if (guard !== "ok") {
      setPendingChannelUnlink(null);
      setNotice({
        tone: "alert",
        text:
          guard === "replaced"
            ? `A replacement #${saved.name} now exists on Nexus; project link was left intact.`
            : `#${saved.name} was relinked to this project; nothing was unlinked.`,
      });
      return;
    }
    setPending(true);
    try {
      const result = await runtimeLinkActions.remove({ id: saved.linkId });
      if (!mountedRef.current) return;
      const unlinked =
        result.status === "committed" ||
        (result.status === "refused" &&
          (result.code === "not_found" || (result.code === "retired" && result.committed)));
      if (unlinked) {
        setPendingChannelUnlink(null);
        setNotice(null);
      } else {
        const detail = refusalNotice(result, "remove", `#${saved.name}`, "channel").text;
        setNotice({
          tone: "alert",
          text: `Deleted #${saved.name} on Nexus, but could not unlink it from this project (${detail})`,
        });
      }
    } catch {
      if (!mountedRef.current) return;
      setNotice({
        tone: "alert",
        text: `Deleted #${saved.name} on Nexus, but the project unlink outcome is unknown.`,
      });
    } finally {
      if (mountedRef.current) setPending(false);
    }
  };

  const commitDeleteChannel = async () => {
    const captured = deletingChannel;
    if (!captured || !ui.deleteThread || deletingChannelBusyRef.current) return;
    const current = ui.store.getSnapshot();
    const currentSource = current.status?.connected ? current.status.gatewayUrl : null;
    const currentEpoch = current.sourceEpoch ?? 0;
    const currentRosterEpoch = current.rosterEpoch ?? null;
    const stillLinked = latestVisitRef.current.runtimeLinks.some((row) => row.id === captured.link.id);
    const liveThread = currentSource
      ? membershipThread(current, captured.name, {
          gatewayUrl: currentSource,
          sourceEpoch: currentEpoch,
        })
      : undefined;
    const sameDurableChannel =
      Boolean(liveThread?.threadId) && liveThread!.threadId === captured.threadId;
    if (
      current.gatewayOffline ||
      !isThreadsCurrentForAuthority(current) ||
      currentSource !== captured.source ||
      currentEpoch !== captured.sourceEpoch ||
      currentRosterEpoch !== captured.rosterEpoch ||
      latestVisitRef.current.projectId !== captured.projectId ||
      !stillLinked ||
      !sameDurableChannel
    ) {
      setDeletingChannel(null);
      setNotice({
        tone: "alert",
        text: `The Gateway, channel, or project changed; #${captured.name} was not deleted.`,
      });
      return;
    }
    deletingChannelBusyRef.current = true;
    setDeletingChannel((state) => (state ? { ...state, busy: true, error: null } : null));
    try {
      await ui.deleteThread(captured.name, {
        expectedGatewayUrl: captured.source,
        expectedThreadId: captured.threadId,
        navigate: false,
      });
    } catch (error) {
      if (mountedRef.current) {
        const message = error instanceof Error ? error.message : String(error);
        setDeletingChannel((state) => (state ? { ...state, busy: false, error: message } : null));
      }
      deletingChannelBusyRef.current = false;
      return;
    }
    if (!mountedRef.current) {
      deletingChannelBusyRef.current = false;
      return;
    }
    setDeletingChannel(null);
    // Remove the project's owned runtime link so the deleted channel disappears
    // cleanly from the left rail instead of lingering as unavailable.
    if (
      runtimeLinkActions &&
      removableHere(captured.link) &&
      latestVisitRef.current.runtimeLinks.some((row) => row.id === captured.link.id)
    ) {
      const unlinkTarget: PendingChannelUnlink = {
        projectId: captured.projectId,
        linkId: captured.link.id,
        linkCreatedAt: captured.link.created_at,
        linkUpdatedAt: captured.link.updated_at,
        source: captured.source,
        threadId: captured.threadId,
        name: captured.name,
      };
      if (latestVisitRef.current.projectId !== captured.projectId) {
        setNotice({
          tone: "alert",
          text: `Deleted #${captured.name} on Nexus, but the project changed before it could be unlinked.`,
        });
        deletingChannelBusyRef.current = false;
        return;
      }
      const guard = isSameLinkAndNoReplacement(unlinkTarget);
      if (guard !== "ok") {
        setNotice({
          tone: "alert",
          text:
            guard === "replaced"
              ? `Deleted #${captured.name} on Nexus, but a replacement #${captured.name} now exists; project link was left intact.`
              : `Deleted #${captured.name} on Nexus, but #${captured.name} was relinked to this project; project link was left intact.`,
        });
        deletingChannelBusyRef.current = false;
        return;
      }
      try {
        const result = await runtimeLinkActions.remove({ id: captured.link.id });
        const unlinked =
          result.status === "committed" ||
          (result.status === "refused" &&
            (result.code === "not_found" || (result.code === "retired" && result.committed)));
        if (mountedRef.current && !unlinked) {
          const detail = refusalNotice(result, "remove", `#${captured.name}`, "channel").text;
          setPendingChannelUnlink(unlinkTarget);
          setNotice({
            tone: "alert",
            text: `Deleted #${captured.name} on Nexus, but could not unlink it from this project (${detail})`,
          });
        }
      } catch {
        if (mountedRef.current) {
          setPendingChannelUnlink(unlinkTarget);
          setNotice({
            tone: "alert",
            text: `Deleted #${captured.name} on Nexus, but the project unlink outcome is unknown.`,
          });
        }
      }
    }
    deletingChannelBusyRef.current = false;
  };

  const rowActionLatestRef = useRef({
    sourceEpoch,
    remove,
    agentMenu,
    startDeleteChannel,
  });
  rowActionLatestRef.current = {
    sourceEpoch,
    remove,
    agentMenu,
    startDeleteChannel,
  };

  const handleRemoveLink = useCallback(
    (link: ProjectIntegrationRuntimeLink, label: string) => {
      void rowActionLatestRef.current.remove(link, label);
    },
    [],
  );

  const handleOpenAgentInMain = useCallback(
    (member: NexusMember, gateway: string | null) => {
      const target = resolveCurrentAgentOpenAuthority({
        snapshot: ui.store.getSnapshot(),
        capturedGatewayUrl: gateway,
        capturedSourceEpoch: rowActionLatestRef.current.sourceEpoch,
        member,
      });
      if (!target) return;
      ui.openAgentSession?.(target.name, target.authority);
    },
    [ui],
  );

  // the same open as a deliberate tab beside main's one thing.
  const handleOpenAgentAsTabInMain = useCallback(
    (member: NexusMember, gateway: string | null) => {
      const target = resolveCurrentAgentOpenAuthority({
        snapshot: ui.store.getSnapshot(),
        capturedGatewayUrl: gateway,
        capturedSourceEpoch: rowActionLatestRef.current.sourceEpoch,
        member,
      });
      if (!target) return;
      ui.openAgentSession?.(target.name, target.authority, { asTab: true });
    },
    [ui],
  );

  const handleOpenAgentInRail = useCallback(
    (member: NexusMember, gateway: string | null) => {
      const target = resolveCurrentAgentOpenAuthority({
        snapshot: ui.store.getSnapshot(),
        capturedGatewayUrl: gateway,
        capturedSourceEpoch: rowActionLatestRef.current.sourceEpoch,
        member,
      });
      if (!target) return;
      if (typeof ui.openAgentSessionInRail === "function") {
        ui.openAgentSessionInRail(target.name, target.authority);
      } else if (typeof ui.openSideChat === "function") {
        const openMode =
          !isRemoteMember(member) ||
          ui.isOwnerRemoteNode?.(remoteNodeOf(member))
            ? "session"
            : "dm";
        ui.openSideChat(openMode, target.name, undefined, undefined, {
          authority: target.authority,
          moveToRegion: true,
        });
      }
    },
    [ui],
  );

  const handleSetAgentJobRole = useCallback(
    (member: NexusMember, jobRoleId: string | null, gateway: string | null) => {
      const durableAgentId = member.agentId?.trim();
      if (!durableAgentId || typeof ui.setAgentJobRole !== "function") {
        return Promise.resolve();
      }
      const current = ui.store.getSnapshot();
      const currentGateway = current.status?.connected
        ? current.status.gatewayUrl
        : null;
      if (
        current.gatewayOffline ||
        !isRosterCurrentForAuthority(current) ||
        (gateway && currentGateway !== gateway) ||
        (current.sourceEpoch ?? 0) !== rowActionLatestRef.current.sourceEpoch
      ) {
        return Promise.resolve();
      }
      return ui.setAgentJobRole(
        durableAgentId,
        jobRoleId,
        gateway ?? currentGateway ?? undefined,
      );
    },
    [ui],
  );

  const handleRenameAgent = useCallback((member: NexusMember) => {
    rowActionLatestRef.current.agentMenu.startRename(member);
  }, []);

  const handleKillAgent = useCallback((member: NexusMember) => {
    rowActionLatestRef.current.agentMenu.startKill(member);
  }, []);

  const handleDeleteAgent = useCallback((member: NexusMember) => {
    rowActionLatestRef.current.agentMenu.startDelete(member);
  }, []);

  const handleRenameValue = useCallback((member: NexusMember, value: string) => {
    rowActionLatestRef.current.agentMenu.updateRenameValue(member, value);
  }, []);

  const handleRenameKeyDown = useCallback((event: KeyboardEvent<HTMLInputElement>) => {
    rowActionLatestRef.current.agentMenu.handleRenameKeyDown(event);
  }, []);

  const handleRenameBlur = useCallback(() => {
    void rowActionLatestRef.current.agentMenu.commitRename();
  }, []);

  const handleDeleteChannel = useCallback(
    (link: ProjectIntegrationRuntimeLink, threadName: string, threadId: string) => {
      rowActionLatestRef.current.startDeleteChannel(link, threadName, threadId);
    },
    [],
  );

  const rowProps = ({ link, resolution }: ProjectNexusLinkEntry) => ({
    link,
    resolution,
    unread: unreadFor(resolution),
    selected: selectedId === link.id,
    onSelect,
    pending,
    onRemove: canRemoveRow && removableHere(link)
      ? handleRemoveLink
      : undefined,
  });

  const picker = runtimeLinkActions ? (
    <ProjectNexusLinkPicker
      {...(agentLaunch && { agentLaunch })}
      actions={runtimeLinkActions}
      linkedAgentIds={agents.filter(({ link }) => link.source === source).map(({ link }) => link.target_id)}
      linkedThreadNames={threads.filter(({ link }) => link.source === source).map(({ link }) => link.target_id)}
      pending={pending}
      setPending={setPending}
      setNotice={setNotice}
      snapshot={snapshot}
      ui={ui}
    />
  ) : null;


  const isManager = (entry: ProjectNexusLinkEntry) => projectManager?.linkId === entry.link.id;
  const barHost = useProjectLinkPickerHost();
  const [search, setSearch] = useState("");
  const jobRoles = useJobRoles();
  // one 7d read for the team list; rows show dailyTokens and active time.
  const teamUsage = useProjectTeamUsage(agentLaunch ? projectId : null);
  const railAgents = [...agents.filter(isManager), ...agents.filter(entry => !isManager(entry))];
  const manager = agents.find(isManager);
  const roleOf = (member: NexusMember) =>
    resolveJobRole(jobRoles, member.jobRole)?.label || member.role || "Agent";
  const needle = search.trim().toLowerCase();
  const matching = !agentLaunch || !needle ? railAgents : railAgents.filter(entry => {
    const { resolution, link } = entry;
    if (resolution.state !== "resolved" || resolution.kind !== NEXUS_AGENT_LINK_KIND) {
      const rawLabel = typeof link.metadata?.label === "string" ? link.metadata.label : null;
      return humanDisplayName(rawLabel, "", link.target_id).toLowerCase().includes(needle);
    }
    return [resolution.member.name, roleOf(resolution.member), isManager(entry) && "Project manager"]
      .join(" ").toLowerCase().includes(needle);
  });
  return (
    <RowPeekScope.Provider value={peekScope}>
    <div className="nx-project" data-mode={mode}>
      {agentLaunch ? (
        <div className="nx-project-team-head">
          <div>
            <h2>Agents</h2>
            <span>{agents.length} linked {agents.length === 1 ? "agent" : "agents"} · {agentLaunch.projectName}</span>
          </div>
          {teamUsage.available && <TeamUsageHead projectId={projectId} projectName={agentLaunch.projectName} />}
          {picker}
          <ProjectAgentLauncher project={agentLaunch} projectId={projectId} ui={ui} snapshot={snapshot}
            pending={pending} {...(runtimeLinkActions && { actions: runtimeLinkActions })} />
        </div>
      ) : picker && <HeaderAction>{picker}</HeaderAction>}
      {snapshot.gatewayOffline && <span className="nx-project-hub-status" role="status">Offline</span>}
      {/* the fleet (agents) first, then the project's channels. */}
      <section className="nx-project-section" aria-label="Linked agents">
        {agentLaunch && <label className="nx-project-find">
          <Search size={16} aria-hidden="true" />
          <Input type="search" aria-label="Search agents by name or role"
            value={search} placeholder="Search by name or role" onChange={event => setSearch(event.target.value)} />
        </label>}
        {agents.length > 0 ? <>
          {!agentLaunch && !barHost && <h3 className="nx-project-section-title">Agents</h3>}
          {!matching.length && <div className="nx-project-empty">No linked agents match.</div>}
          <ul className="nx-project-link-list">
            {matching.map(entry => {
              const agentCompaction = agentCompactionFor(entry.resolution);
              const resolvedMember =
                entry.resolution.state === "resolved" &&
                entry.resolution.kind === NEXUS_AGENT_LINK_KIND
                  ? entry.resolution.member
                  : null;
              const rowRenaming =
                !agentActionsDisabled &&
                resolvedMember &&
                isRenamingMember(agentMenu.agentRenaming, resolvedMember)
                  ? agentMenu.agentRenaming
                  : null;
              const exactRuntime = resolvedMember
                ? findExactRuntimeForMember(snapshot.runtimes, resolvedMember)
                : null;
              const exactLifecycleRuntime = resolvedMember
                ? exactRuntimeForAgentLifecycle(resolvedMember, snapshot.runtimes)
                : null;
              const avatarSeed = resolvedMember
                ? avatarForMember(resolvedMember, snapshot.avatars).seed
                : undefined;
              return (
              <LinkedAgentRow
                key={entry.link.id}
                {...rowProps(entry)}
                snapshotStatus={snapshot.status}
                sourceEpoch={snapshot.sourceEpoch}
                avatarSeed={avatarSeed}
                exactRuntime={exactRuntime}
                exactLifecycleRuntime={exactLifecycleRuntime}
                ui={ui}
                compacting={agentCompaction.compacting}
                compaction={agentCompaction.compaction}
                isManager={isManager(entry)}
                {...(agentLaunch && {
                  projectRole: isManager(entry) ? "Project manager" : resolvedMember ? roleOf(resolvedMember) : "Agent",
                  onThreads: resolvedMember ? agentLaunch.onThreads : undefined,
                  usage: teamUsage.available
                    ? teamUsage.forAgent(entry.link.target_id, resolvedMember?.name ?? null)
                    : null,
                })}
                menuItem={projectManager?.menuItems.get(entry.link.id)}
                agentMenuEnabled={!agentActionsDisabled && hasAgentActions}
                renaming={rowRenaming}
                onOpenAgentInMain={handleOpenAgentInMain}
                onOpenAgentAsTabInMain={handleOpenAgentAsTabInMain}
                onOpenAgentInRail={handleOpenAgentInRail}
                onRenameAgent={handleRenameAgent}
                onSetAgentJobRole={
                  !agentActionsDisabled && typeof ui.setAgentJobRole === "function"
                    ? handleSetAgentJobRole
                    : undefined
                }
                onKillAgent={handleKillAgent}
                onDeleteAgent={handleDeleteAgent}
                onRenameValue={handleRenameValue}
                onRenameKeyDown={handleRenameKeyDown}
                onRenameBlur={handleRenameBlur}
              />
              );
            })}
          </ul>
        </> : <div className="nx-project-empty">No agents linked</div>}
        {!agentLaunch && projectManager?.status}
      </section>
      {agentLaunch && projectManager && (
        <section aria-label="Project manager" className="nx-project-manager-card">
          <ProjectLandscape index={0} />
          <h3 className="nx-project-section-title"><UserRoundCheck size={16} aria-hidden="true" /> Project manager</h3>
          {manager?.resolution.state === "resolved" && manager.resolution.kind === NEXUS_AGENT_LINK_KIND
            ? <Button variant="ghost" onClick={() => onSelect(manager.link.id)}>
                <ProjectAgentChip name={manager.resolution.member.name} />
              </Button>
            : manager ? <ProjectAgentChip name={storedLabel(manager.link)} />
            : !projectManager.status && <span>{agents.length ? "Choose Make PM in an agent’s menu." : "Link an agent to choose a manager."}</span>}
          {projectManager.status}
          <small>Default recipient for project task comments</small>
        </section>
      )}
      {agentLaunch && <div className="nx-project-related">
        <h3>Related threads</h3>
        {agentLaunch.recentDiscussions == null ? <small>Discussions unavailable</small> :
          agentLaunch.recentDiscussions.length ? agentLaunch.recentDiscussions.map(row =>
            <button type="button" key={row.id} onClick={row.open}>
              <MessageSquare size={17} /><span>{row.title}<small>{row.ref} · Ticket</small></span>
            </button>) : <small>No ticket discussions yet</small>}
      </div>}
      <section className="nx-project-section" aria-label="Linked channels">
        {(threads.length > 0 || canCreateChannel) && (
          <div className="nx-project-section-head">
            <h3 className="nx-project-section-title">Channels <span data-count="">{threads.length}</span></h3>
            {canCreateChannel && (
              <button
                ref={createChannelTriggerRef}
                type="button"
                className="nx-rail-add nx-project-section-add"
                data-testid="project-channels-add"
                title={createSourceProblem ? `Cannot create channel: ${createSourceProblem}` : "New channel"}
                aria-label="New channel"
                disabled={createChannelDisabled}
                onClick={(event) => {
                  event.stopPropagation();
                  openCreateChannelModal();
                }}
              >
                +
              </button>
            )}
          </div>
        )}
        {threads.length > 0 ? (
          <ul className="nx-project-link-list">
            {threads.map(entry => (
              <LinkedThreadRow
                key={entry.link.id}
                {...rowProps(entry)}
                channelMenuEnabled={!channelActionsDisabled && hasChannelDeleteAction}
                onDeleteChannel={handleDeleteChannel}
              />
            ))}
          </ul>
        ) : <div className="nx-project-empty">No channels linked</div>}
      </section>
      {notice && (
        <div className="nx-project-notice" data-tone={notice.tone} role={notice.tone}>
          <span>{notice.text}</span>
          {undoUnlink && undoUnlink.projectId === projectId && undoUnlink.text === notice.text && (
            <Button type="button" variant="ghost" size="xs" disabled={pending} onClick={() => void undoRemove()}>
              Undo
            </Button>
          )}
          {pendingChannelLink && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={pending}
              onClick={() => void retryPendingChannelLink()}
            >
              {`Link #${pendingChannelLink.name}`}
            </Button>
          )}
          {pendingChannelUnlink && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={pending}
              onClick={() => void retryPendingChannelUnlink()}
            >
              {`Unlink #${pendingChannelUnlink.name}`}
            </Button>
          )}
        </div>
      )}
      {canCreateChannel && (
        <NewChannelModal
          open={createModalOpen}
          onClose={() => setOpenedCreate(null)}
          members={projectAgentMembers}
          returnFocusTo={createChannelTriggerRef.current}
          onCreate={createProjectChannel}
        />
      )}
      <AgentLifecycleDialog
        state={agentActionsDisabled ? null : agentMenu.agentLifecycle}
        onCancel={agentMenu.cancelLifecycle}
        onConfirm={() => void agentMenu.commitLifecycle()}
      />
      {deletingChannel && typeof document !== "undefined" && createPortal(
        <ConfirmDialog
          open
          title={`Delete #${deletingChannel.name}?`}
          description={
            runtimeLinkActions && removableHere(deletingChannel.link)
              ? `This deletes #${deletingChannel.name} on Nexus and removes it from this project. Channel history on the Gateway becomes inaccessible.`
              : `This deletes #${deletingChannel.name} on Nexus. Channel history on the Gateway becomes inaccessible.`
          }
          error={deletingChannel.error ? `Nexus rejected the action: ${deletingChannel.error}` : null}
          confirmLabel="Delete channel"
          confirmContent={deletingChannel.busy ? "Deleting…" : undefined}
          destructive
          busy={deletingChannel.busy}
          onConfirm={() => void commitDeleteChannel()}
          onCancel={cancelDeleteChannel}
        />,
        document.body,
      )}
    </div>
    </RowPeekScope.Provider>
  );
}
/** the team dot's state, from the shared presence mapping. */
function presenceDotState(presence: string): string {
  if (isLivePresence(presence)) return "online";
  if (isSignInRequiredPresence(presence)) return "sign-in";
  return presence;
}

/** The row's spoken/hover state word; sign-in reads as the shared label. */
function presenceWord(presence: string): string {
  return isSignInRequiredPresence(presence) ? SIGN_IN_REQUIRED_LABEL : presence;
}

function resolutionText(resolution: NexusLinkResolution): string {
  if (resolution.state === "unresolved") return UNRESOLVED_COPY;
  if (resolution.state === "unavailable") return resolution.reason;
  if (resolution.cached) return "Gateway offline";
  if (resolution.kind === NEXUS_AGENT_LINK_KIND) return presenceWord(resolution.member.presence);
  const count = resolution.thread.members.length;
  return count === 1 ? "1 member" : `${count} members`;
}

function removableHere(link: ProjectIntegrationRuntimeLink): boolean {
  // The scoped remove only matches rows this integration stamped. Rows made
  // through the trusted Projects path are unstamped and always refuse, so
  // they get no Unlink control here (C35 Amendment 7.5); they stay listed.
  return (
    link.source !== null &&
    link.provider_id === NEXUS_PLUGIN_ID &&
    link.integration_id === NEXUS_INTEGRATION_ID
  );
}

function ProjectAgentChip({ name, waiting }: { name: string; waiting?: boolean }) {
  return (
    <span className="nx-project-agent-chip" style={{ "--agent-tone": identiconMark(name).color } as CSSProperties}>
      <span className="nx-agent-ident-wrap">
        <Identicon name={name} className="nx-project-avatar" />
        {waiting && <span className="nx-agent-waiting-dot" aria-hidden="true" />}
      </span>
      <span className="nx-project-link-name">{name}</span>
    </span>
  );
}

function storedLabel(link: ProjectIntegrationRuntimeLink): string {
  const label = link.metadata?.label;
  return typeof label === "string" && label.trim() ? label : "Linked agent";
}

type LinkRowProps = ProjectNexusLinkEntry & {
  unread: RailUnreadMark | null;
  selected: boolean;
  onSelect(id: string): void;
  pending: boolean;
  onRemove?: (link: ProjectIntegrationRuntimeLink, label: string) => void;
};

const EMPTY_PROJECT_LIFECYCLE_OPS: ReadonlyMap<string, AgentLifecycleOperation> =
  new Map();
const NOOP_PROJECT_LIFECYCLE_SUB = () => () => {};

type LinkedAgentRowProps = LinkRowProps & {
  projectRole?: string;
  /** 7d usage on this project, team page only. */
  usage?: TeamAgentUsage | null;
  onThreads?: (name: string) => void;
  snapshotStatus: NexusSnapshot["status"];
  sourceEpoch?: number;
  avatarSeed?: string;
  exactRuntime: NexusRuntime | null;
  exactLifecycleRuntime: NexusRuntime | null;
  ui: ProjectNexusUi;
  isManager: boolean;
  menuItem?: ReactNode;
  compacting?: ProjectFleetCompaction;
  compaction?: NexusCompactionEpisode | null;
  agentMenuEnabled: boolean;
  renaming: AgentRenameState;
  onOpenAgentInMain: (member: NexusMember, gateway: string | null) => void;
  onOpenAgentAsTabInMain: (member: NexusMember, gateway: string | null) => void;
  onOpenAgentInRail: (member: NexusMember, gateway: string | null) => void;
  onSetAgentJobRole?: (member: NexusMember, jobRoleId: string | null, gateway: string | null) => Promise<void> | void;
  onRenameAgent: (member: NexusMember) => void;
  onKillAgent: (member: NexusMember) => void;
  onDeleteAgent: (member: NexusMember) => void;
  onRenameValue: (member: NexusMember, value: string) => void;
  onRenameKeyDown: (event: KeyboardEvent<HTMLInputElement>) => void;
  onRenameBlur: () => void;
};

function sameFleetUnread(
  a: RailUnreadMark | null,
  b: RailUnreadMark | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.kind !== b.kind) return false;
  return a.kind === "count" && b.kind === "count"
    ? a.count === b.count
    : a.kind === "dot" && b.kind === "dot"
      ? a.atLeast === b.atLeast
      : false;
}

function sameLinkResolution(
  a: NexusLinkResolution,
  b: NexusLinkResolution,
): boolean {
  if (a === b) return true;
  if (a.state !== b.state) return false;
  if (a.state === "unresolved" && b.state === "unresolved") return true;
  if (a.state === "unavailable" && b.state === "unavailable") {
    return a.reason === b.reason;
  }
  if (a.state === "resolved" && b.state === "resolved") {
    if (a.kind !== b.kind || a.gatewayUrl !== b.gatewayUrl || a.cached !== b.cached) {
      return false;
    }
    if (a.kind === NEXUS_AGENT_LINK_KIND && b.kind === NEXUS_AGENT_LINK_KIND) {
      return a.member === b.member;
    }
    if (a.kind === NEXUS_THREAD_LINK_KIND && b.kind === NEXUS_THREAD_LINK_KIND) {
      return a.thread === b.thread;
    }
  }
  return false;
}

function sameFleetCompaction(
  a: ProjectFleetCompaction | undefined,
  b: ProjectFleetCompaction | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.trigger === b.trigger && a.waitingCount === b.waitingCount;
}

function areLinkedAgentRowPropsEqual(
  prev: LinkedAgentRowProps,
  next: LinkedAgentRowProps,
): boolean {
  return (
    prev.link === next.link &&
    sameLinkResolution(prev.resolution, next.resolution) &&
    sameFleetUnread(prev.unread, next.unread) &&
    prev.selected === next.selected &&
    prev.onSelect === next.onSelect &&
    prev.pending === next.pending &&
    prev.onRemove === next.onRemove &&
    prev.snapshotStatus === next.snapshotStatus &&
    prev.sourceEpoch === next.sourceEpoch &&
    prev.avatarSeed === next.avatarSeed &&
    prev.exactRuntime === next.exactRuntime &&
    prev.exactLifecycleRuntime === next.exactLifecycleRuntime &&
    prev.ui === next.ui &&
    prev.isManager === next.isManager &&
    prev.menuItem === next.menuItem &&
    sameFleetCompaction(prev.compacting, next.compacting) &&
    prev.compaction === next.compaction &&
    prev.agentMenuEnabled === next.agentMenuEnabled &&
    prev.renaming === next.renaming &&
    prev.onOpenAgentInMain === next.onOpenAgentInMain &&
    prev.onOpenAgentAsTabInMain === next.onOpenAgentAsTabInMain &&
    prev.onOpenAgentInRail === next.onOpenAgentInRail &&
    prev.projectRole === next.projectRole &&
    prev.usage === next.usage &&
    prev.onThreads === next.onThreads &&
    prev.onSetAgentJobRole === next.onSetAgentJobRole &&
    prev.onRenameAgent === next.onRenameAgent &&
    prev.onKillAgent === next.onKillAgent &&
    prev.onDeleteAgent === next.onDeleteAgent &&
    prev.onRenameValue === next.onRenameValue &&
    prev.onRenameKeyDown === next.onRenameKeyDown &&
    prev.onRenameBlur === next.onRenameBlur
  );
}

const LinkedAgentRow = memo(function LinkedAgentRow({
  projectRole,
  usage = null,
  onThreads,
  snapshotStatus,
  sourceEpoch,
  avatarSeed,
  exactRuntime,
  exactLifecycleRuntime,
  ui,
  isManager,
  menuItem,
  compacting,
  compaction = null,
  agentMenuEnabled,
  renaming,
  onOpenAgentInMain,
  onOpenAgentAsTabInMain,
  onOpenAgentInRail,
  onSetAgentJobRole,
  onRenameAgent,
  onKillAgent,
  onDeleteAgent,
  onRenameValue,
  onRenameKeyDown,
  onRenameBlur,
  ...props
}: LinkedAgentRowProps) {
  const { link, resolution } = props;
  const jobRoles = useJobRoles();
  const peekCtx = useMemo(
    () =>
      ui.ctx?.events && ui.ctx?.fail
        ? {
            backend: ui.ctx.backend,
            events: ui.ctx.events,
            fail: ui.ctx.fail,
          }
        : null,
    [ui.ctx],
  );
  const member = resolution.state === "resolved" && resolution.kind === NEXUS_AGENT_LINK_KIND
    ? resolution.member : null;
  const label = member?.name ?? storedLabel(link);
  const cached = resolution.state === "resolved" && resolution.cached;
  const gateway = resolution.state === "resolved" && !cached ? resolution.gatewayUrl : null;
  const waitingRequests = useLaneWaitingCount(agentAttentionEndpoint(gateway, member));
  const lifecycleOps = useSyncExternalStore(
    ui.subscribeAgentLifecycle ?? NOOP_PROJECT_LIFECYCLE_SUB,
    ui.getAgentLifecycleSnapshot ?? (() => EMPTY_PROJECT_LIFECYCLE_OPS),
    () => EMPTY_PROJECT_LIFECYCLE_OPS,
  );
  const [lifecycleError, setLifecycleError] = useState<string | null>(null);
  const restartConfirm = useRestartConfirm(
    async (target) => {
      setLifecycleError(null);
      try {
        await ui.runAgentLifecycleAction!(target, "restart");
      } catch (error) {
        // The row keeps its visible rejection badge as well as the sheet.
        setLifecycleError(
          error instanceof Error && error.message.trim()
            ? error.message.trim()
            : String(error ?? "Lifecycle action failed"),
        );
        throw error;
      }
    },
    (target) => onOpenAgentInMain(target, gateway),
  );
  useEffect(() => {
    setLifecycleError(null);
  }, [gateway, cached, sourceEpoch]);
  const waitingOnYou = waitingRequests > 0;
  const presence = cached ? "unavailable" : member ? presenceDotState(member.presence) : resolution.state;
  const signIn = presence === "sign-in";
  const compactTitle = compacting
    ? compacting.waitingCount && compacting.waitingCount > 0
      ? `${compactingTooltip(compacting.trigger)} · ${waitingMessagesTooltip(compacting.waitingCount)}`
      : compactingTooltip(compacting.trigger)
    : undefined;

  const remoteMember = member ? isRemoteMember(member) : false;
  const remoteNode = member ? remoteNodeOf(member) : null;
  const linkSnap = ui.store?.getSnapshot?.();
  const remotePeerLink = usePeerLinkLookup(
    ui.ctx?.backend,
    !cached && remoteMember ? gateway : null,
    remoteNode,
    peerLinksLookupScopeKey(
      sourceEpoch,
      linkSnap?.status?.sourceGeneration,
      ui.store?.cacheAuthority,
    ),
  );

  if (member && !cached && isRenamingMember(renaming, member)) {
    return (
      <li className="nx-project-link-row nx-project-rename-row">
        <div className="nx-project-link-main">
          <span className="nx-agent-ident-wrap">
            <Identicon name={label} className="nx-project-avatar" />
          </span>
          <span className="nx-agent-rename-stack">
            <input
              autoFocus
              className="nx-rename-input"
              aria-label={`Rename ${label}`}
              value={renaming!.value}
              disabled={renaming!.busy}
              onChange={(event) => onRenameValue(member, event.target.value)}
              onKeyDown={onRenameKeyDown}
              onBlur={onRenameBlur}
            />
            {renaming!.error ? (
              <span className="nx-rename-error" role="alert">
                {renaming!.error}
              </span>
            ) : null}
          </span>
        </div>
      </li>
    );
  }

  const allowRemoteOwner = !remoteMember || isOwnerPeerLink(remotePeerLink);
  const durableAgentId = member?.agentId?.trim();
  const handleSetJobRole =
    member && !remoteMember && !cached && durableAgentId && onSetAgentJobRole
      ? (jobRoleId: string | null) => onSetAgentJobRole(member, jobRoleId, gateway)
      : undefined;
  const resolvedJobRole = resolveJobRole(jobRoles, member?.jobRole);
  const lifecycleOp =
    gateway && member?.agentId && member.sessionId
      ? (lifecycleOps.get(
          agentLifecycleTargetKey(
            gateway,
            member.agentId,
            member.sessionId,
            remoteNode,
          ),
        ) ?? null)
      : null;
  const lifecycleAvail = resolveAgentLifecycleAvailability({
    status: snapshotStatus,
    offline: !agentMenuEnabled || Boolean(cached),
    member,
    runtime: exactLifecycleRuntime,
    operation: lifecycleOp,
    remoteAllowed: allowRemoteOwner,
  });
  const lifecycleSettled =
    gateway && member?.agentId && member?.sessionId
      ? (ui.getAgentLifecycleSettledResult?.(
          gateway,
          member.agentId,
          member.sessionId,
          remoteNode,
        ) ?? null)
      : null;
  const lifecycleDisplay = formatAgentLifecycleStatus(
    lifecycleOp,
    lifecycleSettled,
  );
  const canInvokeLifecycle = Boolean(
    allowRemoteOwner && lifecycleAvail.authorized && ui.runAgentLifecycleAction && member,
  );
  const invokeLifecycleAction = (action: RuntimeLifecycleAction) => {
    if (!member || !allowRemoteOwner || !ui.runAgentLifecycleAction) return;
    setLifecycleError(null);
    void ui.runAgentLifecycleAction(member, action).catch((error: unknown) => {
      const text =
        error instanceof Error && error.message.trim()
          ? error.message.trim()
          : String(error ?? "Lifecycle action failed");
      setLifecycleError(text);
    });
  };
  const currentRuntimeMode = exactLifecycleRuntime
    ? classifyRuntimeTransport(exactLifecycleRuntime.transport)
    : undefined;
  const invokeSwitchMode = (nextMode: "headed" | "headless") => {
    if (!member?.agentId || !member.sessionId || !allowRemoteOwner || !ui.switchSessionMode) {
      return;
    }
    setLifecycleError(null);
    void ui
      .switchSessionMode(member.name, nextMode, {
        agentId: member.agentId,
        sessionId: member.sessionId,
        ...(gateway ? { gatewayUrl: gateway } : {}),
        ...(remoteNode ? { node: remoteNode } : {}),
      })
      .catch((error: unknown) => {
        const text =
          error instanceof Error && error.message.trim()
            ? error.message.trim()
            : String(error ?? "Switch mode failed");
        setLifecycleError(text);
      });
  };

  const contextMenu =
    agentMenuEnabled && member && !cached ? (
      <AgentContextMenuContent
        remote={remoteMember}
        remoteMachineNode={remoteNode}
        onOpenMachineInSettings={(node) => openMachineInSettingsCommand(ui, node)}
        allowRemoteLifecycle={remoteMember && allowRemoteOwner}
        onOpenInMain={() => onOpenAgentInMain(member, gateway)}
        onOpenAsTabInMain={() => onOpenAgentAsTabInMain(member, gateway)}
        onOpenInRail={() => onOpenAgentInRail(member, gateway)}
        currentJobRole={member.jobRole}
        onSetJobRole={
          handleSetJobRole
            ? (jobRoleId) => {
                void Promise.resolve(handleSetJobRole(jobRoleId)).catch(() => undefined);
              }
            : undefined
        }
        onRestart={
          canInvokeLifecycle && lifecycleAvail.canRestart && member
            ? () => restartConfirm.request(member)
            : undefined
        }
        onStop={
          canInvokeLifecycle && lifecycleAvail.canStop
            ? () => invokeLifecycleAction("stop")
            : undefined
        }
        onResume={
          canInvokeLifecycle && lifecycleAvail.canResume
            ? () => invokeLifecycleAction("resume")
            : undefined
        }
        currentRuntimeMode={currentRuntimeMode}
        onSwitchMode={
          allowRemoteOwner && currentRuntimeMode && ui.switchSessionMode
            ? invokeSwitchMode
            : undefined
        }
        onRename={remoteMember ? undefined : () => onRenameAgent(member)}
        onKill={allowRemoteOwner ? () => onKillAgent(member) : undefined}
        onDelete={allowRemoteOwner ? () => onDeleteAgent(member) : undefined}
      />
    ) : undefined;
  const jobRoleDropdownItem =
    handleSetJobRole && member && !cached ? (
      <>
        {menuItem ? <DropdownMenuSeparator /> : null}
        <AgentJobRoleDropdownSubmenu
          currentJobRole={member.jobRole}
          disabled={props.pending}
          onSetJobRole={(jobRoleId) => {
            void Promise.resolve(handleSetJobRole(jobRoleId)).catch(() => undefined);
          }}
        />
        {props.onRemove ? <DropdownMenuSeparator /> : null}
      </>
    ) : undefined;

  const liveSubagents =
    member && !cached && isLivePresence(member.presence)
      ? resolveAgentLiveSubagents({ runtime: exactRuntime ?? undefined, member })
      : [];
  const agentDetailsPeek: Omit<AgentDetailsPeekProps, "children" | "suppressOpen"> | undefined =
    member
      ? {
          member,
          runtime: exactRuntime,
          avatarSeed,
          gatewayUrl: gateway,
          offline: Boolean(cached),
          waitingOnYou,
          waitingRequests,
          compaction: !cached ? compaction : null,
          subagents: liveSubagents,
          isManager,
          ctx: peekCtx,
          sourceEpoch,
          onSetJobRole: handleSetJobRole,
        }
      : undefined;

  return (
    <LinkRow
      {...props}
      label={label}
      menuItem={menuItem}
      jobRoleMenuItem={jobRoleDropdownItem}
      contextMenu={contextMenu}
      onOpenTab={contextMenu && member ? () => onOpenAgentAsTabInMain(member, gateway) : undefined}
      agentDetailsPeek={agentDetailsPeek}
      relatedThreads={onThreads && member ? (
        <IconButton variant="ghost" size="icon-sm" title="Related threads" aria-label={`Threads with ${member.name}`}
          onClick={() => onThreads(member.name)}>
          <MessageSquare size={15} aria-hidden="true" />
        </IconButton>
      ) : null}
      jobRoleLabel={resolvedJobRole?.label ?? null}
      isManager={isManager}
      waitingRequests={waitingRequests}
    >
      {projectRole ? (
        <span className="nx-project-agent-summary">
          <ProjectAgentChip name={label} waiting={waitingOnYou} />
          <small className="nx-project-row-role">{projectRole}</small>
        </span>
      ) : (
        <>
          <span className="nx-agent-ident-wrap">
            <Identicon name={label} className="nx-project-avatar" />
            <NewsRings count={waitingOnYou ? 1 : 0}>{waitingOnYou && <span className="nx-agent-waiting-dot" aria-hidden="true" />}</NewsRings>
          </span>
          <span className="nx-project-link-name">{label}</span>
        </>
      )}
      {!cached && lifecycleDisplay ? (
        <span
          className={`nx-rail-lifecycle-badge nx-rail-lifecycle-badge--${lifecycleDisplay.tone}`}
          data-testid={`projects-fleet-lifecycle-${member?.agentId ?? link.target_id}`}
          title={lifecycleDisplay.detailLabel}
        >
          {lifecycleDisplay.shortLabel}
        </span>
      ) : !cached && lifecycleAvail.isOperatorStopped ? (
        <span
          className="nx-rail-lifecycle-badge nx-rail-lifecycle-badge--done"
          data-testid={`projects-fleet-lifecycle-${member?.agentId ?? link.target_id}`}
          title="Stopped by operator"
        >
          Stopped
        </span>
      ) : !cached && lifecycleError ? (
        <span
          className="nx-rail-lifecycle-badge nx-rail-lifecycle-badge--error"
          data-testid={`projects-fleet-lifecycle-${member?.agentId ?? link.target_id}`}
          role="alert"
          title={lifecycleError}
        >
          {lifecycleError}
        </span>
      ) : !cached && remoteNode && member && isUnreachablePresence(member.presence) ? (
        <span
          role="link"
          tabIndex={0}
          className="nx-project-unreachable nx-machine-link"
          data-testid={`projects-fleet-unreachable-${member.agentId ?? link.target_id}`}
          title={`Open ${remoteNode} in Settings`}
          onClick={(event) => {
            event.stopPropagation();
            openMachineInSettingsCommand(ui, remoteNode);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              event.stopPropagation();
              openMachineInSettingsCommand(ui, remoteNode);
            }
          }}
        >
          {remoteMachineUnreachableLabel(remoteNode)}
        </span>
      ) : signIn ? (
        <span
          className="nx-project-sign-in"
          data-testid={`projects-fleet-sign-in-${member?.agentId ?? link.target_id}`}
          title={`${SIGN_IN_REQUIRED_LABEL} — open its terminal to finish`}
          aria-hidden="true"
        >
          <SignInRequiredMark />
          <span>{SIGN_IN_REQUIRED_LABEL}</span>
        </span>
      ) : null}
      {isManager && !projectRole && <span className="nx-project-pm" title="Project manager · Default recipient for project task comments">PM</span>}
      {compacting && (
        <span
          className="nx-project-compacting"
          data-testid="projects-fleet-compacting"
          title={compactTitle}
        >
          <span className="nx-compact-spin-xs" aria-hidden="true" />
        </span>
      )}
      {usage && projectRole ? <TeamUsageCells usage={usage} name={label} /> : null}
      <UnreadMark mark={props.unread} />
      {waitingOnYou ? <AgentWaitingMark count={waitingRequests} /> :
        <span className="nx-project-presence" data-state={presence} aria-hidden="true" />}
    </LinkRow>
  );
}, areLinkedAgentRowPropsEqual);

type LinkedThreadRowProps = LinkRowProps & {
  channelMenuEnabled: boolean;
  onDeleteChannel: (link: ProjectIntegrationRuntimeLink, threadName: string, threadId: string) => void;
};

function areLinkedThreadRowPropsEqual(
  prev: LinkedThreadRowProps,
  next: LinkedThreadRowProps,
): boolean {
  return (
    prev.link === next.link &&
    sameLinkResolution(prev.resolution, next.resolution) &&
    sameFleetUnread(prev.unread, next.unread) &&
    prev.selected === next.selected &&
    prev.onSelect === next.onSelect &&
    prev.pending === next.pending &&
    prev.onRemove === next.onRemove &&
    prev.channelMenuEnabled === next.channelMenuEnabled &&
    prev.onDeleteChannel === next.onDeleteChannel
  );
}

const LinkedThreadRow = memo(function LinkedThreadRow({
  channelMenuEnabled,
  onDeleteChannel,
  ...props
}: LinkedThreadRowProps) {
  const { link, resolution } = props;
  const thread = resolution.state === "resolved" && resolution.kind === NEXUS_THREAD_LINK_KIND
    ? resolution.thread : null;
  const cached = resolution.state === "resolved" && resolution.cached;
  const stored = link.metadata?.label;
  const label = `#${thread?.name ?? (typeof stored === "string" && stored.trim() ? stored : link.target_id)}`;
  const durableThreadId = typeof thread?.threadId === "string" ? thread.threadId.trim() : "";
  const canDelete = Boolean(channelMenuEnabled && thread && !cached && durableThreadId);
  const handleDelete =
    canDelete && thread ? () => onDeleteChannel(link, thread.name, durableThreadId) : undefined;
  const contextMenu = handleDelete ? (
    <ContextMenuContent>
      <ContextMenuItem variant="destructive" disabled={props.pending} onSelect={handleDelete}>
        Delete channel…
      </ContextMenuItem>
    </ContextMenuContent>
  ) : undefined;
  const extraMenuItem = handleDelete ? (
    <>
      {props.onRemove && <DropdownMenuSeparator />}
      <DropdownMenuItem variant="destructive" disabled={props.pending} onSelect={handleDelete}>
        Delete channel…
      </DropdownMenuItem>
    </>
  ) : undefined;
  return (
    <LinkRow {...props} label={label} contextMenu={contextMenu} extraMenuItem={extraMenuItem}>
      <span className="nx-project-link-name">{label}</span>
      <UnreadMark mark={props.unread} />
      {thread && (
        <span className="nx-project-member-count" aria-hidden="true">
          <Users className="nx-project-glyph" />
          {thread.members.length}
        </span>
      )}
    </LinkRow>
  );
}, areLinkedThreadRowPropsEqual);

/** The row's unread mark: the words a screen reader hears, and the hover detail. */
function unreadWords(mark: RailUnreadMark | null): { name: string; detail: string } | null {
  if (!mark) return null;
  if (mark.kind === "count") {
    return { name: `${mark.count} unread`, detail: `${mark.count} unread ${mark.count === 1 ? "message" : "messages"} since you last looked` };
  }
  return {
    name: "unread",
    detail: mark.atLeast ? `At least ${mark.atLeast} unread messages since you last looked` : "New messages since you last looked",
  };
}

/** A small count pill or a dot; the row's accessible name carries the words. */
function UnreadMark({ mark }: { mark: RailUnreadMark | null }) {
  const words = unreadWords(mark);
  return (
    <NewsRings count={!mark ? 0 : mark.kind === "count" ? mark.count : mark.atLeast ?? 1}>
      {mark && words ? <span className="nx-project-unread" data-kind={mark.kind} aria-hidden="true" title={words.detail}>
        {mark.kind === "count" ? <bdi>{mark.count}</bdi> : null}
      </span> : null}
    </NewsRings>
  );
}

function LinkRow({ onOpenTab, link, resolution, unread, label, selected, onSelect, children, menuItem, jobRoleMenuItem, extraMenuItem, contextMenu, relatedThreads, agentDetailsPeek, jobRoleLabel, isManager, waitingRequests = 0, pending, onRemove }:
  LinkRowProps & {
    label: string;
    children: ReactNode;
    menuItem?: ReactNode;
    jobRoleMenuItem?: ReactNode;
    extraMenuItem?: ReactNode;
    relatedThreads?: ReactNode;
    contextMenu?: ReactNode;
    onOpenTab?: () => void;
    agentDetailsPeek?: Omit<AgentDetailsPeekProps, "children" | "suppressOpen">;
    jobRoleLabel?: string | null;
    isManager?: boolean;
    waitingRequests?: number;
  }
) {
  const [menuOpen, setMenuOpen] = useState(false);
  const phone = usePhoneLayout();
  const stateText = resolutionText(resolution);
  const peekScope = useContext(RowPeekScope);
  const external = link.source !== null && link.provider_id === null;
  const unreadText = unreadWords(unread);
  const waiting = waitingRequests > 0 ? `Waiting on you${waitingRequests > 1 ? ` (${waitingRequests})` : ""}` : null;
  const description = [jobRoleLabel, unreadText?.name, waiting?.toLowerCase() ?? stateText, isManager && "Project manager", external && "Linked outside this panel"]
    .filter(Boolean).join(", ");
  const hover = [jobRoleLabel, unreadText?.detail, waiting ?? stateText, isManager && "Project manager", external && "Linked outside this panel"]
    .filter(Boolean).join(", ");
  const title = link.kind === NEXUS_THREAD_LINK_KIND ? `${label}, ${hover}` : hover;
  const content = <>
    {children}
    <span className="nx-project-sr">{stateText}</span>
    {external && <span className="nx-project-sr">Linked outside this panel</span>}
  </>;
  const mainButton = (
    <button
      type="button" className="nx-project-link-main" aria-pressed={selected}
      aria-label={`${label}, ${description}`} title={agentDetailsPeek ? undefined : title}
      {...openButtonHandlers(() => onSelect(link.id), phone ? undefined : onOpenTab)}
    >
      {content}
    </button>
  );
  const wrapPeek = (trigger: ReactElement) => {
    if (agentDetailsPeek) {
      return (
        <AgentDetailsPeek {...agentDetailsPeek} suppressOpen={menuOpen}>
          {trigger}
        </AgentDetailsPeek>
      );
    }
    if (resolution.state === "resolved" && resolution.kind === NEXUS_THREAD_LINK_KIND) {
      return (
        <PeekFor scope={peekScope} channel={resolution.thread.name}>
          {trigger}
        </PeekFor>
      );
    }
    return trigger;
  };
  const resolvedControl = resolution.state === "resolved" ? (
    contextMenu ? (
      <ContextMenu onOpenChange={setMenuOpen}>
        {wrapPeek(<ContextMenuTrigger asChild>{mainButton}</ContextMenuTrigger>)}
        {contextMenu}
      </ContextMenu>
    ) : (
      wrapPeek(mainButton)
    )
  ) : (
    <div className="nx-project-link-main nx-project-link-unavailable" title={title}>{content}</div>
  );
  return (
    <li className="nx-project-link-row">
      {resolvedControl}
      {relatedThreads}
      {(menuItem || jobRoleMenuItem || onRemove) && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <IconButton variant="ghost" size="icon-xs" aria-label={`Actions for ${label}`} title={`Actions for ${label}`}>
              <Ellipsis aria-hidden="true" className="nx-project-glyph" />
            </IconButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {menuItem}
            {jobRoleMenuItem}
            {onRemove && (
              <DropdownMenuItem disabled={pending} onSelect={() => onRemove(link, label)}>Unlink</DropdownMenuItem>
            )}
            {extraMenuItem}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </li>
  );
}

function nexusSessionProvenance(
  members: readonly NexusMember[],
  sessionIds: readonly string[],
): ReadonlySet<string> {
  const requested = new Set(sessionIds);
  return new Set(
    members
      .map((member) => member.sessionId)
      .filter((sessionId) => requested.has(sessionId)),
  );
}

type PickerProps = {
  agentLaunch?: ProjectIntegrationRenderProps["agentLaunch"];
  actions: ProjectRuntimeLinkActions;
  linkedAgentIds: readonly string[];
  linkedThreadNames: readonly string[];
  pending: boolean;
  setPending(pending: boolean): void;
  setNotice(notice: Notice | null): void;
  snapshot: NexusSnapshot;
  ui: ProjectNexusUi;
};

/** The host's native agent sessions (never a Nexus link kind; the host writes them). */
const SESSION_CHOICE_KIND = "lens-session" as const;

type Choice = {
  targetId: string;
  label: string;
  linked: boolean;
  /** Other projects holding the same item (host-supplied, T-33). */
  alsoIn: readonly string[];
} & (
  | { kind: typeof NEXUS_AGENT_LINK_KIND; member: NexusMember }
  | { kind: typeof NEXUS_THREAD_LINK_KIND; channel: NexusThread }
  | { kind: typeof SESSION_CHOICE_KIND; session: ProjectLinkPickerSession }
);

function pickerChoices(
  { snapshot, linkedAgentIds, linkedThreadNames }: PickerProps,
  host: ProjectLinkPickerHost | null,
): Choice[] {
  const members = new Map<string, NexusMember>();
  const counts = new Map<string, number>();
  for (const member of visibleMembers(snapshot.members)) {
    if (isRemoteMember(member)) continue;
    const id = member.agentId;
    if (typeof id !== "string" || !id.trim() || members.has(id)) continue;
    members.set(id, member);
    counts.set(member.name, (counts.get(member.name) ?? 0) + 1);
  }
  const channels = new Map<string, NexusThread>();
  for (const channel of snapshot.threads) {
    if (typeof channel.name === "string" && channel.name.trim()) channels.set(channel.name, channel);
  }
  const byName = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: "base" });
  const agents = new Set(linkedAgentIds);
  const threads = new Set(linkedThreadNames);
  const source = snapshot.status?.connected ? (snapshot.status.gatewayUrl ?? null) : null;
  const alsoIn = (kind: string, targetId: string) => host?.alsoIn(kind, source, targetId) ?? [];
  return [
    ...[...members].sort(([, a], [, b]) => byName(a.name, b.name)).map(([targetId, member]): Choice => ({
      kind: NEXUS_AGENT_LINK_KIND, targetId, member, linked: agents.has(targetId),
      label: counts.get(member.name)! > 1 ? `${member.name} (${targetId})` : member.name,
      alsoIn: alsoIn(NEXUS_AGENT_LINK_KIND, targetId),
    })),
    ...[...channels].sort(([a], [b]) => byName(a, b)).map(([targetId, channel]): Choice => ({
      kind: NEXUS_THREAD_LINK_KIND, targetId, channel, linked: threads.has(targetId), label: `#${targetId}`,
      alsoIn: alsoIn(NEXUS_THREAD_LINK_KIND, targetId),
    })),
    ...(host?.sessions ?? []).map((session): Choice => ({
      kind: SESSION_CHOICE_KIND, targetId: session.id, session, linked: session.linked, label: session.title,
      alsoIn: session.alsoIn,
    })),
  ];
}

/** With the host's sessions the chooser also links an agent session. */
function pickerLabel(host: ProjectLinkPickerHost | null) {
  return host ? "Link an agent, channel or session" : "Link an agent or channel";
}

/** The chooser keeps this gap from the window's edges (Radix collision padding). */
const PICKER_EDGE = 8;
/**
 * Its top edge also stays below the window's 32 px title bar, so even a
 * window too short to hold it beside the + never puts it over the title bar.
 */
const PICKER_PADDING = { top: 32 + PICKER_EDGE, right: PICKER_EDGE, bottom: PICKER_EDGE, left: PICKER_EDGE };
/** Below this much room under the +, the chooser keeps its height and moves up instead. */
const PICKER_MIN_ROOM = 240;

/**
 * The room from the +'s top to the window's bottom padding, for the chooser
 * opened beside it (top aligned): its list scrolls within it. Null when that
 * is too little to use: Radix then moves the chooser up, still inside the window.
 */
function pickerRoom(trigger: HTMLElement | null): number | null {
  if (!trigger || typeof window === "undefined") return null;
  const room = Math.floor(window.innerHeight - trigger.getBoundingClientRect().top - PICKER_EDGE);
  return room >= PICKER_MIN_ROOM ? room : null;
}

function ProjectNexusLinkPicker(props: PickerProps) {
  const { actions, pending, setPending, setNotice, snapshot, ui } = props;
  const host = useProjectLinkPickerHost();
  const triggerLabel = props.agentLaunch ? "Link existing" : pickerLabel(host);
  const [openedSource, setOpenedSource] = useState<string | null>(null);
  const { status } = snapshot;
  const source = status?.connected ? status.gatewayUrl : null;
  const sourceProblem = gatewaySourceProblem(source);
  const reason = !status ? "Checking the Nexus Gateway…"
    : !status.connected ? "Connect to a Nexus Gateway to link agents or channels."
    : sourceProblem ? `This Gateway address can't be saved as a link source: ${sourceProblem}.`
    : null;
  const open = openedSource !== null && openedSource === source && !reason;
  const request = props.agentLaunch?.request;
  const handled = useRef<string | null>(null);
  useEffect(() => {
    if (request?.action !== "link" || handled.current === request.id || !status || pending) return;
    handled.current = request.id;
    if (reason) setNotice({ tone: "alert", text: reason });
    else setOpenedSource(source ?? null);
    props.agentLaunch?.onConsumed?.(request.id);
  }, [props.agentLaunch, request, status, reason, source, pending, setNotice]);
  const reasonId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  // Measured when the + is pressed: the room below it at that moment.
  const [room, setRoom] = useState<number | null>(null);

  useEffect(() => {
    if (!open) setOpenedSource(null);
  }, [open]);

  async function linkSession(choice: Extract<Choice, { kind: typeof SESSION_CHOICE_KIND }>) {
    if (!host || pending || choice.linked || !open) return;
    setOpenedSource(null);
    setPending(true);
    setNotice(null);
    try {
      const result = await host.linkSession(choice.targetId);
      setNotice({ tone: result.ok ? "status" : "alert", text: result.text });
    } catch {
      setNotice({ tone: "alert", text: "Outcome unknown, not retried." });
    } finally {
      setPending(false);
    }
  }

  async function link(choice: Choice) {
    if (choice.kind === SESSION_CHOICE_KIND) return linkSession(choice);
    if (pending || choice.linked || !open) return;
    setOpenedSource(null);
    const current = ui.store.getSnapshot();
    const currentSource = current.status?.connected ? current.status.gatewayUrl : null;
    const problem = gatewaySourceProblem(currentSource);
    if (typeof currentSource !== "string" || problem) {
      setNotice({ tone: "alert", text: `This Gateway address can't be saved as a link source: ${problem ?? "Nexus is not connected"}.` });
      return;
    }
    if (ui.store.replacingPublishedAuthority || currentSource !== openedSource ||
        current.sourceEpoch !== snapshot.sourceEpoch || current.status?.sourceGeneration !== status?.sourceGeneration) {
      setNotice({ tone: "alert", text: "The Gateway changed; nothing was saved." });
      return;
    }
    const agent = choice.kind === NEXUS_AGENT_LINK_KIND;
    const noun = agent ? "agent" : "channel";
    const item = agent
      ? isRosterCurrentForAuthority(current) && visibleMembers(current.members).find(member =>
          member.agentId === choice.targetId && !isRemoteMember(member))
      : isThreadsCurrentForAuthority(current) && current.threads.find(channel =>
          channel.name === choice.targetId && channel.threadId === choice.channel.threadId);
    if (!item) {
      setNotice({ tone: "alert", text: `That ${noun} is no longer on this Gateway; nothing was saved.` });
      return;
    }
    setPending(true);
    setNotice(null);
    const label = agent ? item.name : `#${item.name}`;
    try {
      const result = await actions.add({
        kind: choice.kind, source: currentSource, targetId: choice.targetId, metadata: { label: item.name },
      });
      setNotice(result.status === "committed"
        ? { tone: "status", text: `Linked ${label}.` }
        : refusalNotice(result, "add", label, noun));
    } catch {
      setNotice({ tone: "alert", text: "Outcome unknown, not retried." });
    } finally {
      setPending(false);
    }
  }

  return (
    <Popover open={open} onOpenChange={next => {
      if (next) setRoom(pickerRoom(trigger.current));
      setOpenedSource(next && !reason && !pending ? source ?? null : null);
    }}>
      <span title={reason ?? triggerLabel}>
        <PopoverTrigger asChild>
          <Button ref={trigger} size={props.agentLaunch ? "sm" : "icon-xs"} variant="ghost"
            aria-label={triggerLabel} aria-describedby={reason ? reasonId : undefined}
            disabled={Boolean(reason)} aria-disabled={Boolean(reason) || pending} title={reason ?? triggerLabel}>
            <Plus className="nx-project-glyph" aria-hidden="true" />
            {props.agentLaunch && "Link existing"}
          </Button>
        </PopoverTrigger>
        {reason && <span id={reasonId} className="nx-project-sr">{reason}</span>}
      </span>
      {open && (
        // Beside the +, its top level with the button's: "end" put
        // its bottom there, and a chooser taller than the room above was then
        // pushed to the window's top padding, far from the button.
        <PopoverContent side="right" align="start" collisionPadding={PICKER_PADDING} className="nx-project-picker"
          aria-label={triggerLabel}
          style={room === null ? undefined : ({ "--nx-picker-room": `${room}px` } as CSSProperties)}>
          <PickerList choices={pickerChoices(props, host)} sessions={Boolean(host)} onChoose={choice => void link(choice)} />
          {host && <div className="nx-project-empty nx-project-picker-foot">{LINK_PICKER_FOOT}</div>}
        </PopoverContent>
      )}
    </Popover>
  );
}

function choiceKey(choice: Choice) {
  return `${choice.kind}:${choice.targetId}`;
}

const NEXUS_PICKER_SECTIONS = [
  { kind: NEXUS_AGENT_LINK_KIND, name: "Agents" },
  { kind: NEXUS_THREAD_LINK_KIND, name: "Channels" },
] as const;
const SESSION_PICKER_SECTION = { kind: SESSION_CHOICE_KIND, name: "Sessions" } as const;
type FoldedSections = Partial<Record<Choice["kind"], boolean>>;
const foldPreference = "lens.nexus.project-link-picker.folded";

function readFoldedSections(): FoldedSections {
  try {
    const saved = JSON.parse(localStorage.getItem(foldPreference) ?? "{}");
    return {
      [NEXUS_AGENT_LINK_KIND]: saved?.[NEXUS_AGENT_LINK_KIND] === true,
      [NEXUS_THREAD_LINK_KIND]: saved?.[NEXUS_THREAD_LINK_KIND] === true,
      [SESSION_CHOICE_KIND]: saved?.[SESSION_CHOICE_KIND] === true,
    };
  } catch {
    return {};
  }
}

function choiceDescription(choice: Choice): string {
  const base = choice.kind === NEXUS_AGENT_LINK_KIND ? presenceWord(choice.member.presence)
    : choice.kind === NEXUS_THREAD_LINK_KIND
      ? `${choice.channel.members.length} ${choice.channel.members.length === 1 ? "member" : "members"}`
      : choice.linked && choice.session.linkedLabel ? choice.session.linkedLabel : `Lens session, ${choice.session.detail}`;
  const also = alsoInText(choice.alsoIn);
  return also ? `${base}, ${also}` : base;
}

function PickerList({ choices, sessions = false, onChoose }: { choices: Choice[]; sessions?: boolean; onChoose(choice: Choice): void }) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const activeOption = useRef<HTMLButtonElement>(null);
  const pickerSections = sessions ? [...NEXUS_PICKER_SECTIONS, SESSION_PICKER_SECTION] : NEXUS_PICKER_SECTIONS;
  const [folded, setFolded] = useState<FoldedSections>(readFoldedSections);
  const [searchFolded, setSearchFolded] = useState<FoldedSections>({});
  const [query, setQuery] = useState("");
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const needle = query.trim().toLocaleLowerCase();
  const collapsed = needle ? searchFolded : folded;
  const matches = choices.filter(choice => choice.label.toLocaleLowerCase().includes(needle));
  const enabled = matches.filter(choice => !choice.linked && !collapsed[choice.kind]);
  const active = enabled.find(choice => choiceKey(choice) === activeKey) ?? (needle ? enabled[0] : undefined);
  const activeId = active ? `${id}-option-${matches.indexOf(active)}` : undefined;
  const searchLabel = sessions ? "Search agents, channels and sessions" : "Search agents and channels";

  useEffect(() => {
    const option = activeOption.current;
    const scroller = option?.parentElement;
    if (!option || !scroller) return;
    const row = option.getBoundingClientRect();
    const bounds = scroller.getBoundingClientRect();
    if (row.bottom > bounds.bottom) scroller.scrollTop += row.bottom - bounds.bottom;
    else if (row.top < bounds.top) scroller.scrollTop += row.top - bounds.top;
  }, [activeId, active]);

  function setSectionFolded(kind: Choice["kind"], next: boolean) {
    const updated = { ...collapsed, [kind]: next };
    if (needle) {
      setSearchFolded(updated);
    } else {
      setFolded(updated);
      try { localStorage.setItem(foldPreference, JSON.stringify(updated)); } catch { /* The picker still works in memory. */ }
    }
  }

  function onKeyDown(event: KeyboardEvent, headerKind?: Choice["kind"]) {
    if (event.nativeEvent.isComposing) return;
    if (headerKind && ["ArrowLeft", "ArrowRight", "Enter"].includes(event.key)) {
      event.preventDefault();
      setSectionFolded(headerKind, event.key === "Enter" ? !collapsed[headerKind] : event.key === "ArrowLeft");
      return;
    }
    if (!enabled.length) return;
    if (event.key === "Enter") {
      event.preventDefault();
      onChoose(active ?? enabled[0]!);
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const down = event.key === "ArrowDown";
      let next = down ? 0 : enabled.length - 1;
      if (headerKind) {
        const order = pickerSections.map(section => section.kind as Choice["kind"]);
        const earlier = new Set(order.slice(0, order.indexOf(headerKind)));
        const before = enabled.filter(choice => earlier.has(choice.kind)).length;
        next = down ? before : before - 1;
      } else if (active) {
        next = enabled.indexOf(active) + (down ? 1 : -1);
      }
      setActiveKey(choiceKey(enabled[(next + enabled.length) % enabled.length]!));
      input.current?.focus({ preventScroll: true });
    }
  }

  return (
    <>
      <Input ref={input} type="search" role="combobox" aria-label={searchLabel}
        placeholder={searchLabel} className="nx-project-picker-search" aria-autocomplete="list"
        aria-controls={pickerSections.map(({ kind }) => `${id}-${kind}`).join(" ")}
        aria-expanded="true" aria-activedescendant={activeId} value={query}
        onChange={event => { setQuery(event.target.value); setActiveKey(null); setSearchFolded({}); }}
        onKeyDown={event => onKeyDown(event)} />
      <div className="nx-project-picker-list">
        {pickerSections.map(({ kind, name }) => {
          const rows = matches.filter(choice => choice.kind === kind);
          const expanded = !collapsed[kind];
          const rowsId = `${id}-${kind}`;
          return (
            <div key={kind} role="group" aria-label={name} className="nx-project-picker-group">
              <Button variant="ghost" size="xs" className="nx-project-picker-header nx-project-section-title"
                aria-expanded={expanded} aria-controls={rowsId} onClick={() => setSectionFolded(kind, expanded)}
                onKeyDown={event => onKeyDown(event, kind)}>
                <ChevronDown className="nx-project-glyph nx-signal-caret" data-open={expanded} aria-hidden="true" />
                {name} <span data-count="">{rows.length}</span>
              </Button>
              <div id={rowsId} role="listbox" aria-label={name} className="nx-project-picker-rows" hidden={!expanded}>
                {rows.map(choice => {
                  const isActive = choice === active;
                  const description = choiceDescription(choice);
                  const hint = choice.linked
                    ? (choice.kind === SESSION_CHOICE_KIND ? choice.session.linkedLabel ?? "Linked" : null)
                    : alsoInText(choice.alsoIn) || null;
                  return (
                    <button type="button" role="option" key={choice.targetId}
                      id={isActive ? activeId : undefined} ref={isActive ? activeOption : undefined}
                      aria-label={choice.label} aria-description={description} title={`${choice.label}, ${description}`}
                      className="nx-project-picker-option" data-active={isActive} aria-selected={choice.linked}
                      disabled={choice.linked} aria-disabled={choice.linked} tabIndex={-1}
                      data-also-in={choice.alsoIn.length ? choice.alsoIn.join(", ") : undefined}
                      onMouseDown={event => event.preventDefault()} onClick={() => onChoose(choice)}>
                      {choice.kind === NEXUS_AGENT_LINK_KIND
                        ? <Identicon name={choice.member.name} className="nx-project-avatar" />
                        : choice.kind === NEXUS_THREAD_LINK_KIND
                          ? <MessageSquare aria-hidden="true" className="nx-project-glyph" />
                          : <span className="nx-project-session-ring" data-running={choice.session.running} aria-hidden="true" />}
                      <span className="nx-project-link-name">
                        {choice.kind === NEXUS_THREAD_LINK_KIND ? choice.channel.name : choice.label}
                      </span>
                      {hint && <span className="nx-project-picker-hint" aria-hidden="true">{hint}</span>}
                      {choice.kind === NEXUS_AGENT_LINK_KIND
                        ? <span className="nx-project-presence" data-state={presenceDotState(choice.member.presence)} aria-hidden="true" />
                        : choice.kind === NEXUS_THREAD_LINK_KIND
                          ? <span className="nx-project-member-count" aria-hidden="true"><Users className="nx-project-glyph" />{choice.channel.members.length}</span>
                          : null}
                      {choice.linked && <Check className="nx-project-glyph" aria-hidden="true" />}
                    </button>
                  );
                })}
                {rows.length === 0 && <div className="nx-project-empty">{needle ? "No matches" : `No ${name.toLowerCase()}`}</div>}
              </div>
            </div>
          );
        })}
      </div>
    </>
  );
}
