import { useMemo } from "react";
import type {
  ChatInput,
  ChatPort,
  ChatSessionStatus,
  ModelSelection,
} from "@/ports/ChatPort";
import { useWorkspace } from "@/workspace/WorkspaceProvider";

export function useWorkspaceChatPort(): ChatPort {
  const workspace = useWorkspace();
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
      listRewindSnapshots: workspace.actions.listRewindSnapshots,
      overseerStatus: workspace.overseerStatus,
      pendingMessages: workspace.pending,
      readonlyBranchView: workspace.readonlyBranchView,
      ready: workspace.ready,
      rememberViewport: workspace.actions.rememberSurfaceViewport,
      removeQueuedMessage: workspace.actions.removeQueued,
      rewindTo: workspace.actions.rewindTo,
      rows: workspace.stream,
      sendQueuedMessages: workspace.actions.sendQueuedNow,
      sendMessage: (input: ChatInput) =>
        workspace.actions.send(input.text, input.mode),
      selectSession: workspace.actions.selectSession,
      sessionId: workspace.sessionId,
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
      workspace.actions.listRewindSnapshots,
      workspace.actions.rememberSurfaceViewport,
      workspace.actions.removeQueued,
      workspace.actions.rewindTo,
      workspace.actions.send,
      workspace.actions.sendQueuedNow,
      workspace.actions.selectSession,
      workspace.actions.setApiMode,
      workspace.actions.setChatProjectionMode,
      workspace.actions.setModelProvider,
      workspace.actions.setReasoningEffort,
      workspace.actions.stop,
      workspace.apiMode,
      workspace.bootError,
      workspace.chatHydrationStatus,
      workspace.chatProjectionMode,
      workspace.chatViewport,
      workspace.inFlight,
      workspace.overseerStatus,
      workspace.pending,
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
