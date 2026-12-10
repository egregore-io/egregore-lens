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
import { useSessionStore as useSessionSliceStore } from "@/stores/session/store/sessionStore";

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

/** Narrow selector for consumers that only need the active session ID (no streaming re-renders). */
export function useActiveChatSessionId(): string | null {
  return useSessionSliceStore((state) => state.currentSessionId);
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
  const activeProfile = sliceProfile ?? session.activeProfile;
  // Single source of truth: the effective profile's provider. No session-local model
  // override and no `??` fallback — a mid-run model change forks a session-specific
  // profile onto the slice (see setModelProvider), so the model is ALWAYS the
  // (possibly forked) profile's provider.
  const activeModel = activeProfile
    ? {
        provider: activeProfile.bundle.provider,
        reasoningEffort: session.reasoningEffort,
      }
    : null;
  const status = resolveChatStatus({
    bootError: session.bootError,
    inFlight: session.inFlight,
    ready: session.ready,
  });

  return useMemo<ChatPort>(
    () => ({
      activeModel,
      activeProfile,
      activeSessionMeta: session.activeSessionMeta,
      apiMode: session.apiMode,
      bootError: session.bootError,
      branchFromMessage: session.actions.branchFromMessage,
      chatHydrationStatus: session.chatHydrationStatus,
      chatProjectionMode: session.chatProjectionMode,
      chatViewport: session.chatViewport,
      pagination: session.chatPagination
        ? {
            ...session.chatPagination,
            loadBefore: session.actions.loadEarlierChat,
          }
        : null,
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
      ready: session.ready,
      rememberViewport: session.actions.rememberSurfaceViewport,
      removeQueuedMessage: session.actions.removeQueued,
      retryQueuedMessage: session.actions.retryQueued,
      rewindTo: session.actions.rewindTo,
      rows: session.stream,
      sendQueuedMessages: session.actions.sendQueuedNow,
      sendMessage: (input: ChatInput) =>
        session.actions.send(
          input.text,
          input.mode,
          input.attachments,
          input.attemptId ? { attemptId: input.attemptId } : undefined,
        ),
      steerMessage: async (input: ChatInput) => {
        const text = input.text.trim();
        if ((input.attachments?.length ?? 0) > 0) {
          throw new Error("Steering with attachments is not supported yet.");
        }
        if (!text) return;
        await session.actions.sendNow(text);
      },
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
      session.actions.branchFromMessage,
      session.actions.continueSession,
      session.actions.editMessage,
      session.actions.invokeScaffold,
      session.actions.listRewindSnapshots,
      session.actions.newChat,
      session.actions.rememberSurfaceViewport,
      session.actions.removeQueued,
      session.actions.retryQueued,
      session.actions.rewindTo,
      session.actions.refreshContext,
      session.actions.refreshProfiles,
      session.actions.send,
      session.actions.sendNow,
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
      session.chatPagination,
      session.actions.loadEarlierChat,
      session.inFlight,
      session.messages,
      session.overseerStatus,
      session.pending,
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
  ready,
}: {
  bootError: string | null;
  inFlight: boolean;
  ready: boolean;
}): ChatSessionStatus {
  if (bootError) return "error";
  if (inFlight) return "running";
  if (ready) return "ready";
  return "booting";
}
