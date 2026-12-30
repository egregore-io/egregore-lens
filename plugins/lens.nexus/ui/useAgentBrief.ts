/**
 * Thin composition hook for the Obsidian Deco Agent Brief (right rail).
 *
 * Takes ONLY the chat identity (`target`) and existing store handle (`ui`):
 * facts come UP from shared per-kind stores via `agentSessionSelectors`,
 * `agentGrantsStore`, and `agentAccountStore`. Never copies facts into a
 * page-local store and never reloads on reopen. Commands stay separate in
 * `agentBriefCommands.ts`.
 */

import { useMemo } from "react";
import { useAgentAccountFact, useSessionRunningAccountFact } from "./agentAccountStore";
import { useAgentGrantsFact } from "./agentGrantsStore";
import type {
  AgentAccountSummaryFact,
  AgentChatTarget,
  AgentContextFact,
  AgentGrantsSummaryFact,
  AgentHelperFact,
  AgentModelControlFact,
  AgentSessionFact,
  AgentSessionMetadataFact,
  AgentTimelineEventFact,
  AgentWaitingItemFact,
  ChatFileFact,
  ChatInboxFact,
} from "./agentSessionFacts";
import {
  selectAgentContext,
  selectAgentHelpers,
  selectAgentSession,
  selectAgentSessionMetadata,
  useAgentMemberAndRuntime,
  useAgentModelControlFact,
  useAgentWaitingFact,
  selectConversationFiles,
  useCurrentStepFact,
  useChatInboxFact,
  useChatTimelineFact,
} from "./agentSessionSelectors";
import {
  selectBriefSummary,
  type AgentBriefSummary,
} from "./agentBriefModel";
import type { AutoApproveScope } from "./components/AgentAutoApprove";
import { isOwnerPeerLink, peerLinksLookupScopeKey, usePeerLinkLookup } from "./linksApi";
import type { NexusUi } from "./runtime";

export type AgentBriefViewModel = Readonly<{
  agent: AgentSessionFact;
  context: AgentContextFact;
  files: readonly ChatFileFact[];
  helpers: readonly AgentHelperFact[];
  inbox: ChatInboxFact;
  waiting: readonly AgentWaitingItemFact[];
  timeline: readonly AgentTimelineEventFact[];
  modelControl: AgentModelControlFact;
  sessionMeta: AgentSessionMetadataFact;
  grants: AgentGrantsSummaryFact;
  account: AgentAccountSummaryFact;
  summary: AgentBriefSummary;
}>;

export function useAgentBrief(
  ui: NexusUi,
  target: AgentChatTarget,
  options?: {
    isPinned?: boolean;
    permissionScope?: AutoApproveScope | null;
  },
): AgentBriefViewModel {
  const { snapshot, member, runtime, offline, attention, watch } = useAgentMemberAndRuntime(
    ui,
    target,
  );

  const agent = useMemo(
    () => selectAgentSession(snapshot, target, attention),
    [
      snapshot,
      attention,
      target.laneKey,
      target.agentId,
      target.sessionId,
      target.node,
      target.name,
      target.gatewayUrl,
    ],
  );

  // The brief can be drawn before Nexus is connected, or know only a name. The key of
  // the conversation follows the live roster, so it is right as soon as the roster is.
  const gatewayUrl = snapshot?.status?.gatewayUrl ?? target.gatewayUrl ?? null;
  const laneKey =
    agent.agentId && agent.sessionId && typeof ui.sessionLaneKey === "function"
      ? ui.sessionLaneKey(agent.name, {
          agentId: agent.agentId,
          sessionId: agent.sessionId,
          ...(gatewayUrl ? { gatewayUrl } : {}),
          ...(agent.node ? { node: agent.node } : {}),
        })
      : target.laneKey;

  const resolvedTarget = useMemo<AgentChatTarget>(
    () => ({
      laneKey,
      agentId: agent.agentId,
      sessionId: agent.sessionId,
      node: agent.node,
      name: agent.name,
      gatewayUrl: snapshot?.status?.gatewayUrl ?? target.gatewayUrl ?? null,
    }),
    [
      laneKey,
      agent.agentId,
      agent.sessionId,
      agent.node,
      agent.name,
      snapshot?.status?.gatewayUrl,
      target.gatewayUrl,
    ],
  );

  const context = useMemo(
    () => selectAgentContext(runtime, offline),
    [runtime, offline],
  );
  const helpers = useMemo(
    () => selectAgentHelpers(member, runtime, offline, watch),
    [member, runtime, offline, watch],
  );
  const inbox = useChatInboxFact(ui, resolvedTarget);
  const waiting = useAgentWaitingFact(ui, resolvedTarget);
  const timeline = useChatTimelineFact(ui, laneKey);
  const currentStep = useCurrentStepFact(ui, laneKey);
  const files = useMemo(
    () => (agent.remote ? [] : selectConversationFiles(timeline)),
    [agent.remote, timeline],
  );

  const link = usePeerLinkLookup(
    ui.ctx?.backend,
    offline ? null : snapshot?.status?.gatewayUrl,
    resolvedTarget.node,
    peerLinksLookupScopeKey(snapshot?.sourceEpoch, snapshot?.status?.sourceGeneration, ui.store?.cacheAuthority),
  );
  const mayControl = !agent.remote || isOwnerPeerLink(link);
  const sessionMeta = useMemo(
    () =>
      selectAgentSessionMetadata({
        snapshot,
        member,
        runtime,
        target: resolvedTarget,
        isPinned: options?.isPinned,
        mayControl,
      }),
    [snapshot, member, runtime, resolvedTarget, options?.isPinned, mayControl],
  );

  const permissionScope = useMemo<AutoApproveScope | null>(() => {
    if (options?.permissionScope !== undefined) return options.permissionScope;
    if (!resolvedTarget.gatewayUrl || !resolvedTarget.agentId || !resolvedTarget.sessionId) {
      return null;
    }
    return {
      gatewayUrl: resolvedTarget.gatewayUrl,
      agentId: resolvedTarget.agentId,
      sessionId: resolvedTarget.sessionId,
      ...(resolvedTarget.node ? { node: resolvedTarget.node } : {}),
    };
  }, [
    options?.permissionScope,
    resolvedTarget.gatewayUrl,
    resolvedTarget.agentId,
    resolvedTarget.sessionId,
    resolvedTarget.node,
  ]);

  const modelControl = useAgentModelControlFact(ui, resolvedTarget, permissionScope);

  const grants = useAgentGrantsFact(ui, {
    agentId: agent.agentId,
    harness: sessionMeta.harness,
    cwd: sessionMeta.cwd,
    remote: agent.remote,
    sessionId: agent.sessionId,
    startedAt: sessionMeta.startedAt,
  });

  const staleForAccounts = Boolean(
    offline || sessionMeta.runtimeStopped || agent.signInRequired,
  );
  const account = useAgentAccountFact(ui, agent.agentId, sessionMeta.harness, {
    remote: agent.remote,
    stale: staleForAccounts,
  });

  const runningAccount = useSessionRunningAccountFact(
    ui,
    runtime,
    agent.agentId,
    runtime?.harness ?? member?.agent ?? "",
    { remote: agent.remote, node: agent.node, offline, stale: staleForAccounts },
  );

  const summary = useMemo(
    () =>
      selectBriefSummary({
        agent,
        currentStep,
        context,
        files,
        helpers,
        inbox,
        waiting,
        timeline,
        modelControl,
        sessionMeta,
        grants,
        runningAccount,
      }),
    [
      agent,
      currentStep,
      context,
      files,
      helpers,
      inbox,
      waiting,
      timeline,
      modelControl,
      sessionMeta,
      grants,
      runningAccount,
    ],
  );

  return {
    agent,
    context,
    files,
    helpers,
    inbox,
    waiting,
    timeline,
    modelControl,
    sessionMeta,
    grants,
    account,
    summary,
  };
}
