// The Nexus rail section — flat sections (Channels · Agents) filling the ⬡
// domain panel of the collapsible-spine rail. The spine icon
// IS the "Nexus" grouping, so the old chevron folds are gone: both sections
// are always open and scroll INDEPENDENTLY (threads and agents get their own
// scrollbar), splitting the full panel height. Until canonical project runtime
// links are passed into this rail contribution, channels stay in the truthful
// global group. Each Agent row opens the agent's SESSION (the operator's direct
// line; there are no DMs).
import { createPortal } from "react-dom";
import { Button } from "@/ui/design/primitives/controls";
import { ModalDialog } from "@/ui/design/patterns/frames";
import type { RailRenderProps } from "@lens/plugin";
import { Spinner } from "@/ui/design/primitives/display/Spinner";
import { resolveJobRole, useJobRoles } from "@/stores/workbench/appChrome/jobRolesSettings";
import { PhoneSign } from "@/ui/design/patterns/phone";
import { usePhonePlace } from "@/ui/workbench/frame/phonePlaces";
import { usePhoneLayout, usePhonePeekGesture } from "@/ui/design/utils/phonePeek";
import { resolveAgentActivity } from "../agentActivity";
import { requestAgentSheet } from "../agentSheetIntent";
import { openRosterAgent } from "../openRosterAgent";
import {
  memo,
  startTransition,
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
import { ChevronDown, ChevronLeft, ChevronRight, Funnel, Mail, MoreHorizontal, Pin, PinOff, Plus, RefreshCw, Search, Tag, Users, X } from "lucide-react";
import { useWorkspaceSectionCount, useWorkspaceSectionSearch } from "@/plugin/workspaceSectionDoor";
import { useWorkspaceArrangement, WorkspaceGroup } from "@/plugin/workspaceArrangement";
import { useSteadyOrder, workingSessions } from "../railOrder";
import "../railArranged.css";
import {
  ContextMenu,
  ContextMenuTrigger,
  useOpenMenuActions,
  openButtonHandlers,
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
import { SignInRequiredMark } from "./SignInRequiredMark";
import { ChannelActionsSheet, MachineActionsSheet } from "./RailPages";
import { useRestartConfirm } from "./RestartAgentSheet";
import { formatAgentActionError } from "../lifecycleErrors";
import { memberBinding } from "./AgentActionsMenu";
import { openProfile } from "./NexusDirectory";
import { openMachineInSettingsCommand } from "../nexusSettingsCommands";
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
  agentActivityLine,
  filterAndSortMembers,
  groupUnlinkedThreads,
  isHumanMember,
  isLivePresence,
  isRemoteMember,
  isUnreachablePresence,
  memberShortName,
  remoteMachineUnreachableLabel,
  remoteNodeOf,
  resolveAgentLiveSubagents,
  SIGN_IN_REQUIRED_LABEL,
  agentMembers,
  visibleMembers,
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
  canHideRemoteNode,
  groupRailMembers,
  hideRemoteAgent,
  remoteAgentRailKey,
  remoteGroupLabel,
  remoteRailView,
  setRemoteGroupOpen,
  setRemoteHideAll,
  setRemoteNodeHidden,
  type RemoteRailPrefs,
  type RemoteRailView,
} from "../railRemoteGroups";
import { useAgentRailFilter, useRemoteRailPrefs } from "../railPrefs";
import { Identicon } from "../identicon";
import { classifyRuntimeTransport } from "../sessionRuntimeMode";
import { formatHarnessLabel, HarnessMark } from "./HarnessMark";
import { AgentWaitingMark, Presence, RemoteMachineMark } from "../shared";
import { agentAttentionEndpoint, laneWaitingCount, subscribeLaneAttention, useLaneWaitingCount } from "../laneAttention";
import {
  countWaitingMessagesDuringCompaction,
  type NexusCompactionEpisode,
} from "../sessionStreamStore";
import {
  CompactElapsed,
  compactingTooltip,
  findExactRuntimeForMember,
  isRuntimeCompactionLive,
  waitingMessagesTooltip,
} from "./CompactingStrip";

const NOOP_SUBSCRIBE = () => () => {};

type ChannelMenu = {
  name: string;
  x: number;
  y: number;
  triggerEl?: HTMLElement | null;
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
const EMPTY_MEMBERS: readonly NexusMember[] = [];
const EMPTY_SUBAGENTS: readonly NexusSubagent[] = [];

const WORKSPACE_LIMIT = 3;
/** Rows of a group of the arranged rail before "n more". */
const PINNED_SHOWN = 8;
const OTHERS_SHOWN = 10;
const CHANNELS_SHOWN = 8;
const TALKED_TO_KEY = "rail-talked-to";
const TALKED_TO_KEPT = 24;
const PINNED_KEY = "rail-pinned-agents";
const PINNED_DRAG = "application/x-lens-pinned-agent";

type WorkspaceSelection = {
  mode: string;
  target: string;
  agentId?: string;
  sessionId?: string;
};

/** The conversation open in main, passed by the Workspace rail. */
function workspaceSelection(params: RailRenderProps["params"]): WorkspaceSelection | null {
  const mode = params?.activeMode;
  const target = params?.activeTarget;
  if (typeof mode !== "string" || typeof target !== "string" || !mode || !target) return null;
  const agentId = typeof params?.activeAgentId === "string" ? params.activeAgentId : undefined;
  const sessionId = typeof params?.activeSessionId === "string" ? params.activeSessionId : undefined;
  return { mode, target, agentId, sessionId };
}

function isSelectedMember(selection: WorkspaceSelection | null, member: NexusMember): boolean {
  if (!selection || selection.mode === "thread") return false;
  if (selection.agentId && selection.sessionId) {
    return member.agentId === selection.agentId && member.sessionId === selection.sessionId;
  }
  return member.name === selection.target;
}

export function makeRailSection(ui: NexusUi) {
  return function NexusRailSection({ params }: RailRenderProps = {}) {
    // The full Nexus panel and each Workspace section share the exact same
    // rows, authority checks, peeks and open actions. Only the shell changes.
    const showAgents = params?.workspaceSection !== "channels";
    const showChannels = params?.workspaceSection !== "agents" && params?.workspaceSection !== "people";
    const folded = params?.workspaceSection === "people";
    const compact = folded || !showAgents || !showChannels;
    const selection = compact ? workspaceSelection(params) : null;
    // A rail that owns the headings, the search and how much of a long list shows.
    const arrangement = useWorkspaceArrangement();
    const [expanded, setExpanded] = useState(false);
    const [agentQuery, setAgentQuery] = useState("");
    // On the phone the search and the filter stand in the head of the drawer.
    const [searching, setSearching] = useState(false);
    const drawerSigns = usePhonePlace("drawer");
    const limit = compact && !expanded && !arrangement ? WORKSPACE_LIMIT : undefined;
    const [filter] = useAgentRailFilter(ui.ctx.storage);
    // Unless filtering by online presence, subscribe only to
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
    // Rows peek at their agent or channel on the connected Gateway (Operator: every chip peeks).
    const peekGateway = snapshot.status?.connected === true ? snapshot.status.gatewayUrl ?? null : null;
    const peekScope = useMemo<ReferenceScopeValue | null>(() => (peekGateway ? { gateway: peekGateway } : null), [peekGateway]);
    const [modalOpen, setModalOpen] = useState(false);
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
    const [channelSheet, setChannelSheet] = useState<string | null>(null);
    const [machineSheet, setMachineSheet] = useState<string | null>(null);
    const [renaming, setRenaming] = useState<RenameState>(null);
    const [deleting, setDeleting] = useState<DeleteState>(null);
    const renameDone = useRef(false);
    const rosterCurrent = isRosterCurrentForAuthority(snapshot);
    const rosterPending = !rosterCurrent && !offline && !snapshot.errors.members && !snapshot.errors.status &&
      (snapshot.status?.connected !== false || !!snapshot.localStarting || !!snapshot.bootGateway);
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
    // remote groups, their open state and what is hidden from the
    // rail live with the filter in plugin storage, so they survive restarts.
    const [remotePrefs, updateRemotePrefs] = useRemoteRailPrefs(ui.ctx.storage);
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
        setGroupMenu(null);
      };
      const closeOnEscape = (event: KeyboardEvent) => {
        if (event.key === "Escape") {
          if (channelMenuRef.current) {
            dismissChannelMenu(true);
          }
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

    // The rail is drawn with every press of a tab; who is in it changes only with the roster.
    const members = useMemo(
      () => showAgents ? agentMembers(snapshot.members, snapshot.runtimes) : visibleMembers(snapshot.members),
      [showAgents, snapshot.members, snapshot.runtimes],
    );
    const awaitingRoster = showAgents && !rosterCurrent && members.length === 0;
    const filteredMembers = useMemo(
      () => showAgents ? filterAndSortMembers(snapshot.members, filter, snapshot.runtimes) : [],
      [filter, showAgents, snapshot.members, snapshot.runtimes],
    );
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
    const railGroups = groupRailMembers(filteredMembers, remoteView);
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
    // An agent waiting on you always has a seat in the Workspace.
    const waitingLanes = useSyncExternalStore(
      compact && showAgents && !offline ? subscribeLaneAttention : NOOP_SUBSCRIBE,
      () => compact && showAgents && !offline
        ? railGroups.local.filter(member => laneWaitingCount(agentAttentionEndpoint(peekGateway, member)) > 0)
            .map(member => member.sessionId).join(" ")
        : "",
      () => "",
    );
    const waiting = waitingLanes ? waitingLanes.split(" ") : [];
    const pins = useAgentPins(ui.ctx.storage);
    const { pinned, others } = useAgentSeats(
      compact && showAgents ? railGroups.local : EMPTY_MEMBERS,
      pins.ids,
      ui.ctx.storage,
      (member) => isSelectedMember(selection, member),
      (member) => waiting.includes(member.sessionId),
    );
    const openSearch = useCallback(() => setExpanded(true), []);
    // Picking someone from All agents gives them a seat and closes the list.
    const openLane = selection ? `${selection.mode}:${selection.target}:${selection.sessionId ?? ""}` : "";
    useEffect(() => {
      setExpanded(false);
      setAgentQuery("");
    }, [openLane]);
    const archivedThreadNames = showChannels ? ui.archivedThreadNames() : null;
    const visibleThreads = archivedThreadNames
      ? snapshot.threads.filter((thread) => !archivedThreadNames.has(thread.name))
      : [];
    const groups = groupUnlinkedThreads(visibleThreads.slice(0, limit));
    // Only so many are asked for: those the person keeps at the top come first.
    const trackedMembers = !showAgents ? [] : arrangement && pinned.length
      ? [...pinned, ...members.filter((member) => !pinned.includes(member))] : members;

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

    // Navigation only (see openRosterAgent): the linked conversation waits for the actual roster.
    const previewAgent = useCallback((member: NexusMember) => {
      if (!previewGateway) return;
      openRosterAgent(ui, member, {
        gatewayUrl: null, sourceEpoch: capturedSourceEpoch, offline: false, previewGateway,
      });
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
      const { offline: isOffline, peekGateway: gateway, capturedSourceEpoch: sourceEpoch } =
        agentLatestRef.current;
      openRosterAgent(ui, member, { gatewayUrl: gateway, sourceEpoch, offline: isOffline });
    }, [ui]);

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

    // the same open as a deliberate tab beside main's one thing.
    const handleOpenAgentAsTabInMain = useCallback((member: NexusMember) => {
      const target = resolveMemberOpenTarget(member);
      if (!target) return;
      ui.openAgentSession(target.name, target.authority, { asTab: true });
    }, [resolveMemberOpenTarget, ui]);

    const handleOpenAgentInRail = useCallback((member: NexusMember) => {
      const target = resolveMemberOpenTarget(member);
      if (!target) return;
      if (typeof ui.openAgentSessionInRail === "function") {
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

    const [lifecycleActionError, setLifecycleActionError] = useState<string | null>(null);
    const restartConfirm = useRestartConfirm(
      async (member) => {
        setLifecycleActionError(null);
        await ui.runAgentLifecycleAction!(member, "restart");
      },
      (member) => ui.openAgentSession(member.name, memberBinding(member)),
    );
    const requestRestart = restartConfirm.request;
    const handleRestartAgent = useCallback(
      (member: NexusMember) => requestRestart(member),
      [requestRestart],
    );

    const handleStopAgent = useCallback((member: NexusMember) => {
      if (!ui.runAgentLifecycleAction) return;
      setLifecycleActionError(null);
      void ui.runAgentLifecycleAction(member, "stop").catch((error: unknown) => {
        const formatted = formatAgentActionError({
          action: "stop",
          agentName: member.name,
          error,
        });
        setLifecycleActionError(formatted.message);
      });
    }, [ui]);

    const handleResumeAgent = useCallback((member: NexusMember) => {
      if (!ui.runAgentLifecycleAction) return;
      setLifecycleActionError(null);
      void ui.runAgentLifecycleAction(member, "resume").catch((error: unknown) => {
        const formatted = formatAgentActionError({
          action: "resume",
          agentName: member.name,
          error,
        });
        setLifecycleActionError(formatted.message);
      });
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

    const handleOpenAgentProfile = useCallback(
      (member: NexusMember) => openProfile(ui, member),
      [ui],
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

    const handleOpenChannel = useCallback((name: string, asTab = false) => {
      if (ui.store.phoneRosterPreviewGateway) return;
      if (asTab) ui.openConversation("thread", name, undefined, { asTab: true });
      else ui.openConversation("thread", name);
    }, [ui]);

    // the row's ⋯ opens the Channel actions sheet; right-click keeps
    // the full menu (open as tab, in the right rail, edit, delete).
    const handleOpenChannelMenu = useCallback(
      (name: string) => {
        if (agentLatestRef.current.offline) return;
        setChannelMenu(null);
        setChannelSheet(name);
      },
      [],
    );

    const handleChannelContextMenu = useCallback(
      (name: string, event: ReactMouseEvent) => {
        event.preventDefault();
        if (agentLatestRef.current.offline) return;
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
          arranged={!!arrangement}
          selected={isSelectedMember(selection, member)}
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
          lifecycleTracker={ui.agentLifecycle}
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
          onOpenProfile={handleOpenAgentProfile}
          questions={ui.hookRequests}
          pinned={compact && !!member.agentId && pins.ids.includes(member.agentId)}
          onPin={compact && !isRemoteMember(member) ? pins.toggle : undefined}
          onNudgePin={compact ? pins.nudge : undefined}
          onDropPin={compact ? pins.moveTo : undefined}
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

    const atWork = useSyncExternalStore(
      arrangement && showAgents ? ui.store.subscribe : NOOP_SUBSCRIBE,
      () => (arrangement && showAgents ? workingSessions(ui.store.getSnapshot().members) : ""),
      () => "",
    );
    const unseen = (member: NexusMember) => Boolean(
      unreadTracker && peekGateway && !agentActionsDisabled && member.agentId && member.sessionId &&
      unreadTracker.mark(peekGateway, { kind: "agent", agentId: member.agentId, sessionId: member.sessionId }),
    );
    const everybodyElse = useSteadyOrder(
      arrangement && showAgents ? railGroups.local.filter((member) => !pinned.includes(member)) : EMPTY_MEMBERS,
      atWork, unseen,
      (member) => waiting.includes(member.sessionId),
      (member) => isSelectedMember(selection, member),
    );

    const count = showAgents ? railGroups.local.length : visibleThreads.length;
    useWorkspaceSectionCount(compact && !awaitingRoster ? (showAgents ? members.length : visibleThreads.length) : null);
    useWorkspaceSectionSearch(compact && showAgents && railGroups.local.length > 0 ? "Search agents" : null, openSearch);
    // Workspace Agents: a seat for each agent that matters now, or all of them.
    const phone = usePhoneLayout();
    const everyone = compact && showAgents && expanded && !folded;
    const query = everyone || !compact ? agentQuery.trim().toLowerCase() : "";
    const matches = (member: NexusMember) => member.name.toLowerCase().includes(query);
    const matching = query ? railGroups.local.filter(matches) : railGroups.local;
    // Linked machines are searched too, and open to show what was found.
    const machines = query
      ? railGroups.groups.flatMap((group) => {
          const found = group.members.filter(matches);
          return found.length ? [{ ...group, members: found, open: true }] : [];
        })
      : railGroups.groups;
    const online = matching.filter((member) => isLivePresence(member.presence));
    const away = matching.filter((member) => !isLivePresence(member.presence));
    const more = railGroups.local.length - pinned.length - others.length;
    const closeEveryone = () => {
      setAgentQuery("");
      setExpanded(false);
    };
    const openAgentsPage = () => ui.ctx.nav.openSurface("nexus-agents", {}, { title: "Agents" });
    const openFilters = () => ui.ctx.nav.openSurface("nexus", { view: "filters" }, { title: "Nexus" });
    const filtered = filter.harness !== "all" || filter.presence !== "all" || filter.sort !== "az" ||
      remoteView.hideAll || remoteView.hiddenNodes.length > 0 || remoteView.hiddenAgents.length > 0;
    const find = (
    <label className="nx-ws-find">
      <Search aria-hidden="true" />
      <input
        type="search"
        autoFocus={compact ? !phone : phone}
        aria-label="Search agents"
        placeholder="Search agents"
        value={agentQuery}
        onChange={(event) => setAgentQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Escape") return;
          event.preventDefault();
          if (agentQuery) setAgentQuery("");
          else if (compact) closeEveryone();
        }}
      />
      {agentQuery && (
        <button type="button" aria-label="Clear search" onClick={() => setAgentQuery("")}>
          <X aria-hidden="true" />
        </button>
      )}
    </label>
    );
    const overflow = compact && !showAgents && count > WORKSPACE_LIMIT && (
      <button
        type="button"
        className="nx-workspace-more"
        aria-expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
      >
        {expanded ? "Show fewer" : `Show all ${count}`}
        {expanded ? <ChevronDown aria-hidden="true" /> : <ChevronRight aria-hidden="true" />}
      </button>
    );

    const channelRow = (thread: (typeof visibleThreads)[number]) => {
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
                      arranged={!!arrangement}
                      active={selection?.mode === "thread" && selection.target === thread.name}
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
                };
    const remoteMachines = (groups: typeof railGroups.groups) => groups.map((group) => {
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
                    onOpenMenu={() => {
                      setChannelMenu(null);
                      setGroupMenu(null);
                      setMachineSheet(group.node);
                    }}
                    onContextMenu={(x, y, triggerEl) => {
                      setChannelMenu(null);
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
            });
    const overlays = <>
        {lifecycleActionError ? (
          <div role="alert" className="nx-rail-empty">
            <span>{lifecycleActionError}</span>
            <button
              type="button"
              className="nx-rail-retry"
              onClick={() => setLifecycleActionError(null)}
            >
              Dismiss
            </button>
          </div>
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
        {!offline && channelSheet ? (
          <ChannelActionsSheet
            ui={ui}
            name={channelSheet}
            onClose={() => setChannelSheet(null)}
          />
        ) : null}
        {!offline && machineSheet ? (
          <MachineActionsSheet
            ui={ui}
            node={machineSheet}
            label={remoteGroupLabel(machineSheet)}
            members={members.filter((m) => remoteNodeOf(m) === machineSheet)}
            onClose={() => setMachineSheet(null)}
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
    </>;
    /** Everybody, in the two groups of the rail: those kept at the top, and the others by what they have to say. */
    const arrangedAgents = () => {
      const { query: words, folded: strip, shows, room } = arrangement!;
      const named = (member: NexusMember) => !words || member.name.toLowerCase().includes(words);
      const kept = pinned.filter(named);
      const others = everybodyElse.filter(named);
      const keptShown = kept.slice(0, room("pinned", kept.length, PINNED_SHOWN));
      const othersShown = others.slice(0, room("rest", others.length, OTHERS_SHOWN));
      // The open agent is always in sight.
      const open = others.find((member) => isSelectedMember(selection, member));
      if (open && !othersShown.includes(open)) othersShown[othersShown.length - 1] = open;
      const found = railGroups.groups.flatMap((group) => {
        const those = group.members.filter(named);
        return those.length ? [words ? { ...group, members: those, open: true } : group] : [];
      });
      const narrowed = filter.harness !== "all" || filter.presence !== "all" || filter.sort !== "az" ||
        remoteView.hideAll || remoteView.hiddenNodes.length > 0 || remoteView.hiddenAgents.length > 0;
      const say = strip || words ? null
        : rosterPending ? <div className="nx-rail-coming"><Spinner aria-label="Loading agents" /></div>
        : awaitingRoster ? <div className="nx-rail-empty">
            <span>{snapshot.errors.members ? "Could not read agents." : "Agents unavailable."}</span>
            {snapshot.errors.members ? <button type="button" className="nx-rail-retry" onClick={() => void ui.store.refresh()}>Try again</button> : null}
          </div>
        : members.length ? null : <div className="nx-rail-empty">Your agents will be here. New session makes the first one.</div>;
      return <>
        {strip && awaitingRoster && snapshot.errors.members ? (
          <button type="button" className="lens-lr-key" aria-label="Could not read agents. Try again"
            title="Could not read agents. Try again" onClick={() => void ui.store.refresh()}>
            <RefreshCw aria-hidden />
          </button>
        ) : null}
        {shows("pinned") && (kept.length > 0 || !words) && (
          <WorkspaceGroup id="pinned" title="Pinned" total={kept.length} shown={keptShown.length} word="pinned">
            {keptShown.map((member) => renderMember(member))}
            {kept.length || strip ? null : say ?? <div className="nx-rail-empty">Pin somebody, and they stay here.</div>}
          </WorkspaceGroup>
        )}
        {shows("rest") && (others.length > 0 || found.length > 0 || !words) && (
          <WorkspaceGroup id="rest" title="Everybody else" total={others.length} shown={othersShown.length}
            actions={[{ id: "new", label: "New agent", Icon: Plus, disabled: offline || Boolean(previewGateway), run: () => ui.ctx.nav.openSurface("nexus", { view: "new-agent" }, { title: "New chat" }) },
              { id: "filter", label: "Filter agents", Icon: Funnel, on: narrowed, run: () => ui.ctx.nav.openSurface("nexus", { view: "filters" }, { title: "Nexus" }) }]}>
            {othersShown.map((member) => renderMember(member))}
            {others.length || found.length || strip || words || (say && shows("pinned") && !kept.length) ? null
              : say ?? (filteredMembers.length ? null : <div className="nx-rail-empty">No agents match this filter.</div>)}
          </WorkspaceGroup>
        )}
        {shows("rest") && !strip && remoteMachines(found)}
      </>;
    };
    const arrangedChannels = () => {
      const { query: words, room } = arrangement!;
      const found = words ? visibleThreads.filter((thread) => thread.name.toLowerCase().includes(words)) : visibleThreads;
      const shown = found.slice(0, room("channels", found.length, CHANNELS_SHOWN));
      if (words && !found.length) return null;
      return <>
        <WorkspaceGroup id="channels" title="Channels" total={found.length} shown={shown.length}
          actions={[{ id: "new", label: "New channel", Icon: Plus, disabled: offline || Boolean(previewGateway), run: () => setModalOpen(true) }]}>
          {shown.map((thread) => channelRow(thread))}
          {found.length ? null : <div className="nx-rail-empty">No channels yet.</div>}
        </WorkspaceGroup>
        <NewChannelModal ui={ui} open={!offline && modalOpen} onClose={() => setModalOpen(false)} members={visibleMembers(snapshot.members)} />
      </>;
    };
    if (arrangement && compact) return (
      <div className="nx-rail-block" data-arranged="" data-testid="nexus-rail" data-lens-opening-roster=""
        data-lens-opening-pending={rosterPending ? "" : undefined} data-workspace-section={showAgents ? "agents" : "channels"}>
        {showAgents ? arrangedAgents() : arrangedChannels()}
        {overlays}
      </div>
    );

    return (
      <div
        className="nx-rail-block"
        data-testid="nexus-rail"
        onKeyDown={everyone ? (event) => {
          // Menus and fields inside the list have their own Escape.
          if (event.key !== "Escape" || event.defaultPrevented || event.target instanceof HTMLInputElement) return;
          if (!(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return;
          event.preventDefault();
          closeEveryone();
        } : undefined}
        data-lens-opening-roster=""
        data-lens-opening-pending={rosterPending ? "" : undefined}
        data-workspace-section={compact ? (showAgents ? "agents" : "channels") : undefined}
      >
        {!compact && drawerSigns && createPortal(<>
          <PhoneSign bare label="Search agents" aria-expanded={searching} lit={!!query} onClick={() => {
            if (searching) setAgentQuery("");
            setSearching(!searching);
          }}><Search /></PhoneSign>
          <PhoneSign bare label="Filter agents" lit={filtered} onClick={openFilters}><Funnel /></PhoneSign>
        </>, drawerSigns)}
        {!compact && <SectionHead
          label="Agents"
          count={awaitingRoster ? undefined : members.length}
          onOpen={openAgentsPage}
          waitingRequests={waitingRequests}
          action={drawerSigns ? undefined :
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
                  ui.ctx.nav.openSurface("nexus", { view: "new-agent" }, { title: "New chat" });
                }}
              >
                +
              </button>
              <button
                type="button"
                className="nx-agentfilter-btn"
                title="Filter agents"
                aria-label="Filter agents"
                data-on={filtered}
                onClick={(event) => {
                  event.stopPropagation();
                  openFilters();
                }}
              >
                <Funnel size={13} aria-hidden="true" />
              </button>
            </>
          }
        />}
        {showAgents && <div className="nx-rail-section-body">
          {!compact && (!drawerSigns || searching) && railGroups.local.length + railGroups.groups.length > 0 && find}
          {everyone && (
            <div className="nx-ws-everyone" data-rail-everyone="">
            <button type="button" className="nx-ws-back" aria-label="Back" title="Back" onClick={closeEveryone}>
              <ChevronLeft aria-hidden="true" />
            </button>
            {find}
            </div>
          )}
          <div className="nx-rail-scroll">
            {!compact && matching.map((member) => renderMember(member))}
            {compact && !everyone && pinned.length > 0 && (
              <div className="nx-ws-pinned" data-followed={others.length > 0 || undefined}>
                {pinned.map((member) => renderMember(member))}
              </div>
            )}
            {compact && !everyone && others.map((member) => renderMember(member))}
            {everyone && online.map((member) => renderMember(member))}
            {everyone && away.length > 0 && <div className="nx-ws-away">Offline</div>}
            {everyone && away.map((member) => renderMember(member))}
            {!awaitingRoster && query && matching.length + machines.length === 0 ? <div className="nx-rail-empty">No matching agents</div> : null}
            {compact && !everyone && count > 0 && (more > 0 || !folded) && (
              <button
                type="button"
                className="nx-ws-all"
                data-rail-show-all={folded ? "" : undefined}
                aria-label={more > 0 ? `All agents, ${more} more` : "All agents"}
                title="All agents"
                aria-expanded={more > 0 ? false : undefined}
                onClick={() => (more > 0 ? setExpanded(true) : openAgentsPage())}
              >
                <b aria-hidden="true">{more > 0 ? `+${more}` : <Users />}</b>
                <span>All agents</span>
              </button>
            )}
            {everyone && (
              <div className="nx-ws-roster-end">
                <button type="button" className="nx-workspace-more" onClick={openAgentsPage}>
                  <Users aria-hidden="true" />
                  Manage agents
                </button>
              </div>
            )}
            {!folded && remoteMachines(machines)}
            {awaitingRoster ? (
              rosterPending ? (
                <div style={{ display: "grid", placeItems: "center", minHeight: "2.625rem" }}>
                  <Spinner aria-label="Loading agents" />
                </div>
              ) : !folded && (
                <div className="nx-rail-empty">
                  <span>{snapshot.errors.members ? "Could not read agents." : "Agents unavailable."}</span>
                  {snapshot.errors.members ? (
                    <button
                      type="button"
                      className="nx-rail-retry"
                      onClick={() => void ui.store.refresh()}
                    >
                      Try again
                    </button>
                  ) : null}
                </div>
              )
            ) : !folded && !query && (filteredMembers.length === 0 || (compact && !count && !railGroups.groups.length)) ? (
              <div className="nx-rail-empty">{compact ? (members.length ? "No visible agents." : "Your agents will be here. New session makes the first one.") : "No agents match this filter."}</div>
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
                {threads.map((thread) => channelRow(thread))}
              </div>
            ))}
            {overflow}
            {groups.size === 0 ? (
              <div className="nx-rail-empty">No channels yet.</div>
            ) : null}
          </div>
        </div>}
        {overlays}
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

  return createPortal(
    <ModalDialog
      title={<>Delete #{state.name}?</>}
      note="This removes the channel through the Nexus gateway. The rail refreshes from the registry after the command completes."
      closeDisabled={state.busy}
      onClose={onClose}
      footer={<>
        <Button variant="ghost" disabled={state.busy} onClick={onClose}>
          Cancel
        </Button>
        <Button variant="destructive" disabled={state.busy} onClick={() => void confirm()}>
          {state.busy ? "Deleting..." : "Delete channel"}
        </Button>
      </>}
    >
      {state.error ? <div className="lens-dialog-error" role="alert">{state.error}</div> : null}
    </ModalDialog>,
    document.body,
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

  return createPortal(
    <ModalDialog
      title="Edit channel"
      onClose={onClose}
      bodyClassName="nx-dialog-form"
      footer={<>
        <Button variant="ghost" onClick={onClose}>
          Cancel
        </Button>
        <Button variant="primary" disabled={saving} onClick={() => void save()}>
          Save changes
        </Button>
      </>}
    >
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
            className="lens-dialog-error nx-field-error"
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
        <div className="lens-dialog-error" role="alert">
          {error}
        </div>
      ) : null}
    </ModalDialog>,
    document.body,
  );
}

/** Seats for agents in the Workspace: five on a laptop screen, eight on a
 * full HD one, more on a taller one. */
function seatsForHeight(height: number): number {
  return Math.min(14, Math.max(3, Math.round((height - 290) / 96)));
}

function subscribeWindowSize(onChange: () => void): () => void {
  window.addEventListener("resize", onChange);
  return () => window.removeEventListener("resize", onChange);
}

type AgentPins = {
  ids: readonly string[];
  toggle(member: NexusMember): void;
  /** One place up (-1) or down (1). */
  nudge(member: NexusMember, by: -1 | 1): void;
  /** Gives a pinned agent the place another one has now. */
  moveTo(agentId: string, target: NexusMember): void;
};

/** The agents the person keeps at the top, in the order they chose. */
function useAgentPins(storage: NexusUi["ctx"]["storage"]): AgentPins {
  const [ids, setIds] = useState<readonly string[]>(() => {
    const saved = storage.get<unknown>(PINNED_KEY, []);
    return Array.isArray(saved) ? saved.filter((id): id is string => typeof id === "string") : [];
  });
  const latest = useRef(ids);
  return useMemo(() => {
    const save = (next: readonly string[]) => {
      latest.current = next;
      setIds(next);
      storage.set(PINNED_KEY, next);
    };
    const place = (agentId: string, to: number) => {
      const now = latest.current;
      if (!now.includes(agentId) || to < 0 || to >= now.length) return;
      const next = now.filter((id) => id !== agentId);
      next.splice(to, 0, agentId);
      save(next);
    };
    return {
      ids,
      toggle(member) {
        const id = member.agentId;
        if (!id) return;
        const now = latest.current;
        save(now.includes(id) ? now.filter((other) => other !== id) : [...now, id]);
      },
      nudge(member, by) {
        const from = latest.current.indexOf(member.agentId ?? "");
        if (from >= 0) place(latest.current[from], from + by);
      },
      moveTo(agentId, target) {
        place(agentId, latest.current.indexOf(target.agentId ?? ""));
      },
    };
  }, [ids, storage]);
}

/** Who has a seat. Pinned agents come first and always stay. After them the
 * open agent and those waiting on you, then the ones online you last talked to. With nobody pinned or online, the ones last talked to.
 * Each keeps its roster place, so no name moves when you click it. */
function useAgentSeats(
  members: readonly NexusMember[],
  pins: readonly string[],
  storage: NexusUi["ctx"]["storage"],
  isOpen: (member: NexusMember) => boolean,
  isWaiting: (member: NexusMember) => boolean,
): { pinned: readonly NexusMember[]; others: readonly NexusMember[] } {
  const seats = useSyncExternalStore(
    subscribeWindowSize,
    () => seatsForHeight(window.innerHeight),
    () => seatsForHeight(0),
  );
  const [talkedTo, setTalkedTo] = useState<readonly string[]>(() => {
    const saved = storage.get<unknown>(TALKED_TO_KEY, []);
    return Array.isArray(saved) ? saved.filter((id): id is string => typeof id === "string") : [];
  });
  const openId = members.find(isOpen)?.agentId;
  useEffect(() => {
    if (!openId || talkedTo[0] === openId) return;
    const next = [openId, ...talkedTo.filter((id) => id !== openId)].slice(0, TALKED_TO_KEPT);
    setTalkedTo(next);
    storage.set(TALKED_TO_KEY, next);
  }, [openId, storage, talkedTo]);
  const rank = (member: NexusMember) => {
    if (isOpen(member)) return -2;
    if (isWaiting(member)) return -1;
    const at = member.agentId ? talkedTo.indexOf(member.agentId) : -1;
    return at < 0 ? talkedTo.length : at;
  };
  const pinned = pins.flatMap((id) => members.find((member) => member.agentId === id) ?? []);
  const free = members.filter((member) => !pinned.includes(member));
  const anyone = pinned.length > 0 || members.some((member) => isLivePresence(member.presence));
  const candidates = anyone
    ? free.filter((member) => isLivePresence(member.presence) || rank(member) < 0)
    : free;
  const places = Math.max(seats - pinned.length, candidates.filter((member) => rank(member) < 0).length);
  if (candidates.length <= places) return { pinned, others: candidates };
  const seated = new Set([...candidates].sort((a, b) => rank(a) - rank(b)).slice(0, places));
  return { pinned, others: candidates.filter((member) => seated.has(member)) };
}

type SheetSource = { gatewayUrl: string; epoch: number };
function WorkspaceRole({ jobRole }: { jobRole: string }) {
  const role = resolveJobRole(useJobRoles(), jobRole);
  return role ? <span className="nx-workspace-role" title={role.label}>{role.label}</span> : null;
}

type AgentRowProps = {
  /** peek: View profile on the exact agent. */
  onOpenProfile?: (member: NexusMember) => void;
  /** peek: the pending-question store, read while the peek is open. */
  questions?: NexusUi["hookRequests"];
  compact: boolean;
  /** Its state is a dot at the end of the line, and its face stands alone. */
  arranged?: boolean;
  /** The row's conversation is the one open in main (Workspace rail). */
  selected?: boolean;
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
  lifecycleTracker?: NexusUi["agentLifecycle"];
  lifecycleOp?: AgentLifecycleOperation | null;
  lifecycleDisplay?: AgentLifecycleDisplay | null;
  operatorStopped?: boolean;
  stopped?: boolean;
  renaming: AgentRenameState;
  onOpen: (member: NexusMember, sheet?: SheetSource) => void;
  onOpenBrief?: (member: NexusMember) => void;
  onOpenInMain: (member: NexusMember) => void;
  onOpenAsTabInMain: (member: NexusMember) => void;
  onOpenInRail: (member: NexusMember) => void;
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
  /** The person keeps this agent at the top of the Workspace. */
  pinned?: boolean;
  onPin?: (member: NexusMember) => void;
  onNudgePin?: AgentPins["nudge"];
  onDropPin?: AgentPins["moveTo"];
  /** a remote agent's row can hide it from the rail (only the rail). */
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
    prev.arranged === next.arranged &&
    prev.selected === next.selected &&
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
    prev.lifecycleTracker === next.lifecycleTracker &&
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
    prev.pinned === next.pinned &&
    prev.onPin === next.onPin &&
    prev.onNudgePin === next.onNudgePin &&
    prev.onDropPin === next.onDropPin &&
    prev.onHideFromRail === next.onHideFromRail &&
    prev.onOpenProfile === next.onOpenProfile &&
    prev.questions === next.questions
  );
}

const AgentRow = memo(function AgentRow({
  compact,
  arranged = false,
  selected = false,
  store = null,
  member: initialMember,
  sessionStream,
  laneKey,
  runtime: initialRuntime = null,
  avatarSeed,
  gatewayUrl = null,
  sourceEpoch,
  ctx = null,
  readOnly,
  unreadMark = null,
  peekScope = null,
  compaction: initialCompaction = null,
  waitingCount: initialWaitingCount = 0,
  subagents: initialSubagents = EMPTY_SUBAGENTS,
  lifecycleTracker,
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
  pinned = false,
  onPin,
  onNudgePin,
  onDropPin,
  onHideFromRail,
  onOpenProfile,
  questions,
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
  const [menuOpen, setMenuOpen] = useState(false);
  const triggerBtnRef = useRef<HTMLButtonElement | null>(null);
  const phone = usePhoneLayout();
  const canHold = phone && !readOnly && allowRemoteOwner && !!gatewayUrl && !!member.agentId && !!member.sessionId;
  const menuAnchor = useRef<HTMLSpanElement>(null);
  const { gesture } = usePhonePeekGesture({
    enabled: canHold, direct: true, open: false,
    dismiss() {}, peek() {},
    menu: (from) => openRowMenu(from),
  });
  const waitingRequests = useLaneWaitingCount(agentAttentionEndpoint(readOnly ? null : peekScope?.gateway, member));
  const waitingOnYou = waitingRequests > 0;
  const resolvedActivity = resolveAgentActivity({
    member,
    readOnly,
    operatorStopped,
    stopped,
  });
  const unreachable = isUnreachablePresence(member.presence);
  // the shared mapping's sign-in state (its dot tone is "sign-in").
  const signIn = resolvedActivity.laneState.id === "sign_in" && !operatorStopped;
  const inactiveVeto = resolvedActivity.inactiveVeto;
  const working = resolvedActivity.working;
  const presenceTone = resolvedActivity.presenceTone;
  // Use the roster's own harness, including for peers whose IDs collide locally.
  const harness = isHumanMember(member) ? null : member.agent?.trim() || "other";
  // Keep the same avatar footprint offline. Sign-in and reachability have their own indicators.
  const badgeHarness = signIn || unreachable ? null : harness;
  const failedTurn = useSyncExternalStore(
    useCallback((notify: () => void) =>
      (laneKey && sessionStream?.subscribeLane?.(laneKey, notify)) || NOOP_SUBSCRIBE(),
    [laneKey, sessionStream]),
    () => {
      if (!laneKey || !sessionStream || readOnly) return null;
      const lane = sessionStream.getSnapshot(laneKey);
      if (!lane || lane.turnActive || (lane.runtimeSessionId && lane.runtimeSessionId !== member.sessionId)) return null;
      if (lane.providerTurnFailure?.status === 413) return "Request too large";
      return lane.turnFailure || lane.providerTurnFailure ? "Turn failed" : null;
    },
    () => null,
  );
  const showFailure = failedTurn && !signIn && !unreachable && !inactiveVeto && !waitingOnYou && !working && !compaction && !member.compacting && !lifecycleDisplay;
  const status = readOnly ? "Status unavailable"
    : signIn ? SIGN_IN_REQUIRED_LABEL
    : unreachable ? (remoteNode ? remoteMachineUnreachableLabel(remoteNode) : "Unreachable")
    : inactiveVeto ? "Offline"
    : waitingOnYou ? "Waiting on you"
    : working ? "Working" : showFailure ? failedTurn : "Online";
  const presenceTitle = harness && harness !== "other" ? `${formatHarnessLabel(harness)} · ${status}` : status;
  // In the Workspace the colour itself is the state: vivid while the agent
  // works or needs you, faded while it rests, dark while it is off.
  const busy = lifecycleDisplay?.tone === "active" || lifecycleDisplay?.tone === "waiting";
  const vigor = readOnly ? "off"
    : signIn || waitingOnYou || compaction || busy ? "vivid"
    : unreachable || inactiveVeto ? "off"
    : working ? "vivid" : "rest";
  const mark = compact ? harness : badgeHarness;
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

  // The row's agent actions menu, opened from its ⋯, by holding it on the phone, or from the peek's Actions.
  function openRowMenu(from?: HTMLElement | null) {
    const rect = (from ?? triggerBtnRef.current)?.getBoundingClientRect();
    (menuAnchor.current ?? triggerBtnRef.current)?.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: rect?.left ?? 0,
        clientY: (rect?.bottom ?? 0) + 2,
      }),
    );
  }

  return (
    <div
      className="nx-sess-row"
      data-selected={selected || undefined}
      draggable={pinned && !phone ? true : undefined}
      onDragStart={pinned ? (event) => {
        event.dataTransfer.setData(PINNED_DRAG, member.agentId ?? "");
        event.dataTransfer.effectAllowed = "move";
      } : undefined}
      onDragOver={pinned ? (event) => {
        if (!event.dataTransfer.types.includes(PINNED_DRAG)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
      } : undefined}
      onDrop={pinned ? (event) => {
        const dragged = event.dataTransfer.getData(PINNED_DRAG);
        if (!dragged) return;
        event.preventDefault();
        onDropPin?.(dragged, member);
      } : undefined}
    >
      <ContextMenu onOpenChange={setMenuOpen}>
        {/* Hovering a rail agent shows a details-only peek, never the mention chat peek. */}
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
          questions={questions}
          actions={
            readOnly
              ? undefined
              : {
                  session: () => onOpen(member),
                  menu: openRowMenu,
                  profile: onOpenProfile ? () => onOpenProfile(member) : undefined,
                  message: () => onOpen(member),
                }
          }
        >
        <ContextMenuTrigger asChild disabled={canHold}>
          <button
            ref={triggerBtnRef}
            {...gesture}
            type="button"
            className="nx-sess-open nx-agent-card-row"
            aria-current={selected ? "page" : undefined}
            aria-description={presenceTitle}
            data-unreachable={!readOnly && unreachable ? "true" : undefined}
            data-sign-in={!readOnly && signIn ? "true" : undefined}
            {...openButtonHandlers(
              () => startTransition(() => onOpen(member)),
              phone || readOnly ? undefined : () => onOpenAsTabInMain(member),
            )}
          >
            <span className="nx-agent-ident-wrap" data-vigor={vigor} title={presenceTitle}>
              <span className="nx-agent-ident">
                <Identicon name={member.name} />
              </span>
              <RemoteMachineMark node={remoteNode} />
              {waitingOnYou && <span className="nx-agent-waiting-dot" aria-hidden="true" />}
              {(compact ? mark : !readOnly) && (!compact && remoteAgent && (unreachable || signIn) ? (
                <Presence on={false} presence={member.presence} />
              ) : (
                <span
                  className={mark ? "nx-av-mark nx-rail-harness" : "nx-av-mark"}
                  data-presence={presenceTone}
                  aria-hidden="true"
                >
                  {mark && <HarnessMark harness={mark} size={13} decorative />}
                </span>
              ))}
              {!compact && !readOnly && compaction ? (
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
              {(!compact || arranged) && !readOnly && unreachable ? (
                remoteNode ? (
                  <span
                    role="link"
                    tabIndex={0}
                    className="nx-sess-sub nx-sess-unreachable nx-machine-link"
                    data-testid={`nexus-rail-unreachable-${member.name}`}
                    title={`Open ${remoteNode} in Settings`}
                    onClick={(event) => {
                      event.stopPropagation();
                      openMachineInSettingsCommand(ctx ? { ctx } : null, remoteNode);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        event.stopPropagation();
                        openMachineInSettingsCommand(ctx ? { ctx } : null, remoteNode);
                      }
                    }}
                  >
                    {remoteMachineUnreachableLabel(remoteNode)}
                  </span>
                ) : (
                  <span
                    className="nx-sess-sub nx-sess-unreachable"
                    data-testid={`nexus-rail-unreachable-${member.name}`}
                    title={agentActivityLine(member)}
                  >
                    Unreachable
                  </span>
                )
              ) : !readOnly && !remoteAgent && lifecycleDisplay ? (
                <span
                  className={`nx-rail-lifecycle-badge nx-rail-lifecycle-badge--${lifecycleDisplay.tone}`}
                  data-testid={`nexus-rail-lifecycle-${member.agentId ?? member.name}`}
                  title={lifecycleDisplay.detailLabel}
                >
                  {lifecycleDisplay.shortLabel}
                </span>
              ) : (!compact || arranged) && !readOnly && !remoteAgent && operatorStopped ? (
                <span
                  className="nx-rail-lifecycle-badge nx-rail-lifecycle-badge--done"
                  data-testid={`nexus-rail-lifecycle-${member.agentId ?? member.name}`}
                  title="Stopped by operator"
                >
                  Stopped
                </span>
              ) : !readOnly && signIn ? (
                <span
                  className="nx-sess-sub nx-sess-sign-in"
                  data-testid={`nexus-rail-sign-in-${member.name}`}
                  title={agentActivityLine(member)}
                >
                  <SignInRequiredMark />
                  {SIGN_IN_REQUIRED_LABEL}
                </span>
              ) : showFailure ? (
                <span className={compact && !arranged ? "nx-ws-word" : "nx-sess-sub nx-sess-unreachable"} data-tone="warning">{failedTurn}</span>
              ) : compact && !arranged ? null : (
                <span
                  className={
                    !readOnly && !inactiveVeto && member.currentWork?.trim()
                      ? "nx-sess-sub nx-sess-activity"
                      : "nx-sess-sub"
                  }
                >
                  {!readOnly && inactiveVeto
                    ? "Offline"
                    : !readOnly && member.compacting && isLivePresence(member.presence)
                      ? <CompactElapsed since={member.compactingSince} />
                    : !readOnly && member.currentWork?.trim()
                      ? agentActivityLine(member)
                      : isLivePresence(member.presence)
                        ? working
                          ? "Working"
                          : "Quiet"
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
            {waitingOnYou && (compact
              ? <span className="nx-ws-word" data-tone="warning">Question</span>
              : <AgentWaitingMark count={waitingRequests} />)}
            {arranged && (
              <span className="nx-rail-state" aria-hidden="true" title={status}
                data-state={readOnly ? "off" : signIn || waitingOnYou || showFailure ? "ask" : working || compaction || busy ? "working" : unreachable || inactiveVeto ? "off" : "quiet"} />
            )}
          </button>
        </ContextMenuTrigger>
        </AgentDetailsPeek>
        {/* Keep More, without a competing Radix long-press timer on the row. */}
        {canHold && <ContextMenuTrigger asChild><span hidden ref={menuAnchor} /></ContextMenuTrigger>}
        {!readOnly && (
          <AgentContextMenuContent
            remote={remoteAgent}
            remoteMachineNode={remoteNode}
            onOpenMachineInSettings={(node) =>
              openMachineInSettingsCommand(ctx ? { ctx } : null, node)
            }
            allowRemoteLifecycle={remoteAgent && allowRemoteOwner}
            onOpenSettings={canHold && gatewayUrl ? () => onOpen(member, { gatewayUrl, epoch: sourceEpoch ?? 0 }) : undefined}
            onOpenInMain={() => onOpenInMain(member)}
            onOpenAsTabInMain={() => onOpenAsTabInMain(member)}
            onOpenInRail={() => onOpenInRail(member)}
            onOpenDetails={onOpenDetails ? () => onOpenDetails(member) : undefined}
            currentJobRole={member.jobRole}
            onSetJobRole={
              onSetJobRole
                ? (jobRoleId) => {
                    void Promise.resolve(onSetJobRole(member, jobRoleId)).catch(() => undefined);
                  }
                : undefined
            }
            onDismissFailure={lifecycleTracker && lifecycleOp?.phase === "failed"
              ? () => lifecycleTracker.clearFailure(lifecycleOp, "dismissed") : undefined}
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
            pinned={pinned}
            onPin={onPin ? () => onPin(member) : undefined}
            onNudgePin={pinned && onNudgePin ? (by) => onNudgePin(member, by) : undefined}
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
      {onPin && !readOnly ? (
        <button
          type="button"
          className="nx-row-kebab nx-ws-pin"
          aria-label={pinned ? "Unpin" : "Pin to the top"}
          title={pinned ? "Unpin" : "Pin to the top"}
          onClick={(event) => {
            event.stopPropagation();
            onPin(member);
          }}
        >
          {pinned ? <PinOff size={13} aria-hidden="true" /> : <Pin size={13} aria-hidden="true" />}
        </button>
      ) : null}
      {!readOnly ? (
        <button
          type="button"
          className="nx-row-kebab"
          aria-label="More agent actions"
          title={`Actions for ${member.name}`}
          onClick={(event) => {
            event.stopPropagation();
            openRowMenu(event.currentTarget);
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
  arranged?: boolean;
  /** The channel is the conversation open in main (Workspace rail). */
  active?: boolean;
  /** The connected Gateway, so the row's peek reads this channel there. */
  peekScope?: ReferenceScopeValue | null;
  memberCount: number;
  unreadMark?: RailUnreadMark | null;
  readOnly?: boolean;
  renaming: RenameState;
  onOpen: (name: string, asTab?: boolean) => void;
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
    prev.arranged === next.arranged &&
    prev.active === next.active &&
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
  arranged = false,
  active = false,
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
  // Hovering a channel peeks at its latest messages (Operator: every chip peeks); click still opens it.
  // B-039: Unread dot when unseen; member count in the same trailing slot otherwise.
  return (
    <div className="nx-chan-item">
      <PeekFor channel={phone ? undefined : name} scope={peekScope}>
        <button
          type="button"
          className="nx-chan-row"
          data-nxv-ch={name}
          data-active={active || undefined}
          aria-current={active ? "page" : undefined}
          {...openButtonHandlers(
            () => startTransition(() => onOpen(name)),
            phone || readOnly ? undefined : () => onOpen(name, true),
          )}
          onContextMenu={(event) => readOnly ? event.preventDefault() : onContextMenu(name, event)}
        >
          {arranged ? <Tag className="nx-chan-mark" aria-hidden="true" /> : <span className="nx-hash">#</span>}
          <span className="nx-name">{arranged ? `#${name}` : name}</span>
          {arranged && !readOnly && unreadMark?.kind === "count" ? (
            <span className="nx-rail-unread-pill" aria-label={`${unreadMark.count} unread`}>{unreadMark.count}</span>
          ) : !readOnly && unreadMark ? (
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
  /** the same open as a deliberate tab beside main's one thing. */
  onOpenAsTabInMain: () => void;
  onOpenInRail?: () => void;
  onRename: () => void;
  onEdit: () => void;
  onArchive: () => void;
  onDelete: () => void;
}) {
  const actions = useOpenMenuActions({ onOpen, onOpenInRail, onOpenTab: onOpenAsTabInMain });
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
      {actions.map(({ label, run }) => (
        <button
          key={label}
          type="button"
          className="nx-menu-item nx-menu-item-l"
          role="menuitem"
          onClick={run}
        >
          {label}
        </button>
      ))}
      <div role="separator" className="lens-menu-separator" />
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

/** a node's header in the Agents list; the chevron folds its rows. */
function RemoteGroupHead({
  label: nodeLabel,
  count,
  open,
  controlsId,
  onToggle,
  onOpenMenu,
  onContextMenu,
}: {
  label: string;
  count: number;
  open: boolean;
  controlsId: string;
  onToggle: () => void;
  /** ⋯ opens the linked machine actions sheet. */
  onOpenMenu: (x: number, y: number, triggerEl: HTMLElement | null) => void;
  /** Right-click keeps the rail's hide menu. */
  onContextMenu?: (x: number, y: number, triggerEl: HTMLElement | null) => void;
}) {
  const label = `Remote · ${nodeLabel}`;
  return (
    <div
      className="nx-rail-glabel nx-rail-sublabel nx-rail-remote-head"
      data-testid={`nexus-rail-remote-head-${nodeLabel}`}
      onContextMenu={
        onContextMenu
          ? (event) => {
              event.preventDefault();
              onContextMenu(event.clientX, event.clientY, event.currentTarget);
            }
          : undefined
      }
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

function SectionHead({
  label,
  count,
  onOpen,
  waitingRequests = 0,
  action,
}: {
  label: string;
  count?: number;
  /** Opens the section's directory: the label reads "Agents · 6". */
  onOpen?: () => void;
  waitingRequests?: number;
  action?: ReactNode;
}) {
  const text = count !== undefined ? `${label} · ${count}` : label;
  return (
    <div className="nx-rail-glabel">
      {onOpen ? (
        <button
          type="button"
          className="nx-fold-label nx-rail-head-link"
          title={`All ${label.toLowerCase()}`}
          onClick={onOpen}
        >
          {text}
        </button>
      ) : (
        <span className="nx-fold-label">{text}</span>
      )}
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
