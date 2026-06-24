import { useMemo, type ReactNode } from "react";

import type {
  ChatInput,
  ChatPort,
  ChatSessionStatus,
  ModelSelection,
} from "@/ports";
import { SessionRuntimeProvider } from "./runtime/SessionRuntimeProvider";
import { useSessionRuntime } from "./runtime/sessionRuntimeContext";
import type { WorkspaceContextValue } from "./runtime/types";
import { ScaffoldStateProvider } from "@/stores/ai/scaffolds/scaffoldStateStore";
import {
  useSessionStore as useSessionSliceStore,
  resolveActiveModelProvider,
} from "@/stores/session/store/sessionStore";

export type SessionStoreValue = WorkspaceContextValue;

export function SessionStoreProvider({ children }: { children: ReactNode }) {
  return (
    <ScaffoldStateProvider>
      <SessionRuntimeProvider>{children}</SessionRuntimeProvider>
    </ScaffoldStateProvider>
  );
}

export function useSessionStore(): SessionStoreValue {
  return useSessionRuntime();
}

export function useChatPort(): ChatPort {
  const session = useSessionStore();
  // Phase 2 (session-store plan): the active profile is read from the per-session store
  // slice (the source of truth), falling back to the provider until consumers fully
  // migrate. The Phase-1 mirror keeps the slice in sync, so this is value-equivalent
  // today and flips the read source without behavior change.
  const sliceProfile = useSessionSliceStore((state) =>
    state.currentSessionId
      ? state.sessions[state.currentSessionId]?.profile ?? null
      : null,
  );
  // Session-local model override (Zustand cache). A mid-chat model swap is stored
  // on the session slice and WINS over the profile's provider. A fresh session has
  // no override, so new chats fall back to the profile (the model reverts). The
  // "__draft__" slot mirrors DRAFT_KEY so a pre-session change shows immediately.
  const sliceModel = useSessionSliceStore((state) => {
    const id = state.currentSessionId ?? "__draft__";
    return state.sessions[id]?.model ?? null;
  });
  const activeProfile = sliceProfile ?? session.activeProfile;
  const activeModel = activeProfile
    ? {
        // Default is ALWAYS the current profile's model (read from the store).
        // sliceModel is a session-local override that exists only after a
        // deliberate mid-session change and stays on that chat; a fresh chat has
        // none. resolveActiveModelProvider never returns null now.
        provider: resolveActiveModelProvider(sliceModel, activeProfile.bundle.provider),
        reasoningEffort: session.reasoningEffort,
      }
    : null;
  const status = resolveChatStatus({
    bootError: session.bootError,
    inFlight: session.inFlight,
    readonly: Boolean(session.readonlyBranchView),
    ready: session.ready,
  });

  return useMemo<ChatPort>(
    () => ({
      activeModel,
      activeProfile,
      activeSessionMeta: session.activeSessionMeta,
      auxLaneState: session.auxLaneState,
      apiMode: session.apiMode,
      bootError: session.bootError,
      branchFromMessage: session.actions.branchFromMessage,
      chatHydrationStatus: session.chatHydrationStatus,
      chatProjectionMode: session.chatProjectionMode,
      chatViewport: session.chatViewport,
      continueSession: session.actions.continueSession,
      editMessage: session.actions.editMessage,
      inFlight: session.inFlight,
      messages: session.messages,
      invokeScaffold: (input) =>
        session.actions.invokeScaffold(
          input.scaffoldType,
          input.operation,
          input.params,
        ),
      listRewindSnapshots: session.actions.listRewindSnapshots,
      newChat: session.actions.newChat,
      overseerStatus: session.overseerStatus,
      pendingMessages: session.pending,
      queuedAgentContextAddCount: session.queuedAgentContextPaths.size,
      queuedAgentContextRemovalCount:
        session.queuedAgentContextRemovalPaths.size,
      readonlyBranchView: session.readonlyBranchView,
      ready: session.ready,
      rememberViewport: session.actions.rememberSurfaceViewport,
      removeQueuedMessage: session.actions.removeQueued,
      rewindTo: session.actions.rewindTo,
      rows: session.stream,
      sendQueuedMessages: session.actions.sendQueuedNow,
      sendMessage: (input: ChatInput) =>
        session.actions.send(input.text, input.mode),
      selectSession: session.actions.selectSession,
      sessionId: session.sessionId,
      refreshContext: session.actions.refreshContext,
      refreshProfiles: session.actions.refreshProfiles,
      setApiMode: session.actions.setApiMode,
      setChatProjectionMode: session.actions.setChatProjectionMode,
      snapshot: session.snapshot,
      setModel: (model: ModelSelection) =>
        Promise.all([
          session.actions.setModelProvider(model.provider),
          session.actions.setReasoningEffort(model.reasoningEffort),
        ]).then(() => undefined),
      status,
      stop: session.actions.stop,
      switchProfile: session.actions.switchProfile,
      toolCalls: session.toolCalls,
    }),
    [
      activeModel,
      status,
      activeProfile,
      session.activeSessionMeta,
      session.auxLaneState,
      session.actions.branchFromMessage,
      session.actions.continueSession,
      session.actions.editMessage,
      session.actions.invokeScaffold,
      session.actions.listRewindSnapshots,
      session.actions.newChat,
      session.actions.rememberSurfaceViewport,
      session.actions.removeQueued,
      session.actions.rewindTo,
      session.actions.refreshContext,
      session.actions.refreshProfiles,
      session.actions.send,
      session.actions.sendQueuedNow,
      session.actions.selectSession,
      session.actions.setApiMode,
      session.actions.setChatProjectionMode,
      session.actions.setModelProvider,
      session.actions.setReasoningEffort,
      session.actions.stop,
      session.actions.switchProfile,
      session.apiMode,
      session.bootError,
      session.chatHydrationStatus,
      session.chatProjectionMode,
      session.chatViewport,
      session.inFlight,
      session.messages,
      session.overseerStatus,
      session.pending,
      session.queuedAgentContextPaths,
      session.queuedAgentContextRemovalPaths,
      session.readonlyBranchView,
      session.ready,
      session.sessionId,
      session.snapshot,
      session.stream,
      session.toolCalls,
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
