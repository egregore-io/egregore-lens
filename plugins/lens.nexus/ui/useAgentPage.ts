/**
 * Thin composition hook for the Obsidian Deco Agent Page (Profile).
 *
 * Reads all facts UP from shared per-kind stores (`NexusStore`, `sessionStream`,
 * `hookRequests`, `agentGrantsStore`, `agentAccountStore`, `agentActivityStore`,
 * `agentRamStore`, `agentAccessStore`, `agentSessionsHistoryStore`,
 * `agentProjectsStore`), computes pure section summaries in `agentPageModel`,
 * and keeps commands apart in `agentPageCommands`.
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  resolveJobRole,
  useJobRoles,
} from "@/stores/workbench/appChrome/jobRolesSettings";
import { useAgentAccessFact } from "./agentAccessStore";
import {
  useAgentAccountDetail,
  useSessionRunningAccountFact,
} from "./agentAccountStore";
import { useAgentActivityFact } from "./agentActivityStore";
import { useAgentGrantsEntry } from "./agentGrantsStore";
import {
  mapProfileTabToSection,
  selectAgentPageSummary,
  type AgentPageActivityStyle,
  type AgentPageDataStatus,
  type AgentPageSectionId,
  type AgentPageSummary,
} from "./agentPageModel";
import { grantsView } from "./agentProfileModel";
import { useAgentProjectsFact } from "./agentProjectsStore";
import { useAgentRamFact } from "./agentRamStore";
import { useAgentSessionsHistoryFact } from "./agentSessionsHistoryStore";
import type { AgentChatTarget } from "./agentSessionFacts";
import {
  selectAgentSessionMetadata,
  selectConversationFiles,
  useAgentMemberAndRuntime,
  useAgentModelControlFact,
  useAgentSessionFact,
  useAgentWaitingFact,
  useChatFilesFact,
  useChatTimelineFact,
  useCurrentStepFact,
} from "./agentSessionSelectors";
import { useAgentAutoApprove, type AutoApproveScope } from "./components/AgentAutoApprove";
import { readingFor } from "./components/AdminMemory";
import { isRuntimeCompactionLive } from "./components/CompactingStrip";
import { memberProject } from "./components/NexusDirectory";
import { agentWideConfig } from "./components/profile/skillScopes";
import { parseMemoryLimitBytes, resolveEffectiveMemoryLimits } from "./memorySettingsApi";
import { harnessKind, isRemoteMember, remoteNodeOf, type NexusMember, type NexusRuntime } from "./model";
import type { NexusUi } from "./runtime";
import { countWaitingMessagesDuringCompaction } from "./sessionStreamStore";

export type AgentPageViewModel = Readonly<{
  target: AgentChatTarget;
  member: NexusMember | null;
  runtime: NexusRuntime | null;
  offline: boolean;
  connected: boolean;
  summary: AgentPageSummary;
  activeSection: AgentPageSectionId | null;
  activityStyle: AgentPageActivityStyle;
  setActiveSection: (next: AgentPageSectionId | null) => void;
  toggleSection: (id: AgentPageSectionId) => void;
  setActivityStyle: (style: AgentPageActivityStyle) => void;
  grantsEntry: ReturnType<typeof useAgentGrantsEntry>;
  accountDetail: ReturnType<typeof useAgentAccountDetail>;
  runningAccount: ReturnType<typeof useSessionRunningAccountFact>;
  accessEntry: ReturnType<typeof useAgentAccessFact>;
  projectsFact: ReturnType<typeof useAgentProjectsFact>;
  sessionsHistory: ReturnType<typeof useAgentSessionsHistoryFact>;
  activityEntry: ReturnType<typeof useAgentActivityFact>;
  ramSnapshot: ReturnType<typeof useAgentRamFact>;
  files: ReturnType<typeof useChatFilesFact>;
  waiting: ReturnType<typeof useAgentWaitingFact>;
  timeline: ReturnType<typeof useChatTimelineFact>;
  timelineStatus: AgentPageDataStatus;
  modelControl: ReturnType<typeof useAgentModelControlFact>;
  sessionMeta: ReturnType<typeof selectAgentSessionMetadata>;
  standingRules: string;
  autoApprove: ReturnType<typeof useAgentAutoApprove>;
  permissionScope: AutoApproveScope | null;
  pageOpenedAt: number;
}>;

export function useAgentPage(
  ui: NexusUi,
  member: NexusMember,
  options?: { initialTab?: unknown },
): AgentPageViewModel {
  const [activeSection, setActiveSection] = useState<AgentPageSectionId | null>(() =>
    mapProfileTabToSection(options?.initialTab),
  );
  const [activityStyle, setActivityStyle] = useState<AgentPageActivityStyle>("wave");
  const [pageOpenedAt] = useState<number>(() => Date.now());

  useEffect(() => {
    setActiveSection(mapProfileTabToSection(options?.initialTab));
  }, [member.agentId, options?.initialTab]);

  const remote = isRemoteMember(member);
  const node = remoteNodeOf(member) ?? null;

  const lookupTarget = useMemo<AgentChatTarget>(
    () => ({
      laneKey: `${member.agentId ?? member.name}:${member.sessionId ?? ""}`,
      agentId: member.agentId ?? null,
      sessionId: member.sessionId ?? null,
      node,
      name: member.name,
      gatewayUrl: null,
    }),
    [member.agentId, member.sessionId, member.name, node],
  );

  // Subscribe to the live Nexus store first so gatewayUrl and laneKey update
  // as soon as Nexus connects after Lens starts.
  const { snapshot, member: liveMember, runtime, offline } =
    useAgentMemberAndRuntime(ui, lookupTarget);
  const resolvedMember = liveMember ?? member;
  const connected = snapshot?.status?.connected === true && !offline;
  const gatewayUrl = snapshot?.status?.gatewayUrl ?? null;

  const target = useMemo<AgentChatTarget>(() => {
    const resolvedAgentId = resolvedMember.agentId ?? null;
    const resolvedSessionId = resolvedMember.sessionId ?? null;
    const resolvedNode = remoteNodeOf(resolvedMember) ?? node;
    const laneKey =
      typeof ui.sessionLaneKey === "function" && resolvedAgentId && resolvedSessionId
        ? ui.sessionLaneKey(resolvedMember.name, {
            agentId: resolvedAgentId,
            sessionId: resolvedSessionId,
            ...(gatewayUrl ? { gatewayUrl } : {}),
            ...(resolvedNode ? { node: resolvedNode } : {}),
          })
        : `${resolvedAgentId ?? resolvedMember.name}:${resolvedSessionId ?? ""}`;
    return {
      laneKey,
      agentId: resolvedAgentId,
      sessionId: resolvedSessionId,
      node: resolvedNode,
      name: resolvedMember.name,
      gatewayUrl,
    };
  }, [
    ui,
    resolvedMember.agentId,
    resolvedMember.sessionId,
    resolvedMember.name,
    resolvedMember,
    node,
    gatewayUrl,
  ]);

  // The live stream runs only while something observes the session: without this
  // the page would show files and steps only while the chat is open beside it.
  const { agentId: targetAgentId, sessionId: targetSessionId, laneKey } = target;
  const targetName = resolvedMember.name;
  useEffect(() => {
    if (!connected || !targetAgentId || !targetSessionId || typeof ui.retainSessionObserver !== "function") return;
    const authority = {
      agentId: targetAgentId,
      sessionId: targetSessionId,
      ...(gatewayUrl ? { gatewayUrl } : {}),
      ...(node ? { node } : {}),
    };
    const release = ui.retainSessionObserver(targetName, targetSessionId, authority);
    ui.bootstrapSession?.(targetName, targetSessionId, true, authority)?.catch(() => undefined);
    return release;
    // The lane names this exact session; a new name alone changes nothing about it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ui, laneKey, connected, targetAgentId, targetSessionId, gatewayUrl, node]);

  const harness = harnessKind(runtime?.harness ?? resolvedMember.agent ?? "");
  const cwd = runtime?.cwd ?? null;
  const currentProjectName = memberProject(resolvedMember) ?? null;

  const jobRoles = useJobRoles();
  const roleLabel =
    resolveJobRole(jobRoles, resolvedMember.jobRole)?.label ??
    resolvedMember.role ??
    null;

  const permissionScope = useMemo<AutoApproveScope | null>(() => {
    if (!gatewayUrl || !resolvedMember.agentId || !resolvedMember.sessionId || offline) {
      return null;
    }
    return {
      gatewayUrl,
      agentId: resolvedMember.agentId,
      sessionId: resolvedMember.sessionId,
      ...(node ? { node } : {}),
    };
  }, [gatewayUrl, resolvedMember.agentId, resolvedMember.sessionId, offline, node]);

  const autoApprove = useAgentAutoApprove(ui.ctx, permissionScope);

  const agentFact = useAgentSessionFact(ui, target);

  const sessionMeta = useMemo(
    () =>
      selectAgentSessionMetadata({
        snapshot,
        member: resolvedMember,
        runtime,
        target,
        isPinned: false,
      }),
    [snapshot, resolvedMember, runtime, target],
  );

  const modelControl = useAgentModelControlFact(ui, target, permissionScope);

  const turnFiles = useChatFilesFact(ui, target.laneKey, remote);
  const waiting = useAgentWaitingFact(ui, target);
  const timeline = useChatTimelineFact(ui, target.laneKey);
  const currentStep = useCurrentStepFact(ui, target.laneKey);
  const files = useMemo(() => {
    if (remote) return [];
    const fromTimeline = selectConversationFiles(timeline);
    if (fromTimeline.length === 0) return turnFiles;
    const seen = new Set(fromTimeline.map((f) => f.path));
    const extras = turnFiles.filter((f) => !seen.has(f.path));
    return extras.length > 0 ? [...extras, ...fromTimeline] : fromTimeline;
  }, [remote, timeline, turnFiles]);

  const grantsEntry = useAgentGrantsEntry(ui, {
    agentId: resolvedMember.agentId ?? null,
    harness,
    cwd,
    remote,
    sessionId: resolvedMember.sessionId ?? null,
    startedAt: runtime?.startedAt ?? null,
  });

  const accountDetail = useAgentAccountDetail(
    ui,
    resolvedMember.agentId ?? null,
    harness,
    { remote, stale: offline },
  );

  const runningAccount = useSessionRunningAccountFact(
    ui,
    runtime,
    resolvedMember.agentId ?? null,
    harness,
    { remote, node, offline, stale: offline },
  );

  const accessEntry = useAgentAccessFact(ui, {
    agentId: resolvedMember.agentId ?? null,
    harness,
    cwd,
    remote,
    enabled: !offline,
  });

  const projectsFact = useAgentProjectsFact(ui, {
    agentId: resolvedMember.agentId ?? null,
    harness,
    cwd,
    gatewayUrl,
    currentProjectName,
    baseConfig: grantsEntry.config,
    remote,
    enabled:
      !offline &&
      grantsEntry.status !== "idle" &&
      grantsEntry.status !== "loading",
  });

  const sessionsHistory = useAgentSessionsHistoryFact(ui, {
    agentId: resolvedMember.agentId ?? null,
    currentSessionId: resolvedMember.sessionId ?? null,
    remote,
    enabled: connected,
  });

  const activityEntry = useAgentActivityFact(ui, resolvedMember.agentId ?? null, {
    remote,
    enabled: !offline,
  });

  const ramSnapshot = useAgentRamFact(ui, { enabled: !offline && !remote });

  const standingRules = useMemo(() => {
    if (!resolvedMember.agentId) return "";
    return (
      grantsEntry.config?.scopes?.[`agent:${resolvedMember.agentId}`]?.instructions?.trim() ??
      ""
    );
  }, [grantsEntry.config, resolvedMember.agentId]);

  const { topSkillNames, activeToolServerNames } = useMemo(() => {
    if (!grantsEntry.library || !resolvedMember.agentId) {
      return { topSkillNames: [], activeToolServerNames: [] };
    }
    const view = grantsView(
      grantsEntry.library,
      agentWideConfig(grantsEntry.config, resolvedMember.agentId),
      resolvedMember.agentId,
      grantsEntry.hubEffective,
      grantsEntry.toolRequirements,
    );
    const topSkills = view.skills
      .filter((s) => s.on && !s.locked)
      .slice(0, 3)
      .map((s) => s.name);
    const servers = view.servers
      .filter((s) => s.tools.some((t) => Boolean(t.allowed)))
      .map((s) => s.name);
    return { topSkillNames: topSkills, activeToolServerNames: servers };
  }, [
    grantsEntry.library,
    grantsEntry.config,
    grantsEntry.hubEffective,
    grantsEntry.toolRequirements,
    resolvedMember.agentId,
  ]);

  const compactionLive = isRuntimeCompactionLive({
    gatewayOffline: offline,
    connected,
    memberPresence: resolvedMember.presence,
    runtime,
  });

  const laneSnap = ui.sessionStream
    ? ui.sessionStream.getSnapshot(target.laneKey)
    : null;
  const timelineStatus: AgentPageDataStatus = !laneSnap
    ? "unavailable"
    : laneSnap.streamError
      ? "unavailable"
      : laneSnap.followingHistory && laneSnap.rows.size === 0
        ? "loading"
        : laneSnap.revision > 0 || laneSnap.rows.size > 0
          ? "ready"
          : offline
            ? "unavailable"
            : "ready";

  const laneStream = compactionLive ? laneSnap : null;
  const compacting = Boolean(compactionLive && laneStream?.compaction.active);
  const compactingWaitingCount =
    compacting && laneStream && ui.sessionStream
      ? countWaitingMessagesDuringCompaction(laneStream, (id) =>
          ui.sessionStream.isQueueCommandDismissed(target.laneKey, id),
        )
      : 0;

  const ramReading = !remote ? readingFor(ramSnapshot.usage, resolvedMember.agentId) : null;
  const effectiveLimits = ramSnapshot.settings
    ? resolveEffectiveMemoryLimits(
        ramSnapshot.settings,
        harness,
        resolvedMember.agentId ?? null,
      )
    : null;
  const parsedMax = parseMemoryLimitBytes(effectiveLimits?.memoryMax);
  const ramLimitMaxBytes =
    parsedMax.ok && parsedMax.bytes != null && Number.isFinite(parsedMax.bytes)
      ? parsedMax.bytes
      : null;

  const summary = useMemo(
    () =>
      selectAgentPageSummary({
        agent: agentFact,
        currentStep,
        roleLabel,
        currentProjectName:
          projectsFact.memberships.find((m) => m.current)?.name ?? currentProjectName,
        modelControl,
        sessionMeta,
        grants: grantsEntry.summary,
        topSkillNames,
        activeToolServerNames,
        standingRules,
        account: accountDetail.summary,
        runningAccount,
        access: accessEntry.access,
        accessStatus: accessEntry.status,
        memberships: projectsFact.memberships,
        projectsStatus: projectsFact.status,
        endedSessions: sessionsHistory.sessions,
        endedSessionsStatus: sessionsHistory.status,
        files,
        waiting,
        timeline,
        timelineStatus,
        activityPoints: activityEntry.points,
        ramCurrentBytes: ramReading?.currentBytes ?? null,
        ramPeakBytes: ramReading?.peakBytes ?? null,
        ramLimitMaxBytes,
        ramStatus: ramSnapshot.status,
        compacting,
        compactingWaitingCount,
      }),
    [
      agentFact,
      currentStep,
      roleLabel,
      projectsFact.memberships,
      projectsFact.status,
      currentProjectName,
      modelControl,
      sessionMeta,
      grantsEntry.summary,
      topSkillNames,
      activeToolServerNames,
      standingRules,
      accountDetail.summary,
      runningAccount,
      accessEntry.access,
      accessEntry.status,
      sessionsHistory.sessions,
      sessionsHistory.status,
      files,
      waiting,
      timeline,
      timelineStatus,
      activityEntry.points,
      ramReading?.currentBytes,
      ramReading?.peakBytes,
      ramLimitMaxBytes,
      ramSnapshot.status,
      compacting,
      compactingWaitingCount,
    ],
  );

  const toggleSection = useCallback((id: AgentPageSectionId) => {
    setActiveSection((cur) => (cur === id ? null : id));
  }, []);

  return {
    target,
    member: resolvedMember,
    runtime,
    offline,
    connected,
    summary,
    activeSection,
    activityStyle,
    setActiveSection,
    toggleSection,
    setActivityStyle,
    grantsEntry,
    accountDetail,
    runningAccount,
    accessEntry,
    projectsFact,
    sessionsHistory,
    activityEntry,
    ramSnapshot,
    files,
    waiting,
    timeline,
    timelineStatus,
    modelControl,
    sessionMeta,
    standingRules,
    autoApprove,
    permissionScope,
    pageOpenedAt,
  };
}
