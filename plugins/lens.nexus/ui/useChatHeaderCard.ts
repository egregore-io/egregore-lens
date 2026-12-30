/**
 * Thin composition hook for the chat header card.
 *
 * Takes ONLY the chat identity (`target`) and existing store handle (`ui`):
 * facts come UP from each kind's own shared store via `agentSessionSelectors`,
 * preferences come from `chatHeaderCardPreferencesStore`, and all display rules
 * come from `chatHeaderCardModel`. Commands stay separate in
 * `chatHeaderCardCommands.ts`.
 */

import { useMemo } from "react";
import { useSessionRunningAccountFact } from "./agentAccountStore";
import type {
  AgentChatTarget,
  AgentContextFact,
  AgentHelperFact,
  AgentSessionFact,
  AgentTicketsFact,
  ChatFileFact,
  ChatInboxFact,
  ChatShellFact,
  SessionRunningAccountFact,
} from "./agentSessionFacts";
import {
  selectAgentContext,
  selectAgentHelpers,
  selectAgentSession,
  useAgentMemberAndRuntime,
  useAgentTicketsFact,
  useChatFilesFact,
  useChatInboxFact,
  useChatShellFact,
} from "./agentSessionSelectors";
import {
  CARD_SECTION_ORDER,
  moveEditorSectionUp,
  moveSection,
  selectCardSummary,
  toggleSectionVisibility,
  type ChatHeaderCardPreferences,
  type ChatHeaderCardSectionId,
  type ChatHeaderCardSummary,
} from "./chatHeaderCardModel";
import {
  updateChatHeaderCardPreferences,
  useChatHeaderCardPreferences,
} from "./chatHeaderCardPreferencesStore";
import type { NexusUi } from "./runtime";

export type ChatHeaderCardPreferenceActions = Readonly<{
  setExpanded: (expanded: boolean) => void;
  togglePinned: () => void;
  setSectionOrder: (order: readonly ChatHeaderCardSectionId[] | undefined) => void;
  moveSection: (fromIndex: number, toIndex: number) => void;
  moveEditorSectionUp: (index: number) => void;
  toggleSection: (id: ChatHeaderCardSectionId, enabled: boolean) => void;
  restoreDefaults: () => void;
}>;

export type ChatHeaderCardViewModel = Readonly<{
  agent: AgentSessionFact;
  context: AgentContextFact;
  account: SessionRunningAccountFact;
  files: readonly ChatFileFact[];
  tickets: AgentTicketsFact;
  helpers: readonly AgentHelperFact[];
  inbox: ChatInboxFact;
  shell: ChatShellFact;
  preferences: ChatHeaderCardPreferences;
  summary: ChatHeaderCardSummary;
  prefActions: ChatHeaderCardPreferenceActions;
}>;

export function useChatHeaderCard(
  ui: NexusUi,
  target: AgentChatTarget,
  options?: {
    frameKey?: string | null;
    defaultOrder?: readonly ChatHeaderCardSectionId[];
  },
): ChatHeaderCardViewModel {
  const defaultOrder = options?.defaultOrder ?? CARD_SECTION_ORDER;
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
  const context = useMemo(
    () => selectAgentContext(runtime, offline),
    [runtime, offline],
  );
  const helpers = useMemo(
    () => selectAgentHelpers(member, runtime, offline, watch),
    [member, runtime, offline, watch],
  );
  const files = useChatFilesFact(ui, target.laneKey, agent.remote);
  const resolvedTarget = useMemo<AgentChatTarget>(
    () => ({
      laneKey: target.laneKey,
      agentId: agent.agentId,
      sessionId: agent.sessionId,
      node: agent.node,
      name: agent.name,
      gatewayUrl: snapshot?.status?.gatewayUrl ?? target.gatewayUrl ?? null,
    }),
    [
      target.laneKey,
      agent.agentId,
      agent.sessionId,
      agent.node,
      agent.name,
      snapshot?.status?.gatewayUrl,
      target.gatewayUrl,
    ],
  );
  const tickets = useAgentTicketsFact(resolvedTarget.agentId, agent.remote);
  const inbox = useChatInboxFact(ui, resolvedTarget);
  const shell = useChatShellFact(resolvedTarget, options?.frameKey);
  const account = useSessionRunningAccountFact(
    ui,
    runtime,
    resolvedTarget.agentId,
    runtime?.harness ?? member?.agent ?? "",
    {
      remote: agent.remote,
      node: resolvedTarget.node,
      offline,
      stale: Boolean(offline || runtime?.stoppedAt != null || agent.signInRequired),
    },
  );
  const preferences = useChatHeaderCardPreferences(target.laneKey);

  const summary = useMemo(
    () =>
      selectCardSummary(
        { agent, account, files, tickets, helpers, inbox, shell },
        preferences,
        defaultOrder,
      ),
    [agent, account, files, tickets, helpers, inbox, shell, preferences, defaultOrder],
  );

  const offered = summary.offeredSections;
  const laneKey = target.laneKey;
  const prefActions = useMemo<ChatHeaderCardPreferenceActions>(
    () => ({
      setExpanded: (expanded) =>
        updateChatHeaderCardPreferences(laneKey, (prev) => ({ ...prev, expanded })),
      togglePinned: () =>
        updateChatHeaderCardPreferences(laneKey, (prev) => ({ ...prev, pinned: !prev.pinned })),
      setSectionOrder: (order) =>
        updateChatHeaderCardPreferences(laneKey, (prev) => ({ ...prev, order })),
      moveSection: (fromIndex, toIndex) =>
        updateChatHeaderCardPreferences(laneKey, (prev) => ({
          ...prev,
          order: moveSection(prev.order, offered, fromIndex, toIndex),
        })),
      moveEditorSectionUp: (index) =>
        updateChatHeaderCardPreferences(laneKey, (prev) => ({
          ...prev,
          order: moveEditorSectionUp(prev.order, offered, index),
        })),
      toggleSection: (id, enabled) =>
        updateChatHeaderCardPreferences(laneKey, (prev) => ({
          ...prev,
          order: toggleSectionVisibility(prev.order, offered, id, enabled),
        })),
      restoreDefaults: () =>
        updateChatHeaderCardPreferences(laneKey, (prev) => ({ ...prev, order: undefined })),
    }),
    [laneKey, offered],
  );

  return {
    agent,
    context,
    account,
    files,
    tickets,
    helpers,
    inbox,
    shell,
    preferences,
    summary,
    prefActions,
  };
}
