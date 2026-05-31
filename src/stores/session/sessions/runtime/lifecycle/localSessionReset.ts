import type { MutableRefObject } from "react";

import type { SessionUiState } from "@/lib/sessionEvents";
import type { ChatMessage, ContextSnapshot, ToolCallChip } from "@/lib/types";
import type { SessionMeta } from "@/transport/bridge/sessionRuntimeBridge";
import type {
  ChatHydrationStatus,
  OverseerRuntimeStatus,
  OptimisticUserMessage,
  PendingMessage,
} from "../types";

type UpdateToolCalls = (
  nextOrUpdater:
    | ToolCallChip[]
    | ((previous: ToolCallChip[]) => ToolCallChip[]),
) => void;

export type LocalSessionResetDeps = {
  acceptActiveTurnEventsRef: MutableRefObject<boolean>;
  mountedRef: MutableRefObject<boolean>;
  messagesRef: MutableRefObject<ChatMessage[]>;
  optimisticUserMessagesRef: MutableRefObject<OptimisticUserMessage[]>;
  pendingRef: MutableRefObject<PendingMessage[]>;
  queuedAgentContextPathsRef: MutableRefObject<Set<string>>;
  queuedAgentContextRemovalPathsRef: MutableRefObject<Set<string>>;
  sessionIdRef: MutableRefObject<string | null>;
  snapshotRef: MutableRefObject<ContextSnapshot | null>;
  staleTurnNotRunningCountRef: MutableRefObject<number>;
  taskIdRef: MutableRefObject<string | null>;
  clearStreaming: () => void;
  setActiveSessionMeta: (value: SessionMeta | null) => void;
  setBootError: (value: string | null) => void;
  setChatHydrationStatus: (value: ChatHydrationStatus) => void;
  setChatViewport: (value: Record<string, unknown> | null) => void;
  setInFlight: (value: boolean) => void;
  setMessages: (value: ChatMessage[]) => void;
  setOptimisticUserMessages: (value: OptimisticUserMessage[]) => void;
  setOverseerStatus: (value: OverseerRuntimeStatus | null) => void;
  setPending: (value: PendingMessage[]) => void;
  setQueuedAgentContextPaths: (value: Set<string>) => void;
  setQueuedAgentContextRemovalPaths: (value: Set<string>) => void;
  setSessionId: (value: string | null) => void;
  setSessionUiState: (value: SessionUiState | null) => void;
  setSnapshot: (value: ContextSnapshot | null) => void;
  updateToolCalls: UpdateToolCalls;
};

export type LocalSessionResetOptions = {
  activeSessionMeta?: SessionMeta | null;
  bootError?: string | null;
  chatHydrationStatus?: ChatHydrationStatus;
  clearActiveTurn?: boolean;
  clearBootError?: boolean;
  clearMessages?: boolean;
  clearOptimisticUserMessages?: boolean;
  clearOverseerStatus?: boolean;
  clearPending?: boolean;
  clearQueuedAgentContext?: boolean;
  clearSessionUiState?: boolean;
  clearSnapshot?: boolean;
  clearStreaming?: boolean;
  clearToolCalls?: boolean;
  clearViewport?: boolean;
  inFlight?: boolean;
  mounted?: boolean;
  sessionId?: string | null;
};

export function clearQueuedAgentContextState(deps: LocalSessionResetDeps) {
  deps.queuedAgentContextPathsRef.current = new Set<string>();
  deps.setQueuedAgentContextPaths(deps.queuedAgentContextPathsRef.current);
  deps.queuedAgentContextRemovalPathsRef.current = new Set<string>();
  deps.setQueuedAgentContextRemovalPaths(
    deps.queuedAgentContextRemovalPathsRef.current,
  );
}

export function resetLocalSessionState(
  deps: LocalSessionResetDeps,
  options: LocalSessionResetOptions = {},
) {
  if ("sessionId" in options) {
    deps.sessionIdRef.current = options.sessionId ?? null;
    deps.setSessionId(options.sessionId ?? null);
  }
  if ("activeSessionMeta" in options) {
    deps.setActiveSessionMeta(options.activeSessionMeta ?? null);
  }
  if (options.clearSnapshot) {
    deps.snapshotRef.current = null;
    deps.setSnapshot(null);
  }
  if (options.clearMessages) {
    deps.messagesRef.current = [];
    deps.setMessages([]);
  }
  if (options.clearOptimisticUserMessages) {
    deps.optimisticUserMessagesRef.current = [];
    deps.setOptimisticUserMessages([]);
  }
  if (options.clearToolCalls) {
    deps.updateToolCalls([]);
  }
  if (options.chatHydrationStatus) {
    deps.setChatHydrationStatus(options.chatHydrationStatus);
  }
  if (options.clearViewport) {
    deps.setChatViewport(null);
  }
  if (options.clearSessionUiState) {
    deps.setSessionUiState(null);
  }
  if (options.clearOverseerStatus) {
    deps.setOverseerStatus(null);
  }
  if (options.clearStreaming) {
    deps.clearStreaming();
  }
  if (options.clearPending) {
    deps.pendingRef.current = [];
    deps.setPending([]);
  }
  if (options.clearQueuedAgentContext) {
    clearQueuedAgentContextState(deps);
  }
  if (options.clearActiveTurn) {
    deps.taskIdRef.current = null;
    deps.acceptActiveTurnEventsRef.current = false;
    deps.staleTurnNotRunningCountRef.current = 0;
  }
  if ("inFlight" in options) {
    deps.setInFlight(Boolean(options.inFlight));
  }
  if ("mounted" in options) {
    deps.mountedRef.current = Boolean(options.mounted);
  }
  if (options.clearBootError) {
    deps.setBootError(options.bootError ?? null);
  }
}
