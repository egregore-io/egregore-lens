/**
 * Thin composition hook for the Obsidian Deco Agents page (Places + List).
 *
 * Reads all facts UP from shared per-kind stores (`NexusStore`, `sessionStream`,
 * `jobRolesSettings`, `AgentRamStore`), computes pure projections in
 * `agentsPageModel`, and keeps commands apart in `agentsPageCommands`.
 */

import { useCallback, useMemo, useReducer, useRef, useState, useSyncExternalStore } from "react";
import {
  resolveJobRole,
  useJobRoles,
} from "@/stores/workbench/appChrome/jobRolesSettings";
import {
  resolveAgentActivity,
  type AgentActivityStateId,
} from "./agentActivity";
import { phoneGatewayOffline } from "./components/StatusBanner";
import { useAgentRamFact } from "./agentRamStore";
import { agentKeyForMember } from "./agentsPageCommands";
import {
  harnessDisplayName,
  LOCAL_MACHINE_LABEL,
  selectAgentsPageSummary,
  type AgentRosterRowFact,
  type AgentStateGroup,
  type AgentsPageSummary,
  type AgentsPageViewMode,
} from "./agentsPageModel";
import { bytesLabel, readingFor } from "./components/AdminMemory";
import {
  findExactRuntimeForMember,
  isRuntimeCompactionLive,
} from "./components/CompactingStrip";
import { memberProject } from "./components/NexusDirectory";
import { useNexusSnapshot } from "./hooks";
import {
  agentMembers,
  harnessKind,
  harnessLabel,
  isRemoteMember,
  isSignInRequiredPresence,
  isUnreachablePresence,
  memberShortName,
  remoteMachineUnreachableLabel,
  remoteNodeOf,
} from "./model";
import type { NexusUi } from "./runtime";
import { countWaitingMessagesDuringCompaction } from "./sessionStreamStore";
import { avatarForMember } from "./store";

const NOOP_SUBSCRIBE = () => () => {};

function stateGroupFor(
  stateId: AgentActivityStateId,
  working: boolean,
  signInRequired: boolean,
  unreachable: boolean,
  offline: boolean,
): AgentStateGroup {
  if (
    signInRequired ||
    stateId === "waiting" ||
    stateId === "held" ||
    stateId === "sign_in"
  ) {
    return "waiting";
  }
  if (offline || unreachable || stateId === "offline" || stateId === "unreachable") {
    return "offline";
  }
  if (working || stateId === "working" || stateId === "working_background") {
    return "working";
  }
  return "quiet";
}

export type AgentsPageViewModel = Readonly<{
  offline: boolean;
  phoneGatewayOff: boolean;
  loading: boolean;
  rosterError: string | null;
  viewMode: AgentsPageViewMode;
  effectiveViewMode: AgentsPageViewMode;
  query: string;
  selectedMachine: string | null;
  selectedHarness: string | null;
  expandedProject: string | null;
  activeAgentKey: string | null;
  activeHarnessSheet: string | null;
  ramSheetOpen: boolean;
  /** Grows with every press that asks for a side, also for the one that is open. */
  sideAsks: number;
  rows: readonly AgentRosterRowFact[];
  summary: AgentsPageSummary;
  ramSettings: ReturnType<typeof useAgentRamFact>["settings"];
  ramObservedAt: number | null;
  pageOpenedAt: number;
  setViewMode: (mode: AgentsPageViewMode) => void;
  setQuery: (next: string) => void;
  setSelectedMachine: (machine: string | null) => void;
  setSelectedHarness: (harness: string | null) => void;
  setExpandedProject: (projectId: string | null) => void;
  setActiveAgentKey: (agentKey: string | null) => void;
  setActiveHarnessSheet: (harness: string | null) => void;
  setRamSheetOpen: (open: boolean) => void;
  expandGroup: (group: AgentStateGroup) => void;
  showAllForMachine: (machine: string) => void;
  showInListForHarness: (harness: string) => void;
}>;

export function useAgentsPage(
  ui: NexusUi,
  options?: { narrow?: boolean },
): AgentsPageViewModel {
  const narrow = Boolean(options?.narrow);
  const snapshot = useNexusSnapshot(ui.store);
  const phoneGatewayOff = phoneGatewayOffline(snapshot);
  const offline = phoneGatewayOff || Boolean(snapshot.gatewayOffline);
  const jobRoles = useJobRoles();
  const ramSnapshot = useAgentRamFact(ui, { enabled: !offline });

  const compactionSubscribe = ui.sessionStream?.subscribeCompactionState;
  const getCompactionRevision = ui.sessionStream?.getCompactionLiveRevision;
  const streamSubscribe = ui.sessionStream?.subscribe ?? NOOP_SUBSCRIBE;
  const streamVersionRef = useRef(0);
  const streamRevision = useSyncExternalStore(
    useCallback(
      (onStoreChange: () => void) =>
        compactionSubscribe
          ? compactionSubscribe(onStoreChange)
          : streamSubscribe(() => {
              streamVersionRef.current += 1;
              onStoreChange();
            }),
      [compactionSubscribe, streamSubscribe],
    ),
    () => (getCompactionRevision ? getCompactionRevision() : streamVersionRef.current),
    () => 0,
  );

  const [viewMode, setViewModeState] = useState<AgentsPageViewMode>("places");
  const [pageOpenedAt] = useState<number>(() => Date.now());
  const [query, setQueryState] = useState("");
  const [selectedMachine, setSelectedMachine] = useState<string | null>(null);
  const [selectedHarness, setSelectedHarness] = useState<string | null>(null);
  const [expandedProject, setExpandedProject] = useState<string | null>(null);
  const [activeAgentKey, setActiveAgentKeyState] = useState<string | null>(null);
  const [activeHarnessSheet, setActiveHarnessSheetState] = useState<string | null>(null);
  const [ramSheetOpen, setRamSheetOpenState] = useState(false);
  const [sideAsks, countAsk] = useReducer((count: number) => count + 1, 0);
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});

  const setActiveAgentKey = useCallback((next: string | null) => {
    setActiveAgentKeyState(next);
    if (next) {
      countAsk();
      setActiveHarnessSheetState(null);
      setRamSheetOpenState(false);
    }
  }, []);

  const setActiveHarnessSheet = useCallback((next: string | null) => {
    setActiveHarnessSheetState(next);
    if (next) {
      countAsk();
      setActiveAgentKeyState(null);
      setRamSheetOpenState(false);
    }
  }, []);

  const setRamSheetOpen = useCallback((open: boolean) => {
    setRamSheetOpenState(open);
    if (open) {
      countAsk();
      setActiveAgentKeyState(null);
      setActiveHarnessSheetState(null);
    }
  }, []);

  // Typing in search switches to List automatically; emptying returns to Places (unless user chose List).
  const effectiveViewMode: AgentsPageViewMode = query.trim() ? "list" : viewMode;

  const rows = useMemo<readonly AgentRosterRowFact[]>(() => {
    void streamRevision;
    const members = agentMembers(snapshot.members, snapshot.runtimes);
    const connected = snapshot.status?.connected !== false;
    return members.map((member) => {
      const exactRuntime = findExactRuntimeForMember(snapshot.runtimes, member);
      const compactionLive = isRuntimeCompactionLive({
        gatewayOffline: offline,
        connected,
        memberPresence: member.presence,
        runtime: exactRuntime,
      });
      const remoteNode = remoteNodeOf(member);
      const remote = isRemoteMember(member);
      const laneKey =
        compactionLive &&
        ui.sessionStream &&
        typeof ui.sessionLaneKey === "function"
          ? ui.sessionLaneKey(
              member.name,
              member.agentId && member.sessionId
                ? {
                    agentId: member.agentId,
                    sessionId: member.sessionId,
                    ...(snapshot.status?.gatewayUrl
                      ? { gatewayUrl: snapshot.status.gatewayUrl }
                      : {}),
                    ...(remoteNode ? { node: remoteNode } : {}),
                  }
                : undefined,
            )
          : null;
      const laneStream =
        compactionLive && laneKey && ui.sessionStream
          ? ui.sessionStream.getSnapshot(laneKey)
          : null;
      const activeCompaction = compactionLive
        ? (laneStream?.compaction.active ?? null)
        : null;
      const compacting = Boolean(activeCompaction || (member.compacting && exactRuntime?.active));
      const waitingCount =
        compacting && laneKey && laneStream && ui.sessionStream
          ? countWaitingMessagesDuringCompaction(laneStream, (id) =>
              ui.sessionStream.isQueueCommandDismissed(laneKey, id),
            )
          : 0;
      const activity = resolveAgentActivity({
        member,
        readOnly: offline,
        gatewayOffline: offline,
      });
      const signInRequired = isSignInRequiredPresence(member.presence);
      const unreachable = isUnreachablePresence(member.presence);
      const harness = harnessKind(exactRuntime?.harness ?? member.agent ?? "");
      const harnessName = harnessDisplayName(
        harness,
        harnessLabel(exactRuntime?.harness ?? member.agent ?? ""),
      );
      const ramReading = !remote ? readingFor(ramSnapshot.usage, member.agentId) : null;
      const ramBytes = ramReading?.currentBytes ?? null;
      const shortName = remoteNode ? memberShortName(member) : member.name;
      return {
        key: agentKeyForMember(member),
        agentId: member.agentId ?? null,
        sessionId: member.sessionId ?? null,
        name: shortName,
        displayName: shortName,
        avatarSeed: avatarForMember(member, snapshot.avatars).seed,
        roleLabel: resolveJobRole(jobRoles, member.jobRole)?.label ?? member.role ?? null,
        harness,
        harnessName,
        project: memberProject(member) ?? null,
        machine: remoteNode ?? LOCAL_MACHINE_LABEL,
        node: remoteNode ?? null,
        remote,
        stateGroup: stateGroupFor(
          activity.laneState.id,
          activity.working,
          signInRequired,
          unreachable,
          offline,
        ),
        statusLabel:
          !offline && remote && unreachable
            ? remoteMachineUnreachableLabel(remoteNode)
            : activity.laneState.label,
        currentWork: member.currentWork?.trim() || null,
        compacting,
        compactingSince: member.compactingSince ?? activeCompaction?.startedAt,
        waitingCount,
        signInRequired,
        unreachable,
        ramBytes,
        ramLabel: bytesLabel(ramBytes),
        canOpenProfile: Boolean(member.agentId),
      };
    });
  }, [
    snapshot.members,
    snapshot.runtimes,
    snapshot.avatars,
    snapshot.status?.connected,
    snapshot.status?.gatewayUrl,
    offline,
    jobRoles,
    ramSnapshot.usage,
    streamRevision,
    ui,
  ]);

  const summary = useMemo(
    () =>
      selectAgentsPageSummary(rows, ramSnapshot.usage, {
        query,
        machine: selectedMachine,
        harness: selectedHarness,
        narrow,
        expandedGroups,
      }),
    [rows, ramSnapshot.usage, query, selectedMachine, selectedHarness, narrow, expandedGroups],
  );

  const setViewMode = useCallback((mode: AgentsPageViewMode) => {
    setViewModeState(mode);
    setExpandedProject(null);
  }, []);

  const setQuery = useCallback((next: string) => {
    setQueryState(next);
  }, []);

  const expandGroup = useCallback((group: AgentStateGroup) => {
    setExpandedGroups((prev) => ({ ...prev, [group]: true }));
  }, []);

  const showAllForMachine = useCallback((machine: string) => {
    setSelectedMachine(machine);
    setViewModeState("list");
    setExpandedProject(null);
  }, []);

  const showInListForHarness = useCallback((harness: string) => {
    setSelectedHarness(harness);
    setActiveHarnessSheetState(null);
    setViewModeState("list");
  }, []);

  return {
    offline,
    phoneGatewayOff,
    loading: Boolean(snapshot.loading),
    rosterError: snapshot.errors.members ?? null,
    viewMode,
    effectiveViewMode,
    query,
    selectedMachine,
    selectedHarness,
    expandedProject,
    activeAgentKey,
    activeHarnessSheet,
    ramSheetOpen,
    sideAsks,
    rows,
    summary,
    ramSettings: ramSnapshot.settings,
    ramObservedAt: ramSnapshot.observedAt,
    pageOpenedAt,
    setViewMode,
    setQuery,
    setSelectedMachine,
    setSelectedHarness,
    setExpandedProject,
    setActiveAgentKey,
    setActiveHarnessSheet,
    setRamSheetOpen,
    expandGroup,
    showAllForMachine,
    showInListForHarness,
  };
}
