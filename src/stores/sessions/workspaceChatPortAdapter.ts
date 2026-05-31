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
      chatHydrationStatus: workspace.chatHydrationStatus,
      chatViewport: workspace.chatViewport,
      continueSession: workspace.actions.continueSession,
      inFlight: workspace.inFlight,
      readonlyBranchView: workspace.readonlyBranchView,
      ready: workspace.ready,
      rememberViewport: workspace.actions.rememberSurfaceViewport,
      rows: workspace.stream,
      sendMessage: (input: ChatInput) =>
        workspace.actions.send(input.text, input.mode),
      sessionId: workspace.sessionId,
      setModel: (model: ModelSelection) =>
        Promise.all([
          workspace.actions.setModelProvider(model.provider),
          workspace.actions.setReasoningEffort(model.reasoningEffort),
        ]).then(() => undefined),
      status,
      stop: workspace.actions.stop,
      streamingText: workspace.streaming,
    }),
    [
      activeModel,
      status,
      workspace.activeProfile,
      workspace.activeSessionMeta,
      workspace.actions.continueSession,
      workspace.actions.rememberSurfaceViewport,
      workspace.actions.send,
      workspace.actions.setModelProvider,
      workspace.actions.setReasoningEffort,
      workspace.actions.stop,
      workspace.apiMode,
      workspace.bootError,
      workspace.chatHydrationStatus,
      workspace.chatViewport,
      workspace.inFlight,
      workspace.readonlyBranchView,
      workspace.ready,
      workspace.sessionId,
      workspace.stream,
      workspace.streaming,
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
