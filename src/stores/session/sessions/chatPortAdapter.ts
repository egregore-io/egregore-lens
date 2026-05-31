import { useMemo } from "react";
import type {
  ChatInput,
  ChatPort,
  ChatSessionStatus,
  ModelSelection,
} from "@/ports";
import { useSessionStore } from "@/stores/session/sessions/SessionStoreProvider";

// Migration Phase 3 compatibility adapter: ChatPort is the public feature
// contract; this file is deleted when features no longer need runtime-shaped
// session state.
export function useChatPort(): ChatPort {
  const workspace = useSessionStore();
  const activeModel = workspace.activeProfile
    ? {
        provider: workspace.activeProfile.bundle.provider,
        reasoningEffort: workspace.reasoningEffort,
      }
    : null;
  const status = resolveChatStatus({
    bootError: workspace.bootError,
    inFlight: workspace.inFlight,
    readonly: Boolean(workspace.readonlyBranchView),
    ready: workspace.ready,
  });

  return useMemo<ChatPort>(
    () => ({
      activeModel,
      activeProfile: workspace.activeProfile,
      activeSessionMeta: workspace.activeSessionMeta,
      apiMode: workspace.apiMode,
      bootError: workspace.bootError,
      branchFromMessage: workspace.actions.branchFromMessage,
      chatHydrationStatus: workspace.chatHydrationStatus,
      chatProjectionMode: workspace.chatProjectionMode,
      chatViewport: workspace.chatViewport,
      continueSession: workspace.actions.continueSession,
      editMessage: workspace.actions.editMessage,
      inFlight: workspace.inFlight,
      messages: workspace.messages,
      invokeScaffold: (input) =>
        workspace.actions.invokeScaffold(
          input.scaffoldType,
          input.operation,
          input.params,
        ),
      listRewindSnapshots: workspace.actions.listRewindSnapshots,
      newChat: workspace.actions.newChat,
      overseerStatus: workspace.overseerStatus,
      pendingMessages: workspace.pending,
      profiles: workspace.profiles,
      queuedAgentContextAddCount: workspace.queuedAgentContextPaths.size,
      queuedAgentContextRemovalCount:
        workspace.queuedAgentContextRemovalPaths.size,
      readonlyBranchView: workspace.readonlyBranchView,
      ready: workspace.ready,
      rememberViewport: workspace.actions.rememberSurfaceViewport,
      removeQueuedMessage: workspace.actions.removeQueued,
      rewindTo: workspace.actions.rewindTo,
      rows: workspace.stream,
      scaffolds: workspace.snapshot?.scaffolds ?? [],
      sendQueuedMessages: workspace.actions.sendQueuedNow,
      sendMessage: (input: ChatInput) =>
        workspace.actions.send(input.text, input.mode),
      selectSession: workspace.actions.selectSession,
      sessionId: workspace.sessionId,
      refreshContext: workspace.actions.refreshContext,
      refreshProfiles: workspace.actions.refreshProfiles,
      setApiMode: workspace.actions.setApiMode,
      setChatProjectionMode: workspace.actions.setChatProjectionMode,
      snapshot: workspace.snapshot,
      setModel: (model: ModelSelection) =>
        Promise.all([
          workspace.actions.setModelProvider(model.provider),
          workspace.actions.setReasoningEffort(model.reasoningEffort),
        ]).then(() => undefined),
      status,
      stop: workspace.actions.stop,
      streamingText: workspace.streaming,
      switchProfile: workspace.actions.switchProfile,
      toolCalls: workspace.toolCalls,
    }),
    [
      activeModel,
      status,
      workspace.activeProfile,
      workspace.activeSessionMeta,
      workspace.actions.branchFromMessage,
      workspace.actions.continueSession,
      workspace.actions.editMessage,
      workspace.actions.invokeScaffold,
      workspace.actions.listRewindSnapshots,
      workspace.actions.newChat,
      workspace.actions.rememberSurfaceViewport,
      workspace.actions.removeQueued,
      workspace.actions.rewindTo,
      workspace.actions.refreshContext,
      workspace.actions.refreshProfiles,
      workspace.actions.send,
      workspace.actions.sendQueuedNow,
      workspace.actions.selectSession,
      workspace.actions.setApiMode,
      workspace.actions.setChatProjectionMode,
      workspace.actions.setModelProvider,
      workspace.actions.setReasoningEffort,
      workspace.actions.stop,
      workspace.actions.switchProfile,
      workspace.apiMode,
      workspace.bootError,
      workspace.chatHydrationStatus,
      workspace.chatProjectionMode,
      workspace.chatViewport,
      workspace.inFlight,
      workspace.messages,
      workspace.overseerStatus,
      workspace.pending,
      workspace.profiles,
      workspace.queuedAgentContextPaths,
      workspace.queuedAgentContextRemovalPaths,
      workspace.readonlyBranchView,
      workspace.ready,
      workspace.sessionId,
      workspace.snapshot,
      workspace.stream,
      workspace.streaming,
      workspace.toolCalls,
    ],
  );
}

function resolveChatStatus({
  bootError,
  inFlight,
  readonly,
  ready,
}: {
  bootError: string | null;
  inFlight: boolean;
  readonly: boolean;
  ready: boolean;
}): ChatSessionStatus {
  if (bootError) return "error";
  if (readonly) return "readonly";
  if (inFlight) return "running";
  if (ready) return "ready";
  return "booting";
}
