// The Nexus rail section — flat sections (Channels · Agents) filling the ⬡
// domain panel of the collapsible-spine rail (Owner 2026-07-05). The spine icon
// IS the "Nexus" grouping, so the old chevron folds are gone: both sections
// are always open and scroll INDEPENDENTLY (threads and agents get their own
// scrollbar), splitting the full panel height. Until canonical project runtime
// links are passed into this rail contribution, channels stay in the truthful
// global group. Each Agent row opens the agent's SESSION (the operator's direct
// line; there are no DMs).
import type { RailRenderProps } from "@lens/plugin";
import { resolveJobRole, useJobRoles } from "@/stores/workbench/appChrome/jobRolesSettings";
import { usePhoneLayout, usePhonePeekGesture } from "@/ui/design/utils/phonePeek";
import { requestAgentSheet } from "../agentSheetIntent";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEventHandler,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { ChevronDown, ChevronRight, Funnel, Mail, MoreHorizontal } from "lucide-react";
import {
  ContextMenu,
  ContextMenuTrigger,
} from "@/ui/design/primitives/overlays";
import type { RailConversation, RailUnreadMark } from "../railUnread";
import {
  AgentContextMenuContent,
  AgentLifecycleDialog,
  agentMenuAuthorityKey,
  canDispatchAgentMenuAction,
  isRenamingMember,
  resolveCurrentAgentOpenAuthority,
  useAgentMenuActions,
  type AgentRenameState,
} from "./AgentContextMenu";
import { AgentDetailsPeek } from "./AgentDetailsPeek";
import { NewAgentModal } from "./NewAgentModal";
import { formatNewChannelError, NewChannelModal } from "./NewChannelModal";
import { useNexusAgentEntry, useNexusFleetSnapshot } from "../hooks";
import {
  isOwnerPeerLink,
  peerLinksLookupScopeKey,
  usePeerLinkLookup,
} from "../linksApi";
import { avatarForMember, isRosterCurrentForAuthority, type NexusStore } from "../store";
import { PeekFor } from "@/ui/features/references/chips/kindChips";
import type { ReferenceScope as ReferenceScopeValue } from "@/ui/features/references/references";
import type { NexusUi } from "../runtime";
import {
  DEFAULT_AGENT_RAIL_FILTER,
  agentActivityLine,
  filterAndSortMembers,
  groupUnlinkedThreads,
  isLivePresence,
  isRemoteMember,
  isUnreachablePresence,
  memberShortName,
  remoteNodeOf,
  resolveAgentLiveSubagents,
  visibleMembers,
  type AgentRailFilter,
  type NexusMember,
  type NexusRuntime,
  type NexusSubagent,
} from "../model";
import {
  agentLifecycleTargetKey,
  exactRuntimeForAgentLifecycle,
  formatAgentLifecycleStatus,
  resolveAgentLifecycleAvailability,
  type AgentLifecycleDisplay,
  type AgentLifecycleOperation,
} from "../agentLifecycle";
import { SubagentListPopover } from "@/ui/features/subagents";
import {
  REMOTE_RAIL_KEY,
  canHideRemoteNode,
  groupRailMembers,
  hideRemoteAgent,
  readRemoteRailPrefs,
  remoteAgentRailKey,
  remoteGroupLabel,
  remoteRailNode,
  remoteRailView,
  setRemoteGroupOpen,
  setRemoteHideAll,
  setRemoteNodeHidden,
  showRemoteAgent,
  type RemoteRailPrefs,
  type RemoteRailView,
} from "../railRemoteGroups";
import { Identicon } from "../identicon";
import { classifyRuntimeTransport } from "../sessionRuntimeMode";
import { AgentWaitingMark, Presence, RemoteMachineMark } from "../shared";
import { agentAttentionEndpoint, laneWaitingCount, subscribeLaneAttention, useLaneWaitingCount } from "../laneAttention";
import {
  countWaitingMessagesDuringCompaction,
  type NexusCompactionEpisode,
  type NexusSessionStreamState,
} from "../sessionStreamStore";
import {
  compactingTooltip,
  findExactRuntimeForMember,
  isRuntimeCompactionLive,
  waitingMessagesTooltip,
} from "./CompactingStrip";

const NOOP_SUBSCRIBE = () => () => {};

const FILTER_KEY = "rail.agentFilter";
type ChannelMenu = {
  name: string;
  x: number;
  y: number;
  triggerEl?: HTMLElement | null;
} | null;
type FilterMenu = {
  x: number;
  y: number;
  /** The proved roster source the menu opened on (null: unproved roster):
   *  its restore items act only while that source is live. */
  authority: string | null;
  gateway: string | null;
} | null;
type GroupMenu = {
  node: string;
  /** The proved roster source the menu opened on (null: unproved roster). */
  authority: string | null;
  /** That source's Gateway, the bucket a node hide is written to. */
  gateway: string | null;
  x: number;
  y: number;
  triggerEl?: HTMLElement | null;
} | null;
type RenameState = {
  name: string;
  value: string;
  busy: boolean;
  fieldError: string | null;
  formError: string | null;
} | null;
type DeleteState = {
  name: string;
  busy: boolean;
  error: string | null;
} | null;

const EMPTY_LIFECYCLE_OPS: ReadonlyMap<string, AgentLifecycleOperation> =
  new Map();
const NOOP_LIFECYCLE_SUB = () => () => {};
const EMPTY_SUBAGENTS: readonly NexusSubagent[] = [];

type LaneActivityEvidence = {
  turnActive: boolean;
  verifiedIdle: boolean;
};

function laneActivityEvidence(
  laneStream: NexusSessionStreamState | null | undefined,
  member: Pick<NexusMember, "sessionId">,
  observedBaseline: number | null = 0,
): LaneActivityEvidence {
  if (observedBaseline === null || !laneStream) {
    return { turnActive: false, verifiedIdle: false };
  }
  const streamActivityRev = laneStream.activityRevision ?? laneStream.revision;
  if (!(streamActivityRev > observedBaseline)) {
    return { turnActive: false, verifiedIdle: false };
  }
  const laneSessionId = laneStream.runtimeSessionId?.trim() || "";
  const memberSessionId = member.sessionId?.trim() || "";
  if (!laneSessionId || (memberSessionId && laneSessionId !== memberSessionId)) {
    return { turnActive: false, verifiedIdle: false };
  }
  const observation = laneStream.observation;
  if (observation) {
    if (memberSessionId && observation.sessionId !== memberSessionId) {
      return { turnActive: false, verifiedIdle: false };
    }
    if (observation.state === "verifiedIdle") {
      return { turnActive: false, verifiedIdle: true };
    }
    if (observation.state === "nativeOpen") {
      return { turnActive: true, verifiedIdle: false };
    }
    // observation.state is "unknown" or "unavailable": observation retired; never trust cached turnActive.
    return { turnActive: false, verifiedIdle: false };
  }
  return {
    turnActive: Boolean(laneStream.turnActive),
    verifiedIdle: false,
  };
}

const WORKSPACE_LIMIT = 4;

export function makeRailSection(ui: NexusUi) {
  return function NexusRailSection({ params }: RailRenderProps = {}) {
    // The full Nexus panel and each Workspace section share the exact same
    // rows, authority checks, peeks and open actions. Only the shell changes.
    const showAgents = params?.workspaceSection !== "channels";
    const showChannels = params?.workspaceSection !== "agents";
    const compact = !showAgents || !showChannels;
    const [expanded, setExpanded] = useState(false);
    const limit = compact && !expanded ? WORKSPACE_LIMIT : undefined;
    const [filter, setFilter] = useState<AgentRailFilter>(() => ({
      ...DEFAULT_AGENT_RAIL_FILTER,
      ...ui.ctx.storage.get<Partial<AgentRailFilter>>(FILTER_KEY, {}),
    }));
    // T-1154/T-1159: Unless filtering by online presence, subscribe only to
    // structural fleet changes here; each AgentRow subscribes to its own agent
    // so a status update redraws only the single row that changed.
    const snapshot = useNexusFleetSnapshot(ui.store, !showAgents || filter.presence !== "online");
    const offline = Boolean(snapshot.gatewayOffline);
    const previewGateway = ui.store.phoneRosterPreviewGateway;
    const compactionSubscribe = ui.sessionStream?.subscribeCompactionState;
    const getCompactionRevision = ui.sessionStream?.getCompactionLiveRevision;
    const fallbackSubscribe = ui.sessionStream?.subscribe ?? NOOP_SUBSCRIBE;
    const streamVersionRef = useRef(0);
    useSyncExternalStore(
      useCallback(
        (onStoreChange: () => void) =>
          !showAgents ? NOOP_SUBSCRIBE() : compactionSubscribe
            ? compactionSubscribe(onStoreChange)
            : fallbackSubscribe(() => {
                streamVersionRef.current += 1;
                onStoreChange();
              }),
        [showAgents, compactionSubscribe, fallbackSubscribe],
      ),
      () =>
        getCompactionRevision
          ? getCompactionRevision()
          : streamVersionRef.current,
      () => 0,
    );
    const subscribeObservedLanes = useCallback(
      (onStoreChange: () => void) =>
        typeof ui.subscribeObservedLanes === "function"
          ? ui.subscribeObservedLanes(onStoreChange)
          : NOOP_SUBSCRIBE(),
      [ui],
    );
    const getObservedLanesRevision = useCallback(
      () =>
        typeof ui.getObservedLanesRevision === "function"
          ? ui.getObservedLanesRevision()
          : 0,
      [ui],
    );
    useSyncExternalStore(
      showAgents ? subscribeObservedLanes : NOOP_SUBSCRIBE,
      getObservedLanesRevision,
      () => 0,
    );
    const lifecycleOps = useSyncExternalStore(
      (showAgents && ui.subscribeAgentLifecycle) || NOOP_LIFECYCLE_SUB,
      ui.getAgentLifecycleSnapshot ?? (() => EMPTY_LIFECYCLE_OPS),
      () => EMPTY_LIFECYCLE_OPS,
    );
    // Rows peek at their agent or channel on the connected Gateway (Owner: every chip peeks).
    const peekGateway = snapshot.status?.connected === true ? snapshot.status.gatewayUrl ?? null : null;
    const peekScope = useMemo<ReferenceScopeValue | null>(() => (peekGateway ? { gateway: peekGateway } : null), [peekGateway]);
    const [modalOpen, setModalOpen] = useState(false);
    const [launchOpen, setLaunchOpen] = useState(false);
    const [filterMenu, setFilterMenu] = useState<FilterMenu>(null);
    const filterButtonRef = useRef<HTMLButtonElement | null>(null);
    const [groupMenu, setGroupMenu] = useState<GroupMenu>(null);
    const [channelMenu, setChannelMenu] = useState<ChannelMenu>(null);
    const channelMenuRef = useRef<ChannelMenu>(null);
    channelMenuRef.current = channelMenu;
    const dismissChannelMenu = useCallback((restoreFocus: boolean) => {
      const triggerEl = channelMenuRef.current?.triggerEl ?? null;
      setChannelMenu(null);
      if (restoreFocus && triggerEl && triggerEl.isConnected) {
        triggerEl.focus();
      }
    }, []);
    const [, setArchiveRevision] = useState(0);
    const [editingChannel, setEditingChannel] = useState<string | null>(null);
    const [renaming, setRenaming] = useState<RenameState>(null);
    const [deleting, setDeleting] = useState<DeleteState>(null);
    const renameDone = useRef(false);
    const rosterCurrent = isRosterCurrentForAuthority(snapshot);
    const agentActionsDisabled = offline || !rosterCurrent;
    const agentMenuSourceKey = agentActionsDisabled
      ? null
      : agentMenuAuthorityKey(snapshot);
    const capturedSourceEpoch = snapshot.sourceEpoch ?? 0;
    const capturedSourceGeneration =
      snapshot.status?.sourceGeneration?.trim() || null;
    const agentMenu = useAgentMenuActions(
      ui,
      agentActionsDisabled,
      agentMenuSourceKey,
      () =>
        canDispatchAgentMenuAction(ui.store.getSnapshot(), {
          gatewayUrl: peekGateway,
          sourceEpoch: capturedSourceEpoch,
          sourceGeneration: capturedSourceGeneration,
        }),
    );
    // T-960: remote groups, their open state and what is hidden from the
    // rail live with the filter in plugin storage, so they survive restarts.
    const [remotePrefs, setRemotePrefs] = useState<RemoteRailPrefs>(() =>
      readRemoteRailPrefs(ui.ctx.storage.get<unknown>(REMOTE_RAIL_KEY, null)),
    );
    const updateRemotePrefs = (change: (prev: RemoteRailPrefs) => RemoteRailPrefs) => {
      setRemotePrefs((prev) => {
        const next = change(prev);
        void ui.ctx.storage.set(REMOTE_RAIL_KEY, next);
        return next;
      });
    };
    // Node and agent choices are written only for a PROVED roster: the
    // connected Gateway's current members read (same source epoch, roster
    // epoch and generation as when the control was drawn or the menu opened).
    // Retained rows from another source never bind a hide to the new Gateway.
    const rosterAuthority = agentMenuAuthorityKey(snapshot, { requireGateway: true });
    const rosterGateway = rosterAuthority
      ? snapshot.status?.gatewayUrl?.trim() || null
      : null;
    const writeForRoster = (
      authority: string | null,
      gateway: string | null,
      change: (prev: RemoteRailPrefs, gateway: string) => RemoteRailPrefs,
      admit: (live: ReturnType<typeof ui.store.getSnapshot>) => boolean = () => true,
    ): boolean => {
      if (!authority || !gateway) return false;
      const live = ui.store.getSnapshot();
      if (agentMenuAuthorityKey(live, { requireGateway: true }) !== authority) return false;
      if (!admit(live)) return false;
      updateRemotePrefs((prev) => change(prev, gateway));
      return true;
    };
    // While the roster is unproved, open groups are this view's own.
    const [unprovedOpenNodes, setUnprovedOpenNodes] = useState<readonly string[]>([]);
    useEffect(() => {
      if (!snapshot.status && !ui.store.getSnapshot().loading) void ui.store.refresh();
    }, []);

    useEffect(() => {
      if (!offline) return;
      setModalOpen(false);
      setLaunchOpen(false);
      setChannelMenu(null);
      setGroupMenu(null);
      setEditingChannel(null);
      setRenaming(null);
      setDeleting(null);
    }, [offline]);

    useEffect(() => {
      if (showChannels) return ui.onArchiveChange(() => setArchiveRevision((value) => value + 1));
    }, [showChannels, ui]);

    useEffect(() => {
      const closeMenus = (event: MouseEvent) => {
        const target = event.target;
        if (
          target instanceof Element &&
          target.closest(".nx-menu, .nx-agentfilter-btn, .nx-chan-row, .nx-rail-remote-kebab")
        ) {
          return;
        }
        setChannelMenu(null);
        setFilterMenu(null);
        setGroupMenu(null);
      };
      const closeOnEscape = (event: KeyboardEvent) => {
        if (event.key === "Escape") {
          if (channelMenuRef.current) {
            dismissChannelMenu(true);
          }
          setFilterMenu(null);
          setGroupMenu(null);
        }
      };
      document.addEventListener("mousedown", closeMenus);
      document.addEventListener("keydown", closeOnEscape);
      return () => {
        document.removeEventListener("mousedown", closeMenus);
        document.removeEventListener("keydown", closeOnEscape);
      };
    }, []);

    const updateFilter = (patch: Partial<AgentRailFilter>) => {
      setFilter((prev) => {
        const next = { ...prev, ...patch };
        void ui.ctx.storage.set(FILTER_KEY, next);
        return next;
      });
    };
    const commitRename = async () => {
      if (offline || !renaming || renaming.busy || renameDone.current) return;
      renameDone.current = true;
      const next = renaming.value.trim().replace(/^#+\s*/, "") || renaming.name;
      if (next === renaming.name) {
        setRenaming(null);
        return;
      }
      setRenaming({
        ...renaming,
        value: next,
        busy: true,
        fieldError: null,
        formError: null,
      });
      try {
        const renamed = await ui.renameThread(renaming.name, next);
        if (renamed) setRenaming(null);
      } catch (error) {
        renameDone.current = false;
        const formatted = formatNewChannelError(error, next);
        setRenaming({
          ...renaming,
          value: next,
          busy: false,
          fieldError: formatted.fieldError,
          formError: formatted.fieldError
            ? null
            : (formatted.formError ?? "Could not rename channel."),
        });
      }
    };

    const members = visibleMembers(snapshot.members);
    const filteredMembers = showAgents ? filterAndSortMembers(snapshot.members, filter) : [];
    // Node and agent hides belong to the Gateway whose PROVED roster this is;
    // unproved (retained or stale) rows get only the global hide-all.
    const remoteView: RemoteRailView = rosterGateway
      ? remoteRailView(remotePrefs, rosterGateway)
      : { ...remoteRailView(remotePrefs, null), openNodes: unprovedOpenNodes };
    // A group menu belongs to the roster source it opened on: retire it the
    // moment that source is no longer the live one.
    const liveGroupMenu =
      groupMenu && groupMenu.authority === rosterAuthority ? groupMenu : null;
    useEffect(() => {
      if (groupMenu && groupMenu.authority !== rosterAuthority) setGroupMenu(null);
    }, [groupMenu, rosterAuthority]);
    // The Filter menu's restore list belongs to its source too: on any change
    // it closes (focus back on Filter), never retargeting a focused "Show …".
    const liveFilterMenu =
      filterMenu && filterMenu.authority === rosterAuthority ? filterMenu : null;
    useEffect(() => {
      if (!filterMenu || filterMenu.authority === rosterAuthority) return;
      setFilterMenu(null);
      const active = document.activeElement;
      if (!active || active === document.body || !active.isConnected) {
        filterButtonRef.current?.focus();
      }
    }, [filterMenu, rosterAuthority]);
    const railGroups = groupRailMembers(filteredMembers, remoteView);
    const hasRemoteMembers = members.some((member) => remoteRailNode(member) !== null);
    const getWaitingRequestsSnapshot = useCallback(
      () =>
        offline
          ? 0
          : members.reduce(
              (count, member) =>
                count + laneWaitingCount(agentAttentionEndpoint(peekGateway, member)),
              0,
            ),
      [members, offline, peekGateway],
    );
    const waitingRequests = useSyncExternalStore(
      compact ? NOOP_SUBSCRIBE : subscribeLaneAttention,
      getWaitingRequestsSnapshot,
      () => 0,
    );
    const archivedThreadNames = showChannels ? ui.archivedThreadNames() : null;
    const visibleThreads = archivedThreadNames
      ? snapshot.threads.filter((thread) => !archivedThreadNames.has(thread.name))
      : [];
    const groups = groupUnlinkedThreads(visibleThreads.slice(0, limit));
    const trackedMembers = showAgents ? members : [];

    // Wire durable rail unread marks (B-027 / B-039) into the global rail.
    const unreadTracker = ui.unread ?? null;
    useSyncExternalStore(
      unreadTracker ? unreadTracker.subscribe : NOOP_SUBSCRIBE,
      unreadTracker ? unreadTracker.getVersion : () => 0,
      () => 0,
    );
    const unreadKey = useMemo(() => {
      if (!peekGateway || offline) return "";
      const threadNames = visibleThreads.map((t) => t.name).sort().join(",");
      const agentIds = trackedMembers
        .filter((m) => m.agentId && m.sessionId)
        .map((m) => `${m.agentId}:${m.sessionId}`)
        .sort()
        .join(",");
      return `${peekGateway}|${threadNames}|${agentIds}`;
    }, [peekGateway, offline, visibleThreads, trackedMembers]);
    useEffect(() => {
      if (!unreadTracker || !peekGateway || offline || !unreadKey) return;
      const conversations: RailConversation[] = [
        ...visibleThreads.map(
          (thread): RailConversation => ({ kind: "thread", name: thread.name }),
        ),
        ...trackedMembers
          .filter((member): member is NexusMember & { agentId: string } =>
            Boolean(member.agentId && member.sessionId),
          )
          .map(
            (member): RailConversation => ({
              kind: "agent",
              agentId: member.agentId,
              sessionId: member.sessionId,
            }),
          ),
      ];
      if (conversations.length === 0) return;
      return unreadTracker.track(peekGateway, conversations);
    }, [unreadTracker, peekGateway, offline, unreadKey]);

    const agentLatestRef = useRef({
      offline,
      peekGateway,
      capturedSourceEpoch,
      rosterAuthority,
      rosterGateway,
      agentActionsDisabled,
      agentMenu,
      writeForRoster,
      renaming,
      commitRename,
    });
    agentLatestRef.current = {
      offline,
      peekGateway,
      capturedSourceEpoch,
      rosterAuthority,
      rosterGateway,
      agentActionsDisabled,
      agentMenu,
      writeForRoster,
      renaming,
      commitRename,
    };

    const resolveMemberOpenTarget = useCallback((member: NexusMember) => {
      const { peekGateway: gateway, capturedSourceEpoch: sourceEpoch } =
        agentLatestRef.current;
      return resolveCurrentAgentOpenAuthority({
        snapshot: ui.store.getSnapshot(),
        capturedGatewayUrl: gateway,
        capturedSourceEpoch: sourceEpoch,
        member,
      });
    }, [ui.store]);

    // Navigation only: avoid live-successor resolution, draft transfer and
    // Brief opening. The linked conversation waits for the actual roster.
    const previewAgent = useCallback((member: NexusMember) => {
      const current = ui.store.getSnapshot();
      if (!previewGateway || previewGateway !== ui.store.phoneRosterPreviewGateway ||
          current.sourceEpoch !== capturedSourceEpoch || isRemoteMember(member) ||
          !member.agentId?.trim() || !member.sessionId.trim()) return;
      const matching = current.members.filter(row => !isRemoteMember(row) &&
        row.agentId === member.agentId && row.sessionId === member.sessionId);
      if (matching.length !== 1 || matching[0] !== member) return;
      ui.openConversation("session", member.name, {
        agentId: member.agentId, sessionId: member.sessionId, gatewayUrl: previewGateway,
      }, { moveToRegion: true });
    }, [ui, previewGateway, capturedSourceEpoch]);

    const handleOpenAgent = useCallback((member: NexusMember, sheet?: SheetSource) => {
      if (sheet) {
        const target = resolveCurrentAgentOpenAuthority({
          snapshot: ui.store.getSnapshot(), member,
          capturedGatewayUrl: sheet.gatewayUrl, capturedSourceEpoch: sheet.epoch,
        });
        if (!target) return;
        ui.openAgentSession(target.name, target.authority);
        requestAgentSheet(target.authority, sheet.epoch);
        return;
      }
      const { offline: isOffline, peekGateway: gateway } = agentLatestRef.current;
      if (isOffline) {
        ui.openAgentSession(member.name, {
          agentId: member.agentId ?? "",
          sessionId: member.sessionId,
          ...(gateway ? { gatewayUrl: gateway } : {}),
          ...(member.node ? { node: member.node } : {}),
        });
        return;
      }
      const target = resolveMemberOpenTarget(member);
      if (!target) return;
      ui.openAgentSession(target.name, target.authority);
    }, [resolveMemberOpenTarget, ui]);

    const handleOpenAgentBrief = useCallback((member: NexusMember) => {
      const { offline: isOffline, peekGateway: gateway } = agentLatestRef.current;
      const target = isOffline
        ? {
            name: member.name,
            authority: {
              agentId: member.agentId ?? "",
              sessionId: member.sessionId,
              ...(gateway ? { gatewayUrl: gateway } : {}),
              ...(member.node ? { node: member.node } : {}),
            },
          }
        : resolveMemberOpenTarget(member);
      if (!target) return;
      ui.openAgentBrief?.(target.name, target.authority);
    }, [resolveMemberOpenTarget, ui]);

    const handleOpenAgentInMain = useCallback((member: NexusMember) => {
      const target = resolveMemberOpenTarget(member);
      if (!target) return;
      ui.openAgentSession(target.name, target.authority);
    }, [resolveMemberOpenTarget, ui]);

    // T-910 r2.1: the same open as a deliberate tab beside main's one thing.
    const handleOpenAgentAsTabInMain = useCallback((member: NexusMember) => {
      const target = resolveMemberOpenTarget(member);
      if (!target) return;
      ui.openAgentSession(target.name, target.authority, { asTab: true });
    }, [resolveMemberOpenTarget, ui]);

    const handleOpenAgentInRail = useCallback((member: NexusMember, floating = false) => {
      const target = resolveMemberOpenTarget(member);
      if (!target) return;
      if (floating) {
        ui.openAgentSessionInRail?.(target.name, target.authority, "float");
      } else if (typeof ui.openAgentSessionInRail === "function") {
        ui.openAgentSessionInRail(target.name, target.authority);
      } else {
        const openMode =
          !isRemoteMember(member) ||
          ui.isOwnerRemoteNode?.(remoteNodeOf(member))
            ? "session"
            : "dm";
        ui.openSideChat?.(
          openMode,
          target.name,
          undefined,
          undefined,
          {
            authority: target.authority,
            moveToRegion: true,
          },
        );
      }
    }, [resolveMemberOpenTarget, ui]);

    const handleOpenAgentDetails = useCallback((member: NexusMember) => {
      const target = resolveMemberOpenTarget(member);
      if (!target) return;
      ui.openAgentBrief?.(target.name, target.authority);
    }, [resolveMemberOpenTarget, ui]);

    const handleSetAgentJobRole = useCallback(
      (member: NexusMember, jobRoleId: string | null) => {
        const durableAgentId = member.agentId?.trim();
        if (!durableAgentId || typeof ui.setAgentJobRole !== "function") {
          return Promise.resolve();
        }
        const { peekGateway: gateway, capturedSourceEpoch: sourceEpoch } =
          agentLatestRef.current;
        const current = ui.store.getSnapshot();
        const currentGateway =
          current.status?.connected === true
            ? (current.status.gatewayUrl ?? null)
            : null;
        if (
          current.gatewayOffline ||
          !isRosterCurrentForAuthority(current) ||
          (gateway && currentGateway !== gateway) ||
          (current.sourceEpoch ?? 0) !== sourceEpoch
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

    const handleRestartAgent = useCallback((member: NexusMember) => {
      void ui.runAgentLifecycleAction?.(member, "restart").catch(() => undefined);
    }, [ui]);

    const handleStopAgent = useCallback((member: NexusMember) => {
      void ui.runAgentLifecycleAction?.(member, "stop").catch(() => undefined);
    }, [ui]);

    const handleResumeAgent = useCallback((member: NexusMember) => {
      void ui.runAgentLifecycleAction?.(member, "resume").catch(() => undefined);
    }, [ui]);

    const handleSwitchMode = useCallback(
      (member: NexusMember, mode: "headed" | "headless") => {
        if (!member.agentId || !member.sessionId || !ui.switchSessionMode) return;
        const currentGateway = ui.store.getSnapshot().status?.connected
          ? (ui.store.getSnapshot().status?.gatewayUrl ?? undefined)
          : undefined;
        void ui
          .switchSessionMode(member.name, mode, {
            agentId: member.agentId,
            sessionId: member.sessionId,
            ...(currentGateway ? { gatewayUrl: currentGateway } : {}),
            ...(remoteNodeOf(member) ? { node: remoteNodeOf(member)! } : {}),
          })
          .catch(() => undefined);
      },
      [ui],
    );

    const handleRenameAgent = useCallback((member: NexusMember) => {
      agentLatestRef.current.agentMenu.startRename(member);
    }, []);

    const handleKillAgent = useCallback((member: NexusMember) => {
      agentLatestRef.current.agentMenu.startKill(member);
    }, []);

    const handleDeleteAgent = useCallback((member: NexusMember) => {
      agentLatestRef.current.agentMenu.startDelete(member);
    }, []);

    const handleRenameAgentValue = useCallback(
      (member: NexusMember, value: string) => {
        agentLatestRef.current.agentMenu.updateRenameValue(member, value);
      },
      [],
    );

    const handleRenameAgentKeyDown = useCallback<KeyboardEventHandler<HTMLInputElement>>(
      (event) => {
        agentLatestRef.current.agentMenu.handleRenameKeyDown(event);
      },
      [],
    );

    const handleRenameAgentBlur = useCallback(() => {
      void agentLatestRef.current.agentMenu.commitRename();
    }, []);

    const handleHideAgentFromRail = useCallback((member: NexusMember) => {
      const {
        rosterAuthority: capturedAuthority,
        rosterGateway: capturedGateway,
        writeForRoster: writeRoster,
      } = agentLatestRef.current;
      const key = remoteAgentRailKey(member);
      if (!key) return;
      writeRoster(
        capturedAuthority,
        capturedGateway,
        (prev, gateway) => hideRemoteAgent(prev, gateway, member),
        (live) => live.members.some((candidate) => remoteAgentRailKey(candidate) === key),
      );
    }, []);

    const handleOpenChannel = useCallback((name: string) => {
      if (ui.store.phoneRosterPreviewGateway) return;
      ui.openConversation("thread", name);
    }, [ui]);

    const handleOpenChannelMenu = useCallback(
      (name: string, x: number, y: number, triggerEl: HTMLElement | null) => {
        if (agentLatestRef.current.offline) return;
        setFilterMenu(null);
        setChannelMenu({ name, x, y, triggerEl });
      },
      [],
    );

    const handleChannelContextMenu = useCallback(
      (name: string, event: ReactMouseEvent) => {
        event.preventDefault();
        if (agentLatestRef.current.offline) return;
        setFilterMenu(null);
        setChannelMenu({
          name,
          x: event.clientX,
          y: event.clientY,
          triggerEl:
            event.currentTarget instanceof HTMLElement
              ? event.currentTarget
              : null,
        });
      },
      [],
    );

    const handleChannelRenameValue = useCallback((name: string, value: string) => {
      const current = agentLatestRef.current.renaming;
      if (current?.name === name) {
        setRenaming({
          ...current,
          value,
          fieldError: null,
          formError: null,
        });
      }
    }, []);

    const handleChannelRenameKeyDown = useCallback<KeyboardEventHandler<HTMLInputElement>>(
      (event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          void agentLatestRef.current.commitRename();
        } else if (event.key === "Escape") {
          event.preventDefault();
          renameDone.current = true;
          setRenaming(null);
        }
      },
      [],
    );

    const handleChannelRenameBlur = useCallback(() => {
      void agentLatestRef.current.commitRename();
    }, []);

    const renderMember = (member: NexusMember) => {
      const runtime = findExactRuntimeForMember(
        snapshot.runtimes,
        member,
      );
      const laneKey =
        !offline &&
        ui.sessionStream &&
        typeof ui.sessionLaneKey === "function"
          ? ui.sessionLaneKey(
              member.name,
              member.agentId && member.sessionId
                ? {
                    agentId: member.agentId,
                    sessionId: member.sessionId,
                    ...(member.node ? { node: member.node } : {}),
                  }
                : undefined,
            )
          : null;
      const laneStream = laneKey
        ? ui.sessionStream.getSnapshot(laneKey)
        : null;
      const rawActiveCompaction = laneStream?.compaction.active ?? null;
      const waitingCount =
        laneKey && laneStream && rawActiveCompaction
          ? countWaitingMessagesDuringCompaction(laneStream, (id) =>
              ui.sessionStream.isQueueCommandDismissed(laneKey, id),
            )
          : 0;
      const subagents =
        offline || !isLivePresence(member.presence)
          ? EMPTY_SUBAGENTS
          : resolveAgentLiveSubagents({
              runtime: runtime ?? undefined,
              member,
            });
      const exactLifecycleRuntime = exactRuntimeForAgentLifecycle(
        member,
        snapshot.runtimes,
      );
      const memberNode = remoteNodeOf(member);
      const allowRemoteOwner =
        !isRemoteMember(member) || Boolean(ui.isOwnerRemoteNode?.(memberNode));
      const lifecycleOp =
        peekGateway && member.agentId && member.sessionId
          ? (lifecycleOps.get(
              agentLifecycleTargetKey(
                peekGateway,
                member.agentId,
                member.sessionId,
                memberNode,
              ),
            ) ?? null)
          : null;
      const lifecycleAvail = resolveAgentLifecycleAvailability({
        status: snapshot.status,
        offline: agentActionsDisabled,
        member,
        runtime: exactLifecycleRuntime,
        operation: lifecycleOp,
        remoteAllowed: allowRemoteOwner,
      });
      const lifecycleSettled =
        peekGateway && member.agentId && member.sessionId
          ? (ui.agentLifecycle?.getSettledResult(
              peekGateway,
              member.agentId,
              member.sessionId,
              memberNode,
            ) ?? null)
          : null;
      const lifecycleDisplay = formatAgentLifecycleStatus(
        lifecycleOp,
        lifecycleSettled,
      );
      const hasLifecycleInvoker = Boolean(ui.runAgentLifecycleAction);
      const obsBaseline = !laneKey
        ? null
        : typeof ui.sessionLaneObservationBaseline === "function"
          ? ui.sessionLaneObservationBaseline(laneKey)
          : typeof ui.isSessionLaneObserved === "function"
            ? (ui.isSessionLaneObserved(laneKey) ? 0 : null)
            : 0;
      const activityEnabled = Boolean(
        !agentActionsDisabled &&
        isLivePresence(member.presence) &&
        !lifecycleAvail.isOperatorStopped &&
        !lifecycleAvail.isStopped &&
        obsBaseline !== null,
      );
      const agentUnread =
        !agentActionsDisabled &&
        unreadTracker &&
        peekGateway &&
        member.agentId &&
        member.sessionId
          ? unreadTracker.mark(peekGateway, {
              kind: "agent",
              agentId: member.agentId,
              sessionId: member.sessionId,
            })
          : null;
      const rowRenaming =
        !agentActionsDisabled && isRenamingMember(agentMenu.agentRenaming, member)
          ? agentMenu.agentRenaming
          : null;
      return (
        <AgentRow
          key={`${member.node ? `remote:${member.node}:` : ""}${member.agentId ?? "agent"}:${member.sessionId}`}
          compact={compact}
          store={ui.store}
          member={member}
          runtime={runtime}
          avatarSeed={avatarForMember(member, snapshot.avatars).seed}
          gatewayUrl={peekGateway}
          sourceEpoch={snapshot.sourceEpoch}
          ctx={ui.ctx}
          peekScope={peekScope}
          readOnly={agentActionsDisabled}
          unreadMark={agentUnread}
          sessionStream={ui.sessionStream}
          laneKey={laneKey}
          obsBaseline={obsBaseline}
          activityEnabled={activityEnabled}
          compaction={rawActiveCompaction}
          waitingCount={waitingCount}
          subagents={subagents}
          lifecycleOp={lifecycleOp}
          lifecycleDisplay={agentActionsDisabled ? null : lifecycleDisplay}
          operatorStopped={
            !agentActionsDisabled && lifecycleAvail.isOperatorStopped
          }
          stopped={Boolean(
            allowRemoteOwner &&
            (lifecycleAvail.isOperatorStopped || lifecycleAvail.isStopped),
          )}
          renaming={rowRenaming}
          onOpen={previewGateway ? previewAgent : handleOpenAgent}
          onOpenBrief={
            typeof ui.openAgentBrief === "function"
              ? handleOpenAgentBrief
              : undefined
          }
          onOpenInMain={handleOpenAgentInMain}
          onOpenAsTabInMain={handleOpenAgentAsTabInMain}
          onOpenInRail={handleOpenAgentInRail}
          onOpenDetails={
            typeof ui.openAgentBrief === "function"
              ? handleOpenAgentDetails
              : undefined
          }
          onSetJobRole={
            !agentActionsDisabled && !isRemoteMember(member) &&
            typeof ui.setAgentJobRole === "function" &&
            member.agentId?.trim()
              ? handleSetAgentJobRole
              : undefined
          }
          onRestart={hasLifecycleInvoker ? handleRestartAgent : undefined}
          onStop={hasLifecycleInvoker ? handleStopAgent : undefined}
          onResume={hasLifecycleInvoker ? handleResumeAgent : undefined}
          onSwitchMode={handleSwitchMode}
          onRename={handleRenameAgent}
          onKill={handleKillAgent}
          onDelete={handleDeleteAgent}
          onRenameValue={handleRenameAgentValue}
          onRenameKeyDown={handleRenameAgentKeyDown}
          onRenameBlur={handleRenameAgentBlur}
          onHideFromRail={
            !agentActionsDisabled &&
            rosterAuthority &&
            rosterGateway &&
            isRemoteMember(member) &&
            remoteAgentRailKey(member)
              ? handleHideAgentFromRail
              : undefined
          }
        />
      );
    };

    const count = showAgents ? railGroups.local.length : visibleThreads.length;
    const overflow = compact && count > WORKSPACE_LIMIT && (
      <button
        type="button"
        className="nx-workspace-more"
        aria-expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
      >
        {expanded ? "Show fewer" : `Show all ${count} ${showAgents ? "agents" : "channels"}`}
      </button>
    );

    return (
      <div
        className="nx-rail-block"
        data-testid="nexus-rail"
        data-workspace-section={compact ? (showAgents ? "agents" : "channels") : undefined}
      >
        {!compact && <SectionHead
          label="Agents"
          waitingRequests={waitingRequests}
          action={
            <>
              <button
                type="button"
                className="nx-rail-add"
                data-testid="nexus-rail-new-agent"
                title="New agent"
                aria-label="New agent"
                disabled={offline || Boolean(previewGateway)}
                onClick={(event) => {
                  event.stopPropagation();
                  setLaunchOpen(true);
                }}
              >
                +
              </button>
              <span className="nx-count">
                {filteredMembers.length - railGroups.hiddenCount}/{members.length}
              </span>
              <span className="nx-rail-filter-wrap">
                <button
                  ref={filterButtonRef}
                  type="button"
                  className="nx-agentfilter-btn"
                  title="Filter agents"
                  aria-label="Filter agents"
                  aria-expanded={liveFilterMenu !== null}
                  data-on={
                    filter.harness !== "all" ||
                    filter.presence !== "all" ||
                    filter.sort !== "az" ||
                    remoteView.hideAll ||
                    remoteView.hiddenNodes.length > 0 ||
                    remoteView.hiddenAgents.length > 0
                  }
                  onClick={(event) => {
                    event.stopPropagation();
                    setChannelMenu(null);
                    const rect = event.currentTarget.getBoundingClientRect();
                    setFilterMenu((open) =>
                      open && open.authority === rosterAuthority
                        ? null
                        : {
                            x: rect.left,
                            y: rect.bottom + 6,
                            authority: rosterAuthority,
                            gateway: rosterGateway,
                          },
                    );
                  }}
                >
                  <Funnel size={13} aria-hidden="true" />
                </button>
                {liveFilterMenu ? (
                  <AgentFilterMenu
                    filter={filter}
                    menu={liveFilterMenu}
                    onChange={updateFilter}
                    remote={{
                      prefs: remoteView,
                      hasRemoteMembers,
                      onHideAll: (hidden) =>
                        updateRemotePrefs((prev) => setRemoteHideAll(prev, hidden)),
                      // Only into the bucket the menu opened on, while it is live.
                      onShowNode: (node) =>
                        writeForRoster(liveFilterMenu.authority, liveFilterMenu.gateway, (prev, gateway) =>
                          setRemoteNodeHidden(prev, gateway, node, false),
                        ),
                      onShowAgent: (key) =>
                        writeForRoster(liveFilterMenu.authority, liveFilterMenu.gateway, (prev, gateway) =>
                          showRemoteAgent(prev, gateway, key),
                        ),
                    }}
                  />
                ) : null}
              </span>
            </>
          }
        />}
        {showAgents && <div className="nx-rail-section-body">
          <div className="nx-rail-scroll">
            {railGroups.local.slice(0, limit).map((member) => renderMember(member))}
            {overflow}
            {railGroups.groups.map((group) => {
              const groupId = `nx-rail-remote-${encodeURIComponent(group.node)}`;
              return (
                <div
                  key={`remote-group:${group.node}`}
                  className="nx-rail-remote-group"
                  data-node={remoteGroupLabel(group.node)}
                >
                  <RemoteGroupHead
                    label={remoteGroupLabel(group.node)}
                    count={group.members.length}
                    open={group.open}
                    controlsId={groupId}
                    onToggle={() => {
                      if (
                        !writeForRoster(rosterAuthority, rosterGateway, (prev, gateway) =>
                          setRemoteGroupOpen(prev, gateway, group.node, !group.open),
                        )
                      ) {
                        setUnprovedOpenNodes((prev) =>
                          group.open
                            ? prev.filter((node) => node !== group.node)
                            : [...prev.filter((node) => node !== group.node), group.node],
                        );
                      }
                    }}
                    onOpenMenu={(x, y, triggerEl) => {
                      setChannelMenu(null);
                      setFilterMenu(null);
                      setGroupMenu({
                        node: group.node,
                        authority: rosterAuthority,
                        gateway: rosterGateway,
                        x,
                        y,
                        triggerEl,
                      });
                    }}
                  />
                  {group.open ? (
                    <div id={groupId} role="group" aria-label={`Remote · ${remoteGroupLabel(group.node)}`}>
                      {group.members.map((member) => renderMember(member))}
                    </div>
                  ) : null}
                </div>
              );
            })}
            {filteredMembers.length === 0 || (compact && !count && !railGroups.groups.length) ? (
              <div className="nx-rail-empty">{compact ? "No visible agents." : "No agents match this filter."}</div>
            ) : null}
          </div>
        </div>}

        {!compact && <SectionHead
          label="Channels"
          count={visibleThreads.length}
          action={
            <button
              type="button"
              className="nx-rail-add"
              title="New channel"
              aria-label="New channel"
              disabled={offline || Boolean(previewGateway)}
              onClick={(event) => {
                event.stopPropagation();
                setModalOpen(true);
              }}
            >
              +
            </button>
          }
        />}
        {!compact && <NewChannelModal
          ui={ui}
          open={!offline && modalOpen}
          onClose={() => setModalOpen(false)}
          members={members}
        />}
        {showChannels && <div className="nx-rail-section-body">
          <div className="nx-rail-scroll">
            {[...groups.entries()].map(([project, threads]) => (
              <div key={project}>
                {!compact && <div className="nx-rail-glabel nx-rail-sublabel">
                  {project}
                  <span className="nx-count">{threads.length}</span>
                </div>}
                {threads.map((thread) => {
                  const threadUnread =
                    !offline && unreadTracker && peekGateway
                      ? unreadTracker.mark(peekGateway, {
                          kind: "thread",
                          name: thread.name,
                        })
                      : null;
                  return (
                    <ChannelRow
                      key={thread.name}
                      name={thread.name}
                      peekScope={peekScope}
                      memberCount={thread.members.length}
                      unreadMark={threadUnread}
                      readOnly={offline || Boolean(previewGateway)}
                      renaming={
                        !offline && renaming?.name === thread.name
                          ? renaming
                          : null
                      }
                      onOpen={handleOpenChannel}
                      onOpenMenu={handleOpenChannelMenu}
                      onContextMenu={handleChannelContextMenu}
                      onRenameValue={handleChannelRenameValue}
                      onRenameKeyDown={handleChannelRenameKeyDown}
                      onRenameBlur={handleChannelRenameBlur}
                    />
                  );
                })}
              </div>
            ))}
            {overflow}
            {groups.size === 0 ? (
              <div className="nx-rail-empty">No channels yet.</div>
            ) : null}
          </div>
        </div>}
        {!offline && launchOpen ? (
          <NewAgentModal
            ui={ui}
            onClose={() => setLaunchOpen(false)}
            onLaunched={(name) => {
              setLaunchOpen(false);
              ui.openAgentSession(name);
            }}
          />
        ) : null}
        {liveGroupMenu ? (
          <RemoteGroupMenu
            menu={liveGroupMenu}
            label={remoteGroupLabel(liveGroupMenu.node)}
            canHideNode={
              Boolean(liveGroupMenu.authority && liveGroupMenu.gateway) &&
              canHideRemoteNode(liveGroupMenu.node)
            }
            onDismiss={() => {
              const triggerEl = liveGroupMenu.triggerEl ?? null;
              setGroupMenu(null);
              if (triggerEl && triggerEl.isConnected) triggerEl.focus();
            }}
            onHideNode={() => {
              const { node, authority, gateway } = liveGroupMenu;
              setGroupMenu(null);
              // Only on the roster source the menu opened on.
              writeForRoster(authority, gateway, (prev, bucket) =>
                setRemoteNodeHidden(prev, bucket, node, true),
              );
            }}
            onHideAll={() => {
              setGroupMenu(null);
              updateRemotePrefs((prev) => setRemoteHideAll(prev, true));
            }}
          />
        ) : null}
        {!offline && channelMenu ? (
          <ChannelContextMenu
            menu={channelMenu}
            onDismiss={() => dismissChannelMenu(true)}
            onOpen={() => {
              const name = channelMenu.name;
              setChannelMenu(null);
              ui.openConversation("thread", name);
            }}
            onOpenAsTabInMain={() => {
              const name = channelMenu.name;
              setChannelMenu(null);
              ui.openConversation("thread", name, undefined, { asTab: true });
            }}
            onOpenInRail={
              typeof ui.openSideChat === "function"
                ? () => {
                    const name = channelMenu.name;
                    setChannelMenu(null);
                    ui.openSideChat("thread", name, undefined, undefined, {
                      moveToRegion: true,
                    });
                  }
                : undefined
            }
            onRename={() => {
              renameDone.current = false;
              setRenaming({
                name: channelMenu.name,
                value: channelMenu.name,
                busy: false,
                fieldError: null,
                formError: null,
              });
              setChannelMenu(null);
            }}
            onEdit={() => {
              setEditingChannel(channelMenu.name);
              setChannelMenu(null);
            }}
            onArchive={() => {
              const name = channelMenu.name;
              setChannelMenu(null);
              void ui.archiveThread(name);
            }}
            onDelete={() => {
              setDeleting({
                name: channelMenu.name,
                busy: false,
                error: null,
              });
              setChannelMenu(null);
            }}
          />
        ) : null}
        {!offline && deleting ? (
          <DeleteChannelModal
            ui={ui}
            state={deleting}
            onChange={setDeleting}
            onClose={() => setDeleting(null)}
          />
        ) : null}
        <AgentLifecycleDialog
          state={agentActionsDisabled ? null : agentMenu.agentLifecycle}
          onCancel={agentMenu.cancelLifecycle}
          onConfirm={() => void agentMenu.commitLifecycle()}
        />
        {!offline && editingChannel ? (
          <EditChannelModal
            ui={ui}
            name={editingChannel}
            members={
              snapshot.threads.find((thread) => thread.name === editingChannel)
                ?.members ?? []
            }
            onClose={() => setEditingChannel(null)}
          />
        ) : null}
      </div>
    );
  };
}

function DeleteChannelModal({
  ui,
  state,
  onChange,
  onClose,
}: {
  ui: NexusUi;
  state: Exclude<DeleteState, null>;
  onChange: (state: DeleteState) => void;
  onClose: () => void;
}) {
  const confirm = async () => {
    if (state.busy) return;
    onChange({ ...state, busy: true, error: null });
    try {
      await ui.deleteThread(state.name);
      onClose();
    } catch (error) {
      onChange({
        ...state,
        busy: false,
        error: errorMessage(error),
      });
    }
  };

  return (
    <div className="nx-modal-overlay">
      <div
        aria-labelledby="nx-delete-channel-title"
        aria-modal="true"
        className="nx-modal-panel lens-modal-panel"
        role="dialog"
      >
        <div className="nx-modal-titlebar">
          <h2 id="nx-delete-channel-title">Delete #{state.name}?</h2>
          <button
            type="button"
            className="nx-modal-x"
            aria-label="Close"
            disabled={state.busy}
            onClick={onClose}
          >
            x
          </button>
        </div>
        <p className="nx-delete-copy">
          This removes the channel through the Nexus gateway. The rail refreshes
          from the registry after the command completes.
        </p>
        {state.error ? (
          <div className="nx-modal-error">{state.error}</div>
        ) : null}
        <div className="nx-modal-actions">
          <button
            type="button"
            className="nx-btn nx-btn-ghost"
            disabled={state.busy}
            onClick={onClose}
          >
            Cancel
          </button>
          <button
            type="button"
            className="nx-btn nx-btn-danger"
            disabled={state.busy}
            onClick={() => void confirm()}
          >
            {state.busy ? "Deleting..." : "Delete channel"}
          </button>
        </div>
      </div>
    </div>
  );
}

function EditChannelModal({
  ui,
  name,
  members,
  onClose,
}: {
  ui: NexusUi;
  name: string;
  members: readonly string[];
  onClose: () => void;
}) {
  const [channelName, setChannelName] = useState(name);
  const [topic, setTopic] = useState("");
  const [saving, setSaving] = useState(false);
  const [fieldError, setFieldError] = useState<{
    forName: string;
    message: string;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const cleanName = channelName.trim().replace(/^#+\s*/, "") || name;
  const activeFieldError =
    fieldError && fieldError.forName === cleanName ? fieldError.message : null;

  useEffect(() => {
    let cancelled = false;
    void ui.threadDescription(name).then((description) => {
      if (!cancelled) setTopic(description);
    });
    return () => {
      cancelled = true;
    };
  }, [name, ui]);

  const save = async () => {
    if (saving) return;
    const nextName = cleanName;
    setSaving(true);
    setFieldError(null);
    setError(null);
    try {
      const renamed =
        nextName !== name ? await ui.renameThread(name, nextName) : nextName;
      await ui.setThreadDescription(renamed ?? nextName, topic);
      onClose();
    } catch (err) {
      const formatted = formatNewChannelError(
        err,
        nextName !== name ? nextName : undefined,
      );
      if (formatted.fieldError) {
        setFieldError({ forName: nextName, message: formatted.fieldError });
      } else {
        setFieldError(null);
      }
      setError(formatted.formError);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="nx-modal-overlay">
      <div
        className="nx-modal-panel lens-modal-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="nx-edit-channel-title"
      >
        <div className="nx-modal-titlebar">
          <h2 id="nx-edit-channel-title">Edit channel</h2>
          <button
            type="button"
            className="nx-modal-x"
            aria-label="Close"
            onClick={onClose}
          >
            ✕
          </button>
        </div>
        <div>
          <label className="nx-field-label" htmlFor="nx-edit-channel-name">
            Name
          </label>
          <div className="nx-input" data-invalid={activeFieldError ? "true" : undefined}>
            <span className="nx-input-prefix">#</span>
            <input
              id="nx-edit-channel-name"
              className="nx-input-field"
              aria-invalid={activeFieldError ? true : undefined}
              aria-describedby={
                activeFieldError ? "nx-edit-channel-name-error" : undefined
              }
              value={channelName}
              onChange={(event) => {
                setChannelName(event.target.value);
                if (fieldError) setFieldError(null);
              }}
            />
          </div>
          {activeFieldError ? (
            <div
              id="nx-edit-channel-name-error"
              className="nx-modal-error nx-field-error"
              role="alert"
            >
              {activeFieldError}
            </div>
          ) : null}
        </div>
        <div>
          <label className="nx-field-label" htmlFor="nx-edit-channel-topic">
            Topic <span className="nx-field-optional">optional</span>
          </label>
          <div className="nx-input">
            <input
              id="nx-edit-channel-topic"
              className="nx-input-field"
              placeholder="What is this channel about?"
              value={topic}
              onChange={(event) => setTopic(event.target.value)}
            />
          </div>
        </div>
        <div>
          <div className="nx-field-label">
            Members <span className="nx-field-optional">{members.length}</span>
          </div>
          <div className="nx-edit-members">
            {members.map((member) => (
              <span className="nx-chip" key={member}>
                <code>{member}</code>
              </span>
            ))}
          </div>
        </div>
        {error ? (
          <div className="nx-modal-error" role="alert">
            {error}
          </div>
        ) : null}
        <div className="nx-modal-actions">
          <button
            type="button"
            className="nx-hc-btn nx-hc-btn-ghost"
            onClick={onClose}
          >
            Cancel
          </button>
          <button
            type="button"
            className="nx-hc-btn nx-hc-btn-primary"
            disabled={saving}
            onClick={() => void save()}
          >
            Save changes
          </button>
        </div>
      </div>
    </div>
  );
}

type SheetSource = { gatewayUrl: string; epoch: number };
function WorkspaceRole({ jobRole }: { jobRole: string }) {
  const role = resolveJobRole(useJobRoles(), jobRole);
  return role ? <span className="nx-workspace-role" title={role.label}>{role.label}</span> : null;
}

type AgentRowProps = {
  compact: boolean;
  member: NexusMember;
  runtime?: NexusRuntime | null;
  avatarSeed?: string;
  gatewayUrl?: string | null;
  store?: NexusStore | null;
  sourceEpoch?: number;
  ctx?: NexusUi["ctx"] | null;
  readOnly: boolean;
  unreadMark?: RailUnreadMark | null;
  sessionStream?: NexusUi["sessionStream"];
  laneKey?: string | null;
  obsBaseline?: number | null;
  activityEnabled?: boolean;
  /** The connected Gateway, used for attention lookup. */
  peekScope?: ReferenceScopeValue | null;
  compaction?: NexusCompactionEpisode | null;
  waitingCount?: number;
  subagents?: readonly NexusSubagent[];
  lifecycleOp?: AgentLifecycleOperation | null;
  lifecycleDisplay?: AgentLifecycleDisplay | null;
  operatorStopped?: boolean;
  stopped?: boolean;
  renaming: AgentRenameState;
  onOpen: (member: NexusMember, sheet?: SheetSource) => void;
  onOpenBrief?: (member: NexusMember) => void;
  onOpenInMain: (member: NexusMember) => void;
  onOpenAsTabInMain: (member: NexusMember) => void;
  onOpenInRail: (member: NexusMember, floating?: boolean) => void;
  onOpenDetails?: (member: NexusMember) => void;
  onSetJobRole?: (member: NexusMember, jobRoleId: string | null) => Promise<void> | void;
  onRestart?: (member: NexusMember) => void;
  onStop?: (member: NexusMember) => void;
  onResume?: (member: NexusMember) => void;
  onSwitchMode?: (member: NexusMember, mode: "headed" | "headless") => void;
  onRename: (member: NexusMember) => void;
  onKill: (member: NexusMember) => void;
  onDelete: (member: NexusMember) => void;
  onRenameValue: (member: NexusMember, value: string) => void;
  onRenameKeyDown: KeyboardEventHandler<HTMLInputElement>;
  onRenameBlur: () => void;
  /** T-960: a remote agent's row can hide it from the rail (only the rail). */
  onHideFromRail?: (member: NexusMember) => void;
};

function sameUnreadMark(
  a: RailUnreadMark | null | undefined,
  b: RailUnreadMark | null | undefined,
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

function sameLifecycleDisplay(
  a: AgentLifecycleDisplay | null | undefined,
  b: AgentLifecycleDisplay | null | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.tone === b.tone &&
    a.shortLabel === b.shortLabel &&
    a.detailLabel === b.detailLabel
  );
}

function sameSubagents(
  a: readonly NexusSubagent[] | undefined,
  b: readonly NexusSubagent[] | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return (a?.length ?? 0) === 0 && (b?.length ?? 0) === 0;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) {
      const x = a[i]!;
      const y = b[i]!;
      if (
        x.id !== y.id ||
        x.who !== y.who ||
        x.kind !== y.kind ||
        x.task !== y.task ||
        x.startedAt !== y.startedAt ||
        x.model !== y.model ||
        x.live !== y.live
      ) {
        return false;
      }
    }
  }
  return true;
}

function areAgentRowPropsEqual(prev: AgentRowProps, next: AgentRowProps): boolean {
  return (
    prev.compact === next.compact &&
    prev.store === next.store &&
    prev.member === next.member &&
    prev.runtime === next.runtime &&
    prev.avatarSeed === next.avatarSeed &&
    prev.gatewayUrl === next.gatewayUrl &&
    prev.sourceEpoch === next.sourceEpoch &&
    prev.ctx === next.ctx &&
    prev.readOnly === next.readOnly &&
    sameUnreadMark(prev.unreadMark, next.unreadMark) &&
    prev.sessionStream === next.sessionStream &&
    prev.laneKey === next.laneKey &&
    prev.obsBaseline === next.obsBaseline &&
    prev.activityEnabled === next.activityEnabled &&
    prev.peekScope === next.peekScope &&
    prev.compaction === next.compaction &&
    prev.waitingCount === next.waitingCount &&
    sameSubagents(prev.subagents, next.subagents) &&
    prev.lifecycleOp === next.lifecycleOp &&
    sameLifecycleDisplay(prev.lifecycleDisplay, next.lifecycleDisplay) &&
    prev.operatorStopped === next.operatorStopped &&
    prev.stopped === next.stopped &&
    prev.renaming === next.renaming &&
    prev.onOpen === next.onOpen &&
    prev.onOpenBrief === next.onOpenBrief &&
    prev.onOpenInMain === next.onOpenInMain &&
    prev.onOpenAsTabInMain === next.onOpenAsTabInMain &&
    prev.onOpenInRail === next.onOpenInRail &&
    prev.onOpenDetails === next.onOpenDetails &&
    prev.onSetJobRole === next.onSetJobRole &&
    prev.onRestart === next.onRestart &&
    prev.onStop === next.onStop &&
    prev.onResume === next.onResume &&
    prev.onSwitchMode === next.onSwitchMode &&
    prev.onRename === next.onRename &&
    prev.onKill === next.onKill &&
    prev.onDelete === next.onDelete &&
    prev.onRenameValue === next.onRenameValue &&
    prev.onRenameKeyDown === next.onRenameKeyDown &&
    prev.onRenameBlur === next.onRenameBlur &&
    prev.onHideFromRail === next.onHideFromRail
  );
}

const AgentRow = memo(function AgentRow({
  compact,
  store = null,
  member: initialMember,
  runtime: initialRuntime = null,
  avatarSeed,
  gatewayUrl = null,
  sourceEpoch,
  ctx = null,
  readOnly,
  unreadMark = null,
  sessionStream,
  laneKey = null,
  obsBaseline = null,
  activityEnabled: initialActivityEnabled = false,
  peekScope = null,
  compaction: initialCompaction = null,
  waitingCount: initialWaitingCount = 0,
  subagents: initialSubagents = EMPTY_SUBAGENTS,
  lifecycleOp = null,
  lifecycleDisplay = null,
  operatorStopped: initialOperatorStopped = false,
  stopped: initialStopped = false,
  renaming,
  onOpen,
  onOpenBrief,
  onOpenInMain,
  onOpenAsTabInMain,
  onOpenInRail,
  onOpenDetails,
  onSetJobRole,
  onRestart: onRestartProp,
  onStop: onStopProp,
  onResume: onResumeProp,
  onSwitchMode: onSwitchModeProp,
  onRename,
  onKill,
  onDelete,
  onRenameValue,
  onRenameKeyDown,
  onRenameBlur,
  onHideFromRail,
}: AgentRowProps) {
  const { member, runtime } = useNexusAgentEntry(store, initialMember, initialRuntime);
  const liveSnap = store ? store.getSnapshot() : null;
  const remoteNode = remoteNodeOf(member);
  const remoteAgent = isRemoteMember(member);
  const remotePeerLink = usePeerLinkLookup(
    ctx?.backend,
    !readOnly && remoteAgent ? gatewayUrl : null,
    remoteNode,
    peerLinksLookupScopeKey(
      sourceEpoch ?? liveSnap?.sourceEpoch,
      liveSnap?.status?.sourceGeneration,
      store?.cacheAuthority,
    ),
  );
  const allowRemoteOwner = !remoteAgent || isOwnerPeerLink(remotePeerLink);
  const remoteOpenMode = allowRemoteOwner ? "session" : "dm";
  const liveLifecycleAvail =
    store && liveSnap
      ? resolveAgentLifecycleAvailability({
          status: liveSnap.status,
          offline: readOnly,
          member,
          runtime: exactRuntimeForAgentLifecycle(member, liveSnap.runtimes),
          operation: lifecycleOp,
          remoteAllowed: allowRemoteOwner,
        })
      : null;
  const operatorStopped = liveLifecycleAvail
    ? !readOnly && liveLifecycleAvail.isOperatorStopped
    : initialOperatorStopped;
  const stopped = liveLifecycleAvail
    ? Boolean(
        allowRemoteOwner &&
          (liveLifecycleAvail.isOperatorStopped || liveLifecycleAvail.isStopped),
      )
    : initialStopped;
  const canInvokeLiveLifecycle = liveLifecycleAvail
    ? Boolean(allowRemoteOwner && liveLifecycleAvail.authorized)
    : allowRemoteOwner;
  const onRestart = liveLifecycleAvail
    ? canInvokeLiveLifecycle && liveLifecycleAvail.canRestart
      ? onRestartProp
      : undefined
    : onRestartProp;
  const onStop = liveLifecycleAvail
    ? canInvokeLiveLifecycle && liveLifecycleAvail.canStop
      ? onStopProp
      : undefined
    : onStopProp;
  const onResume = liveLifecycleAvail
    ? canInvokeLiveLifecycle && liveLifecycleAvail.canResume
      ? onResumeProp
      : undefined
    : onResumeProp;
  const compaction =
    store && liveSnap
      ? isRuntimeCompactionLive({
          gatewayOffline: Boolean(liveSnap.gatewayOffline),
          connected: liveSnap.status?.connected !== false,
          memberPresence: member.presence,
          runtime,
        })
        ? initialCompaction
        : null
      : initialCompaction;
  const waitingCount = compaction ? initialWaitingCount : 0;
  const subagents = store
    ? readOnly || !isLivePresence(member.presence)
      ? EMPTY_SUBAGENTS
      : resolveAgentLiveSubagents({
          runtime: runtime ?? undefined,
          member,
        })
    : initialSubagents;
  const activityEnabled = store
    ? Boolean(
        !readOnly &&
        isLivePresence(member.presence) &&
        !operatorStopped &&
        !stopped &&
        obsBaseline !== null,
      )
    : initialActivityEnabled;
  const [menuOpen, setMenuOpen] = useState(false);
  const triggerBtnRef = useRef<HTMLButtonElement | null>(null);
  const phone = usePhoneLayout();
  const canHold = phone && !readOnly && allowRemoteOwner && !!gatewayUrl && !!member.agentId && !!member.sessionId;
  const menuAnchor = useRef<HTMLSpanElement>(null);
  const { gesture } = usePhonePeekGesture({
    enabled: canHold, direct: true, open: false,
    dismiss() {}, peek() {},
    menu: () => {
      if (gatewayUrl) onOpen(member, { gatewayUrl, epoch: sourceEpoch ?? 0 });
    },
  });
  const subscribeOwnLane = useCallback(
    (onStoreChange: () => void) => {
      if (!activityEnabled || !sessionStream || !laneKey) {
        return NOOP_SUBSCRIBE();
      }
      if (typeof sessionStream.subscribeLaneActivity === "function") {
        return sessionStream.subscribeLaneActivity(laneKey, onStoreChange);
      }
      if (typeof sessionStream.subscribeLane === "function") {
        return sessionStream.subscribeLane(laneKey, onStoreChange);
      }
      if (typeof sessionStream.subscribe === "function") {
        return sessionStream.subscribe(onStoreChange);
      }
      return NOOP_SUBSCRIBE();
    },
    [activityEnabled, sessionStream, laneKey],
  );
  const getOwnActivityKey = useCallback(() => {
    if (!activityEnabled || !sessionStream || !laneKey || obsBaseline === null) {
      return "0:0";
    }
    const ev = laneActivityEvidence(
      sessionStream.getSnapshot(laneKey),
      member,
      obsBaseline,
    );
    return `${ev.turnActive ? 1 : 0}:${ev.verifiedIdle ? 1 : 0}`;
  }, [activityEnabled, sessionStream, laneKey, member, obsBaseline]);
  const ownActivityKey = useSyncExternalStore(
    subscribeOwnLane,
    getOwnActivityKey,
    () => "0:0",
  );
  const turnActive = ownActivityKey.startsWith("1:");
  const verifiedIdle = ownActivityKey.endsWith(":1");
  const waitingRequests = useLaneWaitingCount(agentAttentionEndpoint(readOnly ? null : peekScope?.gateway, member));
  const waitingOnYou = waitingRequests > 0;
  const unreachable = isUnreachablePresence(member.presence);
  const inactiveVeto = Boolean(
    unreachable || operatorStopped || stopped || !isLivePresence(member.presence),
  );
  const working =
    !readOnly &&
    !inactiveVeto &&
    (Boolean(turnActive) || (!verifiedIdle && member.presence === "busy"));
  const presenceTone = inactiveVeto ? "off" : working ? "busy" : "on";
  if (isRenamingMember(renaming, member)) {
    return (
      <div className="nx-sess-row">
        <div className="nx-sess-open nx-agent-card-row nx-agent-rename-row">
          <span className="nx-agent-ident" aria-hidden="true">
            <Identicon name={member.name} />
          </span>
          <span className="nx-agent-rename-stack">
            <input
              autoFocus
              className="nx-rename-input"
              aria-label={`Rename ${member.name}`}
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
      </div>
    );
  }

  return (
    <div className="nx-sess-row">
      <ContextMenu onOpenChange={setMenuOpen}>
        {/* T-638: Hovering a rail agent shows a details-only peek, never the mention chat peek. */}
        <AgentDetailsPeek
          member={member}
          runtime={runtime}
          avatarSeed={avatarSeed}
          gatewayUrl={gatewayUrl}
          offline={readOnly}
          waitingOnYou={waitingOnYou}
          waitingRequests={waitingRequests}
          compaction={readOnly ? null : compaction}
          subagents={readOnly ? [] : subagents}
          ctx={ctx}
          sourceEpoch={sourceEpoch}
          suppressOpen={menuOpen}
          onSetJobRole={onSetJobRole ? (jobRoleId) => onSetJobRole(member, jobRoleId) : undefined}
        >
        <ContextMenuTrigger asChild disabled={canHold}>
          <button
            ref={triggerBtnRef}
            {...gesture}
            type="button"
            className="nx-sess-open nx-agent-card-row"
            data-unreachable={!readOnly && unreachable ? "true" : undefined}
            onClick={() => onOpen(member)}
          >
            <span className="nx-agent-ident-wrap">
              <span className="nx-agent-ident">
                <Identicon name={member.name} />
              </span>
              <RemoteMachineMark node={remoteNode} />
              {waitingOnYou ? (
                <span className="nx-agent-waiting-dot" aria-hidden="true" />
              ) : !readOnly && remoteAgent ? (
                <Presence on={isLivePresence(member.presence)} presence={member.presence} />
              ) : !readOnly && !compact ? (
                <span
                  className="nx-av-mark"
                  data-presence={presenceTone}
                  title={member.presence}
                  aria-hidden="true"
                />
              ) : null}
              {!readOnly && compaction ? (
                <span
                  className="nx-rail-compact-badge"
                  data-testid="nexus-rail-compacting-badge"
                  title={compactingTooltip(compaction.trigger)}
                >
                  <span className="nx-compact-spin-xs" aria-hidden="true" />
                </span>
              ) : null}
            </span>
            <span className="nx-sess-stack">
              <span className="nx-sess-title" title={member.name}>
                <span className="nx-sess-title-name">
                  {remoteNode ? (
                    <>
                      {memberShortName(member)}
                      <span
                        className="nx-at-machine"
                        data-testid="nexus-node-badge"
                      >
                        @{remoteNode}
                      </span>
                    </>
                  ) : (
                    member.name
                  )}
                </span>
                {compact && !readOnly && !remoteAgent && !waitingOnYou && (
                  <span className="nx-av-mark" data-presence={presenceTone} title={member.presence} aria-hidden />
                )}
                {!readOnly && waitingCount > 0 ? (
                  <span
                    className="nx-compact-wait nx-rail-compact-wait"
                    data-testid="nexus-rail-waiting-badge"
                    title={waitingMessagesTooltip(waitingCount)}
                  >
                    <Mail className="nx-compact-wait-icon" aria-hidden="true" />
                    <span>{waitingCount}</span>
                  </span>
                ) : null}
              </span>
              {!readOnly && unreachable ? (
                <span
                  className="nx-sess-sub nx-sess-unreachable"
                  data-testid={`nexus-rail-unreachable-${member.name}`}
                  title={agentActivityLine(member)}
                >
                  Unreachable
                </span>

              ) : !readOnly && !remoteAgent && lifecycleDisplay ? (
                <span
                  className={`nx-rail-lifecycle-badge nx-rail-lifecycle-badge--${lifecycleDisplay.tone}`}
                  data-testid={`nexus-rail-lifecycle-${member.agentId ?? member.name}`}
                  title={lifecycleDisplay.detailLabel}
                >
                  {lifecycleDisplay.shortLabel}
                </span>
              ) : !readOnly && !remoteAgent && operatorStopped ? (
                <span
                  className="nx-rail-lifecycle-badge nx-rail-lifecycle-badge--done"
                  data-testid={`nexus-rail-lifecycle-${member.agentId ?? member.name}`}
                  title="Stopped by operator"
                >
                  Stopped
                </span>
              ) : compact ? null : (
                <span
                  className={
                    !readOnly && !inactiveVeto && member.currentWork?.trim()
                      ? "nx-sess-sub nx-sess-activity"
                      : "nx-sess-sub"
                  }
                >
                  {!readOnly && inactiveVeto
                    ? "Offline"
                    : !readOnly && member.currentWork?.trim()
                      ? agentActivityLine(member)
                      : isLivePresence(member.presence)
                        ? working
                          ? "Working"
                          : "Idle"
                        : "Offline"}
                </span>
              )}
            </span>
            {compact && !readOnly && member.jobRole && !unreadMark && !waitingOnYou && (
              <WorkspaceRole jobRole={member.jobRole} />
            )}
            {!readOnly && unreadMark ? (
              unreadMark.kind === "count" ? (
                <span
                  className="nx-rail-unread-pill"
                  aria-label={`${unreadMark.count} unread`}
                >
                  {unreadMark.count}
                </span>
              ) : (
                <span className="nx-rail-unread" aria-label="Unread messages" />
              )
            ) : null}
            {waitingOnYou && <AgentWaitingMark count={waitingRequests} />}
          </button>
        </ContextMenuTrigger>
        </AgentDetailsPeek>
        {/* Keep More, without a competing Radix long-press timer on the row. */}
        {canHold && <ContextMenuTrigger asChild><span hidden ref={menuAnchor} /></ContextMenuTrigger>}
        {!readOnly && (
          <AgentContextMenuContent
            remote={remoteAgent}
            allowRemoteLifecycle={remoteAgent && allowRemoteOwner}
            openMode={remoteOpenMode}
            onOpenInMain={() => onOpenInMain(member)}
            onOpenAsTabInMain={() => onOpenAsTabInMain(member)}
            onOpenInRail={() => onOpenInRail(member)}
            onFloat={() => onOpenInRail(member, true)}
            onOpenDetails={onOpenDetails ? () => onOpenDetails(member) : undefined}
            currentJobRole={member.jobRole}
            onSetJobRole={
              onSetJobRole
                ? (jobRoleId) => {
                    void Promise.resolve(onSetJobRole(member, jobRoleId)).catch(() => undefined);
                  }
                : undefined
            }
            onRestart={onRestart ? () => onRestart(member) : undefined}
            onStop={onStop ? () => onStop(member) : undefined}
            onResume={onResume ? () => onResume(member) : undefined}
            currentRuntimeMode={
              runtime ? classifyRuntimeTransport(runtime.transport) : undefined
            }
            onSwitchMode={
              allowRemoteOwner && runtime && onSwitchModeProp
                ? (nextMode) => onSwitchModeProp(member, nextMode)
                : undefined
            }
            onRename={remoteAgent ? undefined : () => onRename(member)}
            onKill={allowRemoteOwner ? () => onKill(member) : undefined}
            onDelete={allowRemoteOwner ? () => onDelete(member) : undefined}
            onHideFromRail={remoteAgent && onHideFromRail ? () => onHideFromRail(member) : undefined}
          />
        )}
      </ContextMenu>
      {!readOnly && subagents.length > 0 ? (
        <SubagentListPopover
          items={subagents}
          compactCountOnly
          triggerVariant="badge"
          triggerClassName="nx-rail-subagents-badge"
          align="end"
          side="right"
          stopPropagationOnTrigger
          onOpenBriefTasks={onOpenBrief ? () => onOpenBrief(member) : undefined}
          testId={`nexus-rail-subagents-${member.name}`}
        />
      ) : null}
      {!readOnly ? (
        <button
          type="button"
          className="nx-row-kebab"
          aria-label="More agent actions"
          title={`Actions for ${member.name}`}
          onClick={(event) => {
            event.stopPropagation();
            const rect = event.currentTarget.getBoundingClientRect();
            (menuAnchor.current ?? triggerBtnRef.current)?.dispatchEvent(
              new MouseEvent("contextmenu", {
                bubbles: true,
                cancelable: true,
                clientX: rect.left,
                clientY: rect.bottom + 2,
              }),
            );
          }}
        >
          <MoreHorizontal size={13} aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
}, areAgentRowPropsEqual);

type ChannelRowProps = {
  name: string;
  /** The connected Gateway, so the row's peek reads this channel there. */
  peekScope?: ReferenceScopeValue | null;
  memberCount: number;
  unreadMark?: RailUnreadMark | null;
  readOnly?: boolean;
  renaming: RenameState;
  onOpen: (name: string) => void;
  onOpenMenu: (name: string, x: number, y: number, triggerEl: HTMLElement | null) => void;
  onContextMenu: (name: string, event: ReactMouseEvent) => void;
  onRenameValue: (name: string, value: string) => void;
  onRenameKeyDown: KeyboardEventHandler<HTMLInputElement>;
  onRenameBlur: () => void;
};

function areChannelRowPropsEqual(
  prev: ChannelRowProps,
  next: ChannelRowProps,
): boolean {
  return (
    prev.name === next.name &&
    prev.peekScope === next.peekScope &&
    prev.memberCount === next.memberCount &&
    sameUnreadMark(prev.unreadMark, next.unreadMark) &&
    prev.readOnly === next.readOnly &&
    prev.renaming === next.renaming &&
    prev.onOpen === next.onOpen &&
    prev.onOpenMenu === next.onOpenMenu &&
    prev.onContextMenu === next.onContextMenu &&
    prev.onRenameValue === next.onRenameValue &&
    prev.onRenameKeyDown === next.onRenameKeyDown &&
    prev.onRenameBlur === next.onRenameBlur
  );
}

const ChannelRow = memo(function ChannelRow({
  name,
  peekScope = null,
  memberCount,
  unreadMark = null,
  readOnly = false,
  renaming,
  onOpen,
  onOpenMenu,
  onContextMenu,
  onRenameValue,
  onRenameKeyDown,
  onRenameBlur,
}: ChannelRowProps) {
  const phone = usePhoneLayout();
  if (renaming?.name === name) {
    const errorId = `nx-chan-rename-error-${name}`;
    return (
      <div className="nx-chan-row nx-chan-row-edit" data-nxv-ch={name}>
        <span className="nx-hash">#</span>
        <span className="nx-agent-rename-stack">
          <input
            autoFocus
            className="nx-rename-input"
            aria-label={`Rename ${name}`}
            aria-invalid={renaming.fieldError ? true : undefined}
            aria-describedby={renaming.fieldError ? errorId : undefined}
            value={renaming.value}
            disabled={renaming.busy}
            onChange={(event) => onRenameValue(name, event.target.value)}
            onKeyDown={onRenameKeyDown}
            onBlur={onRenameBlur}
          />
          {renaming.fieldError ? (
            <span id={errorId} className="nx-rename-error" role="alert">
              {renaming.fieldError}
            </span>
          ) : null}
          {renaming.formError ? (
            <span className="nx-rename-error" role="alert">
              {renaming.formError}
            </span>
          ) : null}
        </span>
      </div>
    );
  }
  // Hovering a channel peeks at its latest messages (Owner: every chip peeks); click still opens it.
  // B-039: Unread dot when unseen; member count in the same trailing slot otherwise.
  return (
    <div className="nx-chan-item">
      <PeekFor channel={phone ? undefined : name} scope={peekScope}>
        <button
          type="button"
          className="nx-chan-row"
          data-nxv-ch={name}
          onClick={() => onOpen(name)}
          onContextMenu={(event) => readOnly ? event.preventDefault() : onContextMenu(name, event)}
        >
          <span className="nx-hash">#</span>
          <span className="nx-name">{name}</span>
          {!readOnly && unreadMark ? (
            <span
              className="nx-rail-unread nx-chan-unread"
              aria-label={
                unreadMark.kind === "count"
                  ? `${unreadMark.count} unread`
                  : "Unread messages"
              }
            />
          ) : (
            <span className="nx-rail-count">{memberCount}</span>
          )}
        </button>
      </PeekFor>
      {!readOnly ? (
        <button
          type="button"
          className="nx-row-kebab"
          aria-label="More channel actions"
          title={`Actions for #${name}`}
          onClick={(event) => {
            event.stopPropagation();
            const trigger = event.currentTarget;
            const rect = trigger.getBoundingClientRect();
            onOpenMenu(name, rect.left, rect.bottom + 2, trigger);
          }}
        >
          <MoreHorizontal size={13} aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
}, areChannelRowPropsEqual);

function ChannelContextMenu({
  menu,
  onDismiss,
  onOpen,
  onOpenAsTabInMain,
  onOpenInRail,
  onRename,
  onEdit,
  onArchive,
  onDelete,
}: {
  menu: Exclude<ChannelMenu, null>;
  onDismiss: () => void;
  onOpen: () => void;
  /** T-910 r2.1: the same open as a deliberate tab beside main's one thing. */
  onOpenAsTabInMain: () => void;
  onOpenInRail?: () => void;
  onRename: () => void;
  onEdit: () => void;
  onArchive: () => void;
  onDelete: () => void;
}) {
  const menuRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const first = menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]');
    first?.focus();
  }, [menu.name, menu.x, menu.y]);

  const handleKeyDown: KeyboardEventHandler<HTMLDivElement> = (event) => {
    const items = Array.from(
      menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [],
    );
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onDismiss();
      return;
    }
    if (items.length === 0) return;
    const currentIndex = items.findIndex((item) => item === document.activeElement);
    if (event.key === "ArrowDown" || (event.key === "Tab" && !event.shiftKey)) {
      event.preventDefault();
      const next = items[(currentIndex + 1 + items.length) % items.length];
      next?.focus();
    } else if (event.key === "ArrowUp" || (event.key === "Tab" && event.shiftKey)) {
      event.preventDefault();
      const prev = items[(currentIndex - 1 + items.length) % items.length];
      prev?.focus();
    } else if (event.key === "Home") {
      event.preventDefault();
      items[0]?.focus();
    } else if (event.key === "End") {
      event.preventDefault();
      items[items.length - 1]?.focus();
    }
  };

  const width = globalThis.window?.innerWidth ?? 1000;
  const height = globalThis.window?.innerHeight ?? 700;
  const left = Math.max(8, Math.min(menu.x, width - 188));
  const top = Math.max(8, Math.min(menu.y, height - 160));
  return (
    <div
      ref={menuRef}
      className="nx-menu"
      role="menu"
      aria-label={`Actions for #${menu.name}`}
      style={{ left, top }}
      onClick={(event) => event.stopPropagation()}
      onKeyDown={handleKeyDown}
    >
      <button
        type="button"
        className="nx-menu-item nx-menu-item-l"
        role="menuitem"
        onClick={onOpen}
      >
        Open channel
      </button>
      {/* T-910 r2 (Owner): the same open, tabbed in beside main's one thing. */}
      <button
        type="button"
        className="nx-menu-item nx-menu-item-l"
        role="menuitem"
        onClick={onOpenAsTabInMain}
      >
        Open as tab in main
      </button>
      {onOpenInRail ? (
        <button
          type="button"
          className="nx-menu-item nx-menu-item-l"
          role="menuitem"
          data-desktop-rail-action=""
          onClick={onOpenInRail}
        >
          Open in right rail
        </button>
      ) : null}
      <button
        type="button"
        className="nx-menu-item nx-menu-item-l"
        role="menuitem"
        onClick={onRename}
      >
        Rename channel
      </button>
      <button
        type="button"
        className="nx-menu-item nx-menu-item-l"
        role="menuitem"
        onClick={onEdit}
      >
        Edit channel…
      </button>
      <button
        type="button"
        className="nx-menu-item nx-menu-item-l"
        role="menuitem"
        onClick={onArchive}
      >
        Archive channel
      </button>
      <button
        type="button"
        className="nx-menu-item nx-menu-item-l nx-menu-item-danger"
        role="menuitem"
        onClick={onDelete}
      >
        Delete channel
      </button>
    </div>
  );
}

/** The filter menu keeps at least this much height on screen before it scrolls. */
const FILTER_MENU_MIN_HEIGHT = 160;

type RemoteFilterControls = {
  prefs: RemoteRailView;
  hasRemoteMembers: boolean;
  onHideAll: (hidden: boolean) => void;
  onShowNode: (node: string) => void;
  onShowAgent: (key: string) => void;
};

function AgentFilterMenu({
  filter,
  menu,
  onChange,
  remote,
}: {
  filter: AgentRailFilter;
  menu: Pick<Exclude<FilterMenu, null>, "x" | "y">;
  onChange: (patch: Partial<AgentRailFilter>) => void;
  remote?: RemoteFilterControls;
}) {
  const showRemote =
    remote &&
    (remote.hasRemoteMembers ||
      remote.prefs.hideAll ||
      remote.prefs.hiddenNodes.length > 0 ||
      remote.prefs.hiddenAgents.length > 0);
  const width = globalThis.window?.innerWidth ?? 1000;
  const height = globalThis.window?.innerHeight ?? 700;
  const left = Math.max(8, Math.min(menu.x, width - 194));
  // T-960: the menu stays inside the window and scrolls when its restore
  // list is long, so every "Show …" stays reachable.
  const top = Math.max(8, Math.min(menu.y, height - FILTER_MENU_MIN_HEIGHT - 8));
  const maxHeight = Math.max(0, height - top - 8);
  return (
    <div
      className="nx-menu nx-filtermenu"
      role="menu"
      aria-label="Filter agents"
      style={{ left, top, maxHeight }}
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        const items = Array.from(
          event.currentTarget.querySelectorAll<HTMLElement>(
            '[role="menuitem"], [role="menuitemradio"]',
          ),
        );
        if (items.length === 0) return;
        const index = items.findIndex((item) => item === document.activeElement);
        let next: HTMLElement | undefined;
        if (event.key === "ArrowDown") next = items[(index + 1 + items.length) % items.length];
        else if (event.key === "ArrowUp") next = items[(index - 1 + items.length) % items.length];
        else if (event.key === "Home") next = items[0];
        else if (event.key === "End") next = items[items.length - 1];
        if (!next) return;
        event.preventDefault();
        next.focus();
        next.scrollIntoView?.({ block: "nearest" });
      }}
    >
      <FilterSegment label="Harness">
        {(["all", "codex", "claude", "opencode"] as const).map((value) => (
          <FilterOption
            key={value}
            label={value === "all" ? "All" : value}
            selected={filter.harness === value}
            onClick={() => onChange({ harness: value })}
          />
        ))}
      </FilterSegment>
      <FilterSegment label="Presence">
        {(["all", "online"] as const).map((value) => (
          <FilterOption
            key={value}
            label={value === "all" ? "All" : "Online"}
            selected={filter.presence === value}
            onClick={() => onChange({ presence: value })}
          />
        ))}
      </FilterSegment>
      <FilterSegment label="Sort">
        {(["az", "za"] as const).map((value) => (
          <FilterOption
            key={value}
            label={value === "az" ? "A–Z" : "Z–A"}
            selected={filter.sort === value}
            onClick={() => onChange({ sort: value })}
          />
        ))}
      </FilterSegment>
      {showRemote ? (
        <>
          <div className="nx-menu-head">Remote agents</div>
          {remote.prefs.hideAll ? (
            <button
              type="button"
              className="nx-menu-item nx-menu-item-l"
              role="menuitem"
              onClick={() => remote.onHideAll(false)}
            >
              Show remote agents
            </button>
          ) : (
            <button
              type="button"
              className="nx-menu-item nx-menu-item-l"
              role="menuitem"
              onClick={() => remote.onHideAll(true)}
            >
              Hide remote agents
            </button>
          )}
          {remote.prefs.hiddenNodes.map((node) => (
            <button
              key={`node:${node}`}
              type="button"
              className="nx-menu-item nx-menu-item-l"
              role="menuitem"
              onClick={() => remote.onShowNode(node)}
            >
              Show {node}
            </button>
          ))}
          {remote.prefs.hiddenAgents.map((agent) => (
            <button
              key={`agent:${agent.key}`}
              type="button"
              className="nx-menu-item nx-menu-item-l"
              role="menuitem"
              onClick={() => remote.onShowAgent(agent.key)}
            >
              Show {agent.label}
            </button>
          ))}
        </>
      ) : null}
    </div>
  );
}

/** T-960: a node's header in the Agents list; the chevron folds its rows. */
function RemoteGroupHead({
  label: nodeLabel,
  count,
  open,
  controlsId,
  onToggle,
  onOpenMenu,
}: {
  label: string;
  count: number;
  open: boolean;
  controlsId: string;
  onToggle: () => void;
  onOpenMenu: (x: number, y: number, triggerEl: HTMLElement | null) => void;
}) {
  const label = `Remote · ${nodeLabel}`;
  return (
    <div
      className="nx-rail-glabel nx-rail-sublabel nx-rail-remote-head"
      data-testid={`nexus-rail-remote-head-${nodeLabel}`}
    >
      <button
        type="button"
        className="nx-rail-remote-toggle"
        aria-expanded={open}
        aria-controls={open ? controlsId : undefined}
        onClick={onToggle}
      >
        {open ? (
          <ChevronDown size={12} aria-hidden="true" />
        ) : (
          <ChevronRight size={12} aria-hidden="true" />
        )}
        <span className="nx-fold-label">{label}</span>
      </button>
      <span className="nx-count">{count}</span>
      <button
        type="button"
        className="nx-row-kebab nx-rail-remote-kebab"
        aria-label={`Actions for ${label}`}
        title={`Actions for ${label}`}
        onClick={(event) => {
          event.stopPropagation();
          const rect = event.currentTarget.getBoundingClientRect();
          onOpenMenu(rect.left, rect.bottom + 2, event.currentTarget);
        }}
      >
        <MoreHorizontal size={13} aria-hidden="true" />
      </button>
    </div>
  );
}

function RemoteGroupMenu({
  menu,
  label,
  canHideNode,
  onDismiss,
  onHideNode,
  onHideAll,
}: {
  menu: Exclude<GroupMenu, null>;
  label: string;
  canHideNode: boolean;
  onDismiss: () => void;
  onHideNode: () => void;
  onHideAll: () => void;
}) {
  const menuRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
  }, [menu.node, menu.x, menu.y]);
  const width = globalThis.window?.innerWidth ?? 1000;
  const height = globalThis.window?.innerHeight ?? 700;
  const left = Math.max(8, Math.min(menu.x, width - 188));
  const top = Math.max(8, Math.min(menu.y, height - 100));
  return (
    <div
      ref={menuRef}
      className="nx-menu"
      role="menu"
      aria-label={`Actions for Remote · ${label}`}
      style={{ left, top }}
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        const items = Array.from(
          menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [],
        );
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onDismiss();
          return;
        }
        if (items.length === 0) return;
        const index = items.findIndex((item) => item === document.activeElement);
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          const step = event.key === "ArrowDown" ? 1 : -1;
          items[(index + step + items.length) % items.length]?.focus();
        }
      }}
    >
      {canHideNode ? (
        <button
          type="button"
          className="nx-menu-item nx-menu-item-l"
          role="menuitem"
          onClick={onHideNode}
        >
          Hide {label}
        </button>
      ) : null}
      <button
        type="button"
        className="nx-menu-item nx-menu-item-l"
        role="menuitem"
        onClick={onHideAll}
      >
        Hide remote agents
      </button>
    </div>
  );
}

function FilterSegment({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <>
      <div className="nx-menu-head">{label}</div>
      <div className="nx-fm-seg">{children}</div>
    </>
  );
}

function FilterOption({
  label,
  selected,
  onClick,
}: {
  label: string;
  selected: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className="nx-fm-opt"
      role="menuitemradio"
      aria-checked={selected}
      data-on={selected}
      onClick={onClick}
    >
      {label}
    </button>
  );
}

function SectionHead({
  label,
  count,
  waitingRequests = 0,
  action,
}: {
  label: string;
  count?: number;
  waitingRequests?: number;
  action?: ReactNode;
}) {
  return (
    <div className="nx-rail-glabel">
      <span className="nx-fold-label">{label}</span>
      {count !== undefined ? <span className="nx-count">{count}</span> : null}
      {waitingRequests > 0 && (
        <span className="nx-agent-waiting-total" role="img" aria-label={`${waitingRequests} waiting ${waitingRequests === 1 ? "request" : "requests"}`}>
          {waitingRequests}
        </span>
      )}
      <span className="nx-rail-glabel-actions">{action}</span>
    </div>
  );
}

function errorMessage(error: unknown): string {
  const formatted = formatNewChannelError(error);
  return formatted.fieldError ?? formatted.formError ?? "Action failed";
}
