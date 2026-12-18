import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { SessionRuntimeContext } from "./sessionRuntimeContext";
import { registerTabStateCarrier } from "@/stores/workbench/windows/tabStateCarriers";
import { egregoreSessionIdFromTargetBinding } from "@/ui/workbench/protocol/chatPaneBinding";
import type { SurfaceInstance } from "@/ui/workbench/protocol/tiling";
import {
  type ActiveProfileResult,
  type ProfileMeta,
} from "@/runtime/types/profiles";
import {
  type InitResult,
  type SessionMeta,
} from "@/runtime/types/sessions";
import type { SendMode } from "@/runtime/types/chat";
import { useLensRuntime } from "@/runtime";
import { useSessionStore } from "@/stores/session/store/sessionStore";
import type { SessionUiState } from "@/lib/sessionEvents";
import { logData } from "@/lib/dataLog";
import {
  chatRowsToState,
  type ChatUiRow,
} from "@/stores/session/sessions/displayShape/chatRowCache";
import {
  displayShapeBrokerEnabled,
  loadCommittedShape,
} from "@/stores/session/sessions/displayShape/broker";
import { chatRowsFromBrokerShape } from "@/stores/session/sessions/displayShape/brokerRows";
import {
  EMPTY_PACT_VIEWPORT_SNAPSHOT,
  pactViewportStoreFor,
  type PactViewportIdentity,
} from "@/stores/session/sessions/displayShape/pactViewportStore";
import {
  buildRunErrorChatMessage,
  chatMessagesRenderEqual,
  normalizeChatMessages,
  pruneResolvedOptimisticMessages,
  reconcileChatMessages,
  shouldPreserveVisibleLiveRows,
} from "./chat";
import {
  activeProfileFromInit,
  ensureActiveProfileMeta,
  forgetRememberedActiveSessionId,
  normalizeReasoningEffort,
  readRememberedActiveSessionId,
  registerSessionCacheEvictor,
  rememberActiveSessionId,
  removeLocalSessionCaches,
  sessionTerminalIsAssistant,
} from "./session";
import { pinAguiSession } from "./aguiComponentStore";
import { useSessionToolCalls } from "./useSessionToolCalls";
import { useSessionChatStream } from "./useSessionChatStream";
import {
  finalizeRunningToolCalls,
  hydrateToolCallsFromSnapshot,
  mergeHydratedToolCalls,
  hydrateToolCallsFromSessionEvents,
} from "./tools";
import { traceWorkspace } from "./trace";
import {
  buildLiveResponseSegmentMessage,
  dedupeChatMessages,
  mergeUncommittedTailMessages,
  attachCommittedPactIdsToLiveSegments,
  isLiveSegmentCoveredByCommittedMessage,
  loadSessionEventChatMessages,
  mergeLiveResponseSegments,
  pruneCoveredLiveResponseSegments,
  useSessionStreamingBuffers,
  withoutLiveResponseSegments,
  type LiveResponseSegmentInput,
} from "./stream";
import {
  applyInitResult,
  type LocalSessionResetDeps,
} from "./lifecycle";
import type {
  ChatHydrationStatus,
  ChatProjectionMode,
  HiddenToolStart,
  OptimisticUserMessage,
  OverseerRuntimeStatus,
  PendingMessage,
  ToolCallAnchor,
  WorkspaceContextValue,
} from "./types";
import {
  createSessionQueueStore,
  sessionQueueKey,
  type SessionQueueStore,
} from "./sessionQueueStore";
import type {
  AuxiliaryChatBubble,
  ChatMessage,
  ContextSnapshot,
  LensProjectionWindow,
  ToolCallChip,
} from "@/lib/types";
import { useBackgroundSessionEvents } from "./useBackgroundSessionEvents";
import { useGlobalAguiBridge } from "./useGlobalAguiBridge";
import { useBusChannel } from "@/stores/bus/useBusChannel";
import { useSessionNavigationRuntime } from "./useSessionNavigationRuntime";
import { useSessionRuntimeEventSubscriptions } from "./useSessionRuntimeEventSubscriptions";
import { useActiveSessionSync } from "./useActiveSessionSync";
import { useSessionTurnActions } from "./useSessionTurnActions";
import { useSessionNavigationActions } from "./useSessionNavigationActions";
import { restoreRememberedActiveSessionOnBoot } from "./restoreRememberedSession";

export type { PendingMessage, ReasoningEffort } from "./types";

// Migration Phase 4/9 compatibility boundary: this provider still owns live
// session orchestration while focused session stores and ports take over.

const FALLBACK_LIVE_SEGMENT_SESSION = "__lens_active_live_segments__";

function normalizeSendMode(value: unknown): SendMode {
  return value === "stream" || value === "astream" ? "stream" : "call";
}

const EMPTY_MESSAGES: ChatMessage[] = [];

// The store is keyed by sessionId; the new-chat draft (no sessionId yet) lives under this
// reserved key so its profile stays reactive in the chip before a session is minted.
const DRAFT_KEY = "__draft__";

// SessionRuntimeContext + useSessionRuntime live in ./sessionRuntimeContext (keeps this
// file's exports component-only, so React Fast Refresh can hot-update it).

export function SessionRuntimeProvider({ children }: { children: ReactNode }) {
  const runtime = useLensRuntime();
  const [snapshot, setSnapshot] = useState<ContextSnapshot | null>(null);
  // Phase 3 (session-store plan): messages are SOURCED from the current session's slice;
  // setMessages (value OR functional updater) writes that slice. The provider no longer
  // owns this useState. A stable empty array avoids re-render loops on the empty selector.
  const messages = useSessionStore((state) => {
    const id = state.currentSessionId;
    return (id ? state.sessions[id]?.messages : undefined) ?? EMPTY_MESSAGES;
  });
  const setMessages = useCallback(
    (arg: ChatMessage[] | ((prev: ChatMessage[]) => ChatMessage[])) => {
      const store = useSessionStore.getState();
      const id = store.currentSessionId;
      if (!id) return;
      const prev = store.sessions[id]?.messages ?? EMPTY_MESSAGES;
      const next =
        typeof arg === "function"
          ? (arg as (p: ChatMessage[]) => ChatMessage[])(prev)
          : arg;
      store.patchSlice(id, { messages: next });
    },
    [],
  );
  const [inFlight, setInFlight] = useState(false);
  const [bootError, setBootError] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  // Phase 3 (session-store plan): activeProfile sourced from the store slice (current
  // session, or the draft slot). setActiveProfile (value or updater) writes it.
  const activeProfile = useSessionStore((state) => {
    const id = state.currentSessionId ?? DRAFT_KEY;
    return state.sessions[id]?.profile ?? null;
  });
  const setActiveProfile = useCallback(
    (
      arg:
        | ActiveProfileResult
        | null
        | ((prev: ActiveProfileResult | null) => ActiveProfileResult | null),
    ) => {
      const store = useSessionStore.getState();
      const id = store.currentSessionId ?? DRAFT_KEY;
      const prev = store.sessions[id]?.profile ?? null;
      const next =
        typeof arg === "function"
          ? (arg as (p: ActiveProfileResult | null) => ActiveProfileResult | null)(
              prev,
            )
          : arg;
      store.patchSlice(id, { profile: next });
    },
    [],
  );
  const [profiles, setProfiles] = useState<ProfileMeta[]>([]);
  const [apiMode, setApiMode] = useState<SendMode>("call");
  const [chatProjectionMode, setChatProjectionMode] =
    useState<ChatProjectionMode>("activity_surface");
  const reasoningEffort = normalizeReasoningEffort(
    activeProfile?.bundle.agent_settings?.reasoning_effort,
  );
  const {
    clearStreamingDisplay,
    markStreamingOpaqueReasoning,
    setStreamingSessionId,
    streamingOpaqueReasoning,
    streamingOpaqueReasoningStartedAtRef,
  } = useSessionStreamingBuffers();
  // T-969: one session-owned queue store for this host, keyed by exact
  // session id (or draft visit). Navigation never clears or moves a queue.
  const [, setQueueVersion] = useState(0);
  const sessionQueuesRef = useRef<SessionQueueStore | null>(null);
  if (!sessionQueuesRef.current) {
    sessionQueuesRef.current = createSessionQueueStore(() =>
      setQueueVersion((version) => version + 1),
    );
  }
  const sessionQueues = sessionQueuesRef.current;
  // T-1806 (T-910 story 4): a native chat tab moving to another OS window takes its session's
  // queued follow-ups; this window's queue for that session goes (one window drains it).
  useEffect(
    () =>
      registerTabStateCarrier({
        id: "native-queue",
        export(surface) {
          const sessionId = nativeQueueSessionId(surface);
          const rows = sessionId ? sessionQueues.get(sessionId) : [];
          return rows.length > 0 ? rows : undefined;
        },
        import(surface, value) {
          const sessionId = nativeQueueSessionId(surface);
          if (!sessionId || !Array.isArray(value) || value.length === 0) return;
          const rows = value.filter(
            (row): row is PendingMessage =>
              Boolean(row) && typeof row === "object" && typeof (row as { id?: unknown }).id === "string",
          );
          sessionQueues.update(sessionId, (prev) => [
            ...prev,
            ...rows.filter((row) => !prev.some((held) => held.id === row.id)),
          ]);
        },
        release(surface) {
          const sessionId = nativeQueueSessionId(surface);
          if (sessionId) sessionQueues.drop(sessionId);
        },
      }),
    [sessionQueues],
  );
  const [optimisticUserMessages, setOptimisticUserMessages] = useState<
    OptimisticUserMessage[]
  >([]);
  const [chatHydrationStatus, setChatHydrationStatus] =
    useState<ChatHydrationStatus>("idle");
  const [chatViewport, setChatViewport] = useState<Record<string, unknown> | null>(
    null,
  );
  const [overseerStatus, setOverseerStatus] =
    useState<OverseerRuntimeStatus | null>(null);
  const [auxiliaryBubbles, setAuxiliaryBubbles] = useState<
    AuxiliaryChatBubble[]
  >([]);
  const [sessionUiState, setSessionUiState] = useState<SessionUiState | null>(
    null,
  );
  // Phase 3 (session-store plan): sessionId is SOURCED from the store (currentSessionId);
  // setSessionId writes the store. The provider no longer owns this as a useState.
  const sessionId = useSessionStore((state) => state.currentSessionId);
  const setSessionId = useCallback((next: string | null) => {
    useSessionStore.getState().setCurrent(next);
  }, []);
  const pactViewportStore = useMemo(
    () => pactViewportStoreFor(runtime),
    [runtime],
  );
  useEffect(() => pinAguiSession(sessionId), [sessionId]);
  useEffect(
    () =>
      registerSessionCacheEvictor((evictedSessionId) => {
        pactViewportStore.evictSession(evictedSessionId);
      }),
    [pactViewportStore],
  );
  const primaryViewportIdentity = useMemo<PactViewportIdentity | null>(
    () =>
      sessionId
        ? {
            sessionId,
            agentId: null,
            mode: chatProjectionMode,
          }
        : null,
    [chatProjectionMode, sessionId],
  );
  const subscribePrimaryViewport = useCallback(
    (listener: () => void) => pactViewportStore.subscribe(listener),
    [pactViewportStore],
  );
  const readPrimaryViewport = useCallback(
    () =>
      primaryViewportIdentity
        ? pactViewportStore.getSnapshot(primaryViewportIdentity)
        : EMPTY_PACT_VIEWPORT_SNAPSHOT,
    [pactViewportStore, primaryViewportIdentity],
  );
  const primaryViewport = useSyncExternalStore(
    subscribePrimaryViewport,
    readPrimaryViewport,
    readPrimaryViewport,
  );
  // Phase 3 (session-store plan): activeSessionMeta sourced from the current session slice;
  // setActiveSessionMeta (value or functional updater) writes that slice.
  const activeSessionMeta = useSessionStore((state) => {
    const id = state.currentSessionId;
    return (id ? state.sessions[id]?.meta : undefined) ?? null;
  });
  const setActiveSessionMeta = useCallback(
    (
      arg:
        | SessionMeta
        | null
        | ((prev: SessionMeta | null) => SessionMeta | null),
    ) => {
      const store = useSessionStore.getState();
      const id = store.currentSessionId;
      if (!id) return;
      const prev = store.sessions[id]?.meta ?? null;
      const next =
        typeof arg === "function"
          ? (arg as (p: SessionMeta | null) => SessionMeta | null)(prev)
          : arg;
      store.patchSlice(id, { meta: next });
    },
    [],
  );
  const sessionIdRef = useRef<string | null>(null);
  const activeSessionMetaRef = useRef<SessionMeta | null>(null);
  // Phase 2c (session-store plan): activeProfileRef no longer holds its own copy — it's a
  // store-backed VIEW. Reads return the current session slice's profile (or the draft);
  // writes go to the store SYNCHRONOUSLY (zustand set), eliminating the sync-ref-vs-async-
  // mirror staleness hazard. The 24 `.current` call sites keep working unchanged.
  const activeProfileRef = useMemo(
    () => ({
      get current(): ActiveProfileResult | null {
        const store = useSessionStore.getState();
        const id = store.currentSessionId ?? DRAFT_KEY;
        return store.sessions[id]?.profile ?? null;
      },
      set current(value: ActiveProfileResult | null) {
        const store = useSessionStore.getState();
        const id = store.currentSessionId ?? DRAFT_KEY;
        store.patchSlice(id, { profile: value });
      },
    }),
    [],
  );
  const draftProfileSyncRef = useRef<Promise<ActiveProfileResult | null> | null>(
    null,
  );
  const pendingDraftProjectIdRef = useRef<string | null>(null);
  const taskIdRef = useRef<string | null>(null);
  const inFlightRef = useRef(inFlight);
  const apiModeRef = useRef(apiMode);
  const chatProjectionModeRef = useRef<ChatProjectionMode>(chatProjectionMode);
  const activeTurnModeRef = useRef<SendMode>("call");
  const messagesRef = useRef(messages);
  const pendingRef = useRef<PendingMessage[]>([]);
  const snapshotRef = useRef(snapshot);
  const acceptActiveTurnEventsRef = useRef(false);
  const toolCallAnchorsRef = useRef(new Map<string, ToolCallAnchor>());
  const hiddenToolStartsRef = useRef(new Map<string, HiddenToolStart>());
  const coldSessionIdsRef = useRef(new Set<string>());
  const lastTurnActivityAtRef = useRef(Date.now());
  const staleTurnNotRunningCountRef = useRef(0);
  const optimisticUserMessagesRef = useRef(optimisticUserMessages);
  // The agent is mounted lazily — apply_profile only stamps the active
  // profile id; the actual LensAgent is bound on first init_agent call.
  // This ref tracks whether we've issued that call yet so dispatch can
  // do it on demand. init_agent is idempotent so this is just a fast
  // path to skip the round-trip on subsequent sends.
  const mountedRef = useRef(false);
  const pendingBranchesRef = useRef(new Map<string, Promise<void>>());
  const {
    backgroundHydrationTimerRef,
    clearBackgroundHydrationTimer,
    hydrationPromiseRef,
    loadMountedSession,
    navigationClientIdRef,
    navigationEpochRef,
  } = useSessionNavigationRuntime(runtime);
  // The pane shows (and edits) only the queue of the session it shows.
  const pending = sessionQueues.get(
    sessionQueueKey(sessionId, navigationEpochRef.current),
  );
  pendingRef.current = pending;
  const partialChatHydrationSessionRef = useRef<string | null>(null);
  const activeTurnOutputStartedRef = useRef(false);
  const liveResponseSegmentsBySessionRef = useRef(
    new Map<string, Map<string, ChatMessage>>(),
  );
  const liveResponseSegmentsRef = useRef(new Map<string, ChatMessage>());
  const pendingLiveResponseSegmentsRef = useRef<LiveResponseSegmentInput[]>([]);
  const liveResponseSegmentFlushTimerRef = useRef<number | null>(null);
  const liveResponseSegmentEpochRef = useRef(0);
  const liveResponseSegmentHasTextRef = useRef(false);
  const projectionRefreshSeqRef = useRef(0);
  const rememberedSessionBootRef = useRef(false);
  const {
    toolCalls,
    toolCallsRef,
    updateToolCalls,
    updateToolCallsForSession,
  } = useSessionToolCalls({
    sessionId,
    sessionIdRef,
  });
  const liveSegmentSessionKey = useCallback((id?: string | null) => {
    return id || sessionIdRef.current || FALLBACK_LIVE_SEGMENT_SESSION;
  }, []);

  const liveSegmentsForSession = useCallback(
    (id?: string | null) => {
      const key = liveSegmentSessionKey(id);
      const existing = liveResponseSegmentsBySessionRef.current.get(key);
      if (existing) return existing;
      const created = new Map<string, ChatMessage>();
      liveResponseSegmentsBySessionRef.current.set(key, created);
      return created;
    },
    [liveSegmentSessionKey],
  );

  const currentTranscriptEndsWithAssistant = useCallback(() => {
    const combined = [
      ...messagesRef.current,
      ...optimisticUserMessagesRef.current,
    ].sort((a, b) => a.timestamp - b.timestamp);
    return combined[combined.length - 1]?.role === "assistant";
  }, []);

  const backendSaysSessionEndedWithAssistant = useCallback(
    (session?: SessionMeta | null) => {
      return sessionTerminalIsAssistant(session ?? activeSessionMetaRef.current);
    },
    [],
  );

  useEffect(() => {
    return () => {
      if (liveResponseSegmentFlushTimerRef.current !== null) {
        window.clearTimeout(liveResponseSegmentFlushTimerRef.current);
        liveResponseSegmentFlushTimerRef.current = null;
      }
    };
  }, []);

  const clearStreaming = useCallback(() => {
    clearStreamingDisplay();
    pendingLiveResponseSegmentsRef.current = [];
    liveResponseSegmentsRef.current.clear();
    if (liveResponseSegmentFlushTimerRef.current !== null) {
      window.clearTimeout(liveResponseSegmentFlushTimerRef.current);
      liveResponseSegmentFlushTimerRef.current = null;
    }
  }, [clearStreamingDisplay]);

  // Retire any already-flushed live-segment rows from the displayed transcript. `clearStreaming`
  // only clears the refs; without this the streamed "Thinking"/content rows linger next to the
  // committed message + "Thought" reasoning (the duplication bug). The AG-UI reader calls this
  // ONLY after a confirmed PACT commit, so the reply is never lost or blanked.
  const stripLiveResponseRows = useCallback(() => {
    setMessages((prev) => {
      const stripped = withoutLiveResponseSegments(prev);
      return stripped.length === prev.length ? prev : stripped;
    });
  }, []);

  const markLiveRowsErrored = useCallback((errorMessage?: string | null) => {
    const resolvedError =
      typeof errorMessage === "string" && errorMessage.trim()
        ? errorMessage.trim()
        : "Turn failed before the assistant response committed.";
    let markedAny = false;
    const markMessage = (message: ChatMessage): ChatMessage => {
      if (message.metadata?.lens_ephemeral !== "live_response_segment") {
        return message;
      }
      markedAny = true;
      return {
        ...message,
        metadata: {
          ...message.metadata,
          live_terminal_status: "error",
          live_terminal_error: resolvedError,
          pact_validation: message.metadata.pact_validation ?? "pending",
        },
      };
    };

    for (const [id, segment] of liveResponseSegmentsRef.current) {
      const marked = markMessage(segment);
      if (marked !== segment) liveResponseSegmentsRef.current.set(id, marked);
    }

    setMessages((prev) => {
      let changed = false;
      const next = prev.map((message) => {
        const marked = markMessage(message);
        if (marked !== message) changed = true;
        return marked;
      });
      if (!changed) return prev;
      messagesRef.current = next;
      return next;
    });
    return markedAny;
  }, []);

  const appendRunErrorMessage = useCallback((message?: string | null, runId?: string | null) => {
    const sessionId = sessionIdRef.current;
    if (!sessionId) return;
    const errorRow = buildRunErrorChatMessage({
      sessionId,
      runId,
      message,
      timestamp: Date.now(),
    });
    setMessages((prev) => {
      if (prev.some((item) => item.id === errorRow.id)) return prev;
      const next = [...prev, errorRow];
      messagesRef.current = next;
      return next;
    });
  }, []);

  const activeTurnStateDeps = useMemo(
    () => ({
      acceptActiveTurnEventsRef,
      clearStreaming,
      lastTurnActivityAtRef,
      setInFlight,
      staleTurnNotRunningCountRef,
      taskIdRef,
      toolCallAnchorsRef,
      updateToolCalls,
    }),
    [clearStreaming, updateToolCalls],
  );

  const localSessionResetDeps = useMemo<LocalSessionResetDeps>(
    () => ({
      acceptActiveTurnEventsRef,
      messagesRef,
      mountedRef,
      optimisticUserMessagesRef,
      sessionIdRef,
      snapshotRef,
      staleTurnNotRunningCountRef,
      taskIdRef,
      clearStreaming,
      setActiveSessionMeta,
      setBootError,
      setChatHydrationStatus,
      setChatViewport,
      setInFlight,
      setMessages,
      setOptimisticUserMessages,
      setOverseerStatus,
      setSessionId,
      setSessionUiState,
      setSnapshot,
      updateToolCalls,
    }),
    [clearStreaming, updateToolCalls],
  );

  useEffect(() => {
    sessionIdRef.current = sessionId;
    setStreamingSessionId(sessionId);
    liveResponseSegmentsRef.current = liveSegmentsForSession(sessionId);
  }, [
    liveSegmentsForSession,
    sessionId,
    setStreamingSessionId,
  ]);

  useEffect(() => {
    activeProfileRef.current = activeProfile;
  }, [activeProfile]);

  // Phase 5 (session-store plan): the mirror is GONE — every field (sessionId, messages,
  // activeProfile, meta) is now sourced directly from the store, and its setter writes the
  // store. There is no provider-owned state left to mirror.

  useEffect(() => {
    activeSessionMetaRef.current = activeSessionMeta;
  }, [activeSessionMeta]);

  useEffect(() => {
    inFlightRef.current = inFlight;
    if (!inFlight) staleTurnNotRunningCountRef.current = 0;
  }, [inFlight]);

  useEffect(() => {
    apiModeRef.current = apiMode;
  }, [apiMode]);

  useEffect(() => {
    chatProjectionModeRef.current = chatProjectionMode;
  }, [chatProjectionMode]);

  useEffect(() => {
    messagesRef.current = messages;
    setOptimisticUserMessages((prev) =>
      pruneResolvedOptimisticMessages(messages, prev),
    );
  }, [messages]);

  useEffect(() => {
    snapshotRef.current = snapshot;
  }, [snapshot]);

  useEffect(() => {
    optimisticUserMessagesRef.current = optimisticUserMessages;
  }, [optimisticUserMessages]);

  const setReconciledMessages = useCallback(
    (
      nextMessages: ChatMessage[] | null | undefined,
      options: { preserveExistingOnEmpty?: boolean } = {},
    ) => {
      if (!nextMessages) return;
      const normalizedMessages = normalizeChatMessages(nextMessages);
      if (
        options.preserveExistingOnEmpty &&
        normalizedMessages.length === 0 &&
        messagesRef.current.length > 0
      ) {
        traceWorkspace("messages:preserve-visible-empty-hydrate", {
          sessionId: sessionIdRef.current,
          currentMessages: messagesRef.current.length,
        });
        return;
      }
      setMessages((prev) => {
        const committedMessages = withoutLiveResponseSegments(normalizedMessages);
        pruneCoveredLiveResponseSegments(
          liveResponseSegmentsRef.current,
          committedMessages,
        );
        const withLiveSegments = liveResponseSegmentsRef.current.size > 0
          ? mergeLiveResponseSegments(
              committedMessages,
              liveResponseSegmentsRef.current.values(),
            )
          : committedMessages;
        const reconciled = reconcileChatMessages(
          withLiveSegments,
          prev,
          optimisticUserMessagesRef.current,
        );
        messagesRef.current = reconciled;
        return chatMessagesRenderEqual(prev, reconciled) ? prev : reconciled;
      });
    },
    [],
  );

  const flushLiveResponseSegments = useCallback(() => {
    liveResponseSegmentFlushTimerRef.current = null;
    const pending = pendingLiveResponseSegmentsRef.current;
    if (pending.length === 0) return;
    pendingLiveResponseSegmentsRef.current = [];
    // Streaming hot path: only touch the live rows that received deltas.
    // The full normalize/prune/reconcile pipeline still runs on commit
    // paths (assistant_message, hydration, runtime_state) — running it
    // here made every token batch O(full transcript).
    const updatedIds = new Set(
      pending.map((input) => `response-segment:${input.displayRef}`),
    );
    setMessages((prev) => {
      let next: ChatMessage[] | null = null;
      for (const id of updatedIds) {
        const segment = liveResponseSegmentsRef.current.get(id);
        if (!segment) continue;
        const source = next ?? prev;
        const index = source.findIndex((message) => message.id === id);
        if (index >= 0) {
          if (source[index] === segment) continue;
          next = next ?? [...prev];
          next[index] = segment;
        } else {
          if (isLiveSegmentCoveredByCommittedMessage(segment, source)) continue;
          next = next ?? [...prev];
          next.push(segment);
        }
      }
      if (!next) return prev;
      messagesRef.current = next;
      return next;
    });
  }, []);

  const upsertLiveResponseSegment = useCallback(
    (input: LiveResponseSegmentInput) => {
      if (!input.text) return;
      const targetSessionId = input.sessionId ?? sessionIdRef.current;
      const targetSegments = liveSegmentsForSession(targetSessionId);
      const isActiveSession =
        liveSegmentSessionKey(targetSessionId) ===
        liveSegmentSessionKey(sessionIdRef.current);
      if (isActiveSession) {
        liveResponseSegmentHasTextRef.current = true;
      }
      const messageId = `response-segment:${input.displayRef}`;
      const existing = targetSegments.get(messageId);
      const accumulated = buildLiveResponseSegmentMessage(input, existing);
      targetSegments.set(accumulated.id, accumulated);
      if (!isActiveSession) return;
      pendingLiveResponseSegmentsRef.current.push(input);
      if (liveResponseSegmentFlushTimerRef.current === null) {
        liveResponseSegmentFlushTimerRef.current = window.setTimeout(
          flushLiveResponseSegments,
          0,
        );
      }
    },
    [flushLiveResponseSegments, liveSegmentSessionKey, liveSegmentsForSession],
  );

  const advanceLiveResponseSegmentAfterTool = useCallback(() => {
    if (!liveResponseSegmentHasTextRef.current) return;
    liveResponseSegmentEpochRef.current += 1;
    liveResponseSegmentHasTextRef.current = false;
  }, []);

  const liveResponseSegmentRef = useCallback((baseDisplayRef: string) => {
    const epoch = liveResponseSegmentEpochRef.current;
    return epoch > 0 ? `${baseDisplayRef}:ui-segment:${epoch}` : baseDisplayRef;
  }, []);

  // Bridge backend change-notifications (sessions_changed, …) that ride the GLOBAL agui channel
  // into the frontend's refresh signals — the per-session reader doesn't see them.
  useGlobalAguiBridge();
  // The app's single bus-listen subscription: opens a per-webview `bus:<id>` channel
  // and routes every allowlisted fact through busRouter (Task 4).
  useBusChannel();

  const { recordBackgroundSessionEvent } = useBackgroundSessionEvents({
    clearStreamingDisplay,
    hiddenToolStartsRef,
    markStreamingOpaqueReasoning,
    sessionIdRef,
    toolCallAnchorsRef,
    updateToolCallsForSession,
    upsertLiveResponseSegment,
  });

  const applySnapshotToolCalls = useCallback(
    (
      nextSnapshot: ContextSnapshot | null | undefined,
      source: string,
      options: { preserveLiveRows?: boolean } = {},
    ) => {
      const hydrated = hydrateToolCallsFromSnapshot(
        nextSnapshot,
        toolCallsRef.current,
        options,
      );
      if (hydrated.projectedCount === 0) {
        if (!options.preserveLiveRows && toolCallsRef.current.length > 0) {
          updateToolCalls(hydrated.calls);
        }
        return false;
      }
      updateToolCalls(hydrated.calls);
      traceWorkspace("tool-calls:hydrate-from-pact", {
        sessionId: sessionIdRef.current,
        source,
        projected: hydrated.projectedCount,
        liveRows: hydrated.liveRowsCount,
      });
      return true;
    },
    [updateToolCalls],
  );

  const refreshChatFromPactStream = useCallback(
    async (
      id: string,
      source: string,
      options: {
        mode?: "activity_surface" | "live_surface" | "current_surface";
        page?: "refresh" | "before";
      } = {},
    ) => {
      const refreshSeq = projectionRefreshSeqRef.current + 1;
      projectionRefreshSeqRef.current = refreshSeq;
      // HYDRATE boundary: rebuilding the chat from committed history (PACT /
      // broker shape). Time it + count what came back — this is the trace for
      // "rehydrate from pact took a long time" and "a chunk disappeared".
      const hydrateStart = Date.now();
      logData("pact", "hydrate", { sessionId: id, source, phase: "start" }, { corr: id, seq: refreshSeq });
      try {
        let rows: ChatUiRow[];
        let streamWindow: LensProjectionWindow | null = null;
        if (displayShapeBrokerEnabled()) {
          // Broker render path: SQLite display shape joined with PACT content
          // hydrated for the window. Same downstream merge/overlay logic.
          const committed = await loadCommittedShape(id, runtime, {
            direction: "before",
            visibleLimit: 500,
            overscanBefore: 0,
            overscanAfter: 0,
          });
          if (projectionRefreshSeqRef.current !== refreshSeq) return false;
          if (sessionIdRef.current !== id) return false;
          rows = chatRowsFromBrokerShape(id, committed);
          if (committed.totalRows > 0 && rows.length === 0) {
            traceWorkspace("broker-shape:fallback-empty-hydration", {
              sessionId: id,
              source,
              shapeRevision: committed.shapeRevision,
              pactHeadId: committed.pactHeadId,
              totalRows: committed.totalRows,
            });
            const identity: PactViewportIdentity = {
              sessionId: id,
              agentId: null,
              mode: options.mode ?? chatProjectionModeRef.current,
            };
            const fallback =
              options.page === "before"
                ? await pactViewportStore.loadBefore(identity)
                : await pactViewportStore.refresh(identity);
            if (projectionRefreshSeqRef.current !== refreshSeq) return false;
            if (sessionIdRef.current !== id) return false;
            rows = [...fallback.snapshot.rows];
            streamWindow = fallback.streamWindow;
          }
          traceWorkspace("broker-shape:apply", {
            sessionId: id,
            source,
            shapeRevision: committed.shapeRevision,
            pactHeadId: committed.pactHeadId,
            totalRows: committed.totalRows,
            rows: rows.length,
          });
        } else {
          const identity: PactViewportIdentity = {
            sessionId: id,
            agentId: null,
            mode: options.mode ?? chatProjectionModeRef.current,
          };
          const fallback =
            options.page === "before"
              ? await pactViewportStore.loadBefore(identity)
              : await pactViewportStore.refresh(identity);
          if (projectionRefreshSeqRef.current !== refreshSeq) return false;
          if (sessionIdRef.current !== id) return false;
          rows = [...fallback.snapshot.rows];
          streamWindow = fallback.streamWindow;
          traceWorkspace("pact-stream:apply", {
            sessionId: id,
            source,
            mode: streamWindow?.mode ?? identity.mode,
            revision:
              streamWindow?.revision ?? fallback.snapshot.pactRevision,
            cycle: streamWindow?.cycle ?? null,
            rows: rows.length,
          });
        }

        const hydrated = chatRowsToState(rows);
        let eventMessages: ChatMessage[] = [];
        try {
          eventMessages = await loadSessionEventChatMessages(id, runtime);
          if (projectionRefreshSeqRef.current !== refreshSeq) return false;
          if (sessionIdRef.current !== id) return false;
        } catch (error) {
          traceWorkspace("session-events:message-fallback-error", {
            sessionId: id,
            source,
            error: String(error),
          });
        }
        // Pact is the ONLY committed history; the event log contributes
        // just the uncommitted tail (the in-flight turn on mid-turn
        // re-entry). No backward compatibility for pre-ship sessions.
        const committedMessages = eventMessages.length > 0
          ? mergeUncommittedTailMessages(hydrated.messages, eventMessages)
          : dedupeChatMessages(hydrated.messages);
        if (
          committedMessages.length === 0 &&
          (messagesRef.current.length > 0 || toolCallsRef.current.length > 0)
        ) {
          traceWorkspace("chat-hydrate:preserve-visible-empty", {
            sessionId: id,
            source,
            via: streamWindow ? "pact-stream" : "broker-shape",
          });
          setChatHydrationStatus("idle");
          return false;
        }
        if (eventMessages.length > 0) {
          traceWorkspace("session-events:message-fallback-apply", {
            sessionId: id,
            source,
            pactMessages: hydrated.messages.length,
            eventMessages: eventMessages.length,
            committedMessages: committedMessages.length,
          });
        }

        const preservingVisibleLiveRows = shouldPreserveVisibleLiveRows({
          activeTurn: inFlightRef.current || acceptActiveTurnEventsRef.current,
          visibleMessages: messagesRef.current.length,
          visibleToolCalls: toolCallsRef.current.length,
          optimisticMessages: optimisticUserMessagesRef.current.length,
          pendingMessages: pendingRef.current.length,
          liveResponseSegments: liveResponseSegmentsRef.current.size,
          streamingChars: 0,
        });
        if (preservingVisibleLiveRows) {
          const attachedPactIds = attachCommittedPactIdsToLiveSegments(
            liveResponseSegmentsRef.current,
            committedMessages,
          );
          if (attachedPactIds > 0) {
            setReconciledMessages(messagesRef.current, {
              preserveExistingOnEmpty: true,
            });
          }
          traceWorkspace("chat-hydrate:preserve-visible-live-rows", {
            sessionId: id,
            source,
            committedMessages: committedMessages.length,
            hydratedToolCalls: hydrated.toolCalls.length,
            attachedPactIds,
            eventMessages: eventMessages.length,
            visibleMessages: messagesRef.current.length,
            visibleToolCalls: toolCallsRef.current.length,
            optimisticMessages: optimisticUserMessagesRef.current.length,
            pendingMessages: pendingRef.current.length,
            liveResponseSegments: liveResponseSegmentsRef.current.size,
          });
          setChatHydrationStatus("idle");
          return true;
        }

        pruneCoveredLiveResponseSegments(
          liveResponseSegmentsRef.current,
          committedMessages,
        );
        const mergedMessages = liveResponseSegmentsRef.current.size > 0
          ? mergeLiveResponseSegments(
              committedMessages,
              liveResponseSegmentsRef.current.values(),
            )
          : committedMessages;
        const reconciledMessages = reconcileChatMessages(
          mergedMessages,
          messagesRef.current,
          optimisticUserMessagesRef.current,
        );
        messagesRef.current = reconciledMessages;
        let eventToolCalls: ToolCallChip[] = [];
        try {
          eventToolCalls = await hydrateToolCallsFromSessionEvents(
            id,
            reconciledMessages,
            runtime,
          );
          if (projectionRefreshSeqRef.current !== refreshSeq) return false;
          if (sessionIdRef.current !== id) return false;
        } catch (error) {
          traceWorkspace("session-events:tool-fallback-error", {
            sessionId: id,
            source,
            error: String(error),
          });
        }
        const mergedHydratedToolCalls = mergeHydratedToolCalls(
          hydrated.toolCalls,
          eventToolCalls,
        );
        const visibleToolCalls =
          mergedHydratedToolCalls.length === 0 && toolCallsRef.current.length > 0
            ? toolCallsRef.current
            : mergeHydratedToolCalls(
                mergedHydratedToolCalls,
                toolCallsRef.current.filter((call) => call.status === "running"),
              );
        const hydratedToolCalls =
          inFlightRef.current || acceptActiveTurnEventsRef.current
            ? visibleToolCalls
            : finalizeRunningToolCalls(visibleToolCalls, null, "stopped");
        setMessages((prev) =>
          chatMessagesRenderEqual(prev, reconciledMessages)
            ? prev
            : reconciledMessages,
        );
        updateToolCalls(hydratedToolCalls);
        setAuxiliaryBubbles(hydrated.auxiliaryBubbles);
        setSnapshot((previous) =>
          previous
            ? {
                ...previous,
                messages: reconciledMessages,
                tool_calls: hydratedToolCalls,
              }
            : previous,
        );
        setChatHydrationStatus("idle");
        logData("pact", "hydrate", {
          sessionId: id,
          source,
          phase: "done",
          durationMs: Date.now() - hydrateStart,
          rows: rows.length,
          messages: reconciledMessages.length,
          toolCalls: hydratedToolCalls.length,
          via: streamWindow ? "pact-stream" : "broker-shape",
        }, { corr: id, seq: refreshSeq });
        return true;
      } catch (error) {
        if (projectionRefreshSeqRef.current === refreshSeq && sessionIdRef.current === id) {
          setChatHydrationStatus("idle");
        }
        logData("pact", "drop", {
          sessionId: id,
          source,
          phase: "error",
          durationMs: Date.now() - hydrateStart,
          error: String(error),
        }, { corr: id, seq: refreshSeq });
        throw error;
      }
    },
    [pactViewportStore, runtime, updateToolCalls],
  );

  const loadEarlierChat = useCallback(async () => {
    const id = sessionIdRef.current;
    if (!id) return;
    await refreshChatFromPactStream(id, "pagination-before", {
      mode: chatProjectionModeRef.current,
      page: "before",
    });
  }, [refreshChatFromPactStream]);

  const readCachedPactChatState = useCallback(
    (id: string) => {
      const cached = pactViewportStore.getSnapshot({
        sessionId: id,
        agentId: null,
        mode: chatProjectionModeRef.current,
      });
      return {
        ...chatRowsToState(cached.rows),
        rowCount: cached.rows.length,
      };
    },
    [pactViewportStore],
  );

  const setChatProjectionModeAction = useCallback(
    (mode: ChatProjectionMode) => {
      setChatProjectionMode(mode);
      chatProjectionModeRef.current = mode;
      const activeSessionId = sessionIdRef.current;
      if (!activeSessionId) return;
      setChatHydrationStatus("pact");
      void refreshChatFromPactStream(
        activeSessionId,
        mode === "current_surface" ? "projection-current-head" : "projection-activity",
        { mode },
      ).catch(() => false);
    },
    [refreshChatFromPactStream],
  );

  const rememberSurfaceViewport = useCallback(
    (
      surface: string,
      viewport: Record<string, unknown>,
      state: Record<string, unknown> = {},
    ) => {
      void surface;
      void viewport;
      void state;
    },
    [],
  );

  useEffect(() => {
    const debugWindow = window as typeof window & {
      __lensWorkspaceDebug?: unknown;
    };
    debugWindow.__lensWorkspaceDebug = {
      sessionId,
      mounted: mountedRef.current,
      inFlight,
      acceptEvents: acceptActiveTurnEventsRef.current,
      taskId: taskIdRef.current,
      messageCount: messages.length,
      optimisticCount: optimisticUserMessages.length,
      pendingCount: pending.length,
      snapshotHasMessages: Array.isArray(snapshot?.messages),
      snapshotMessageCount: snapshot?.messages?.length ?? null,
      activeProfile: activeProfile?.profile_id ?? null,
    };
  });

  const refreshActiveProfile = useCallback(async () => {
    try {
      const active = await runtime.profiles.getActive();
      setActiveProfile(active);
      activeProfileRef.current = active;
      const nextMode = normalizeSendMode(active.bundle.call_mode);
      setApiMode(nextMode);
      apiModeRef.current = nextMode;
      setProfiles((prev) => ensureActiveProfileMeta(prev, active));
    } catch (e) {
      setBootError(String(e));
    }
  }, [runtime]);

  const refreshProfiles = useCallback(async () => {
    try {
      const [active, list] = await Promise.all([
        runtime.profiles.getActive(),
        runtime.profiles.list(),
      ]);
      setActiveProfile(active);
      activeProfileRef.current = active;
      const nextMode = normalizeSendMode(active.bundle.call_mode);
      setApiMode(nextMode);
      apiModeRef.current = nextMode;
      setProfiles(ensureActiveProfileMeta(list.profiles, active));
    } catch (e) {
      setBootError(String(e));
    }
  }, [runtime]);

  const adoptProfileResult = useCallback(
    (active: ActiveProfileResult) => {
      setActiveProfile(active);
      activeProfileRef.current = active;
      const nextMode = normalizeSendMode(active.bundle.call_mode);
      setApiMode(nextMode);
      apiModeRef.current = nextMode;
      setProfiles((prev) => ensureActiveProfileMeta(prev, active));
    },
    [],
  );

  // Cold-boot draft profile seed: adoptSessionProfile only seeds slots for LOADED
  // sessions, so booting straight into the empty draft leaves DRAFT_KEY.profile = null
  // → the chip shows "◆ —" and the composer model falls back to "Auto"
  // (FE-PROF-STATUS-1, re-exposed by the 67e03f4 revert). Seed the draft slot from the
  // backend's active profile, reusing the session-load adopt path. Data-only (no session
  // mint); guarded so a real session that lands first always wins.
  useEffect(() => {
    if (useSessionStore.getState().sessions[DRAFT_KEY]?.profile != null) return;
    let cancelled = false;
    void runtime.profiles
      .getActive()
      .then((active) => {
        if (cancelled || !active) return;
        const store = useSessionStore.getState();
        if (store.currentSessionId != null) return;
        if (store.sessions[DRAFT_KEY]?.profile != null) return;
        adoptProfileResult(active);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [adoptProfileResult, runtime]);

  const adoptSessionProfile = useCallback(
    (init: InitResult) => {
      const sessionProfile = activeProfileFromInit(init);
      if (sessionProfile) {
        adoptProfileResult(sessionProfile);
        return true;
      }
      // load_session / init_agent return a bundle-less InitResult (provider + scaffolds
      // only), so activeProfileFromInit yields null. But they DO set the backend current
      // session and bind its agent, so get_active_profile() now overlays THIS session's
      // live provider/scaffolds — i.e. it reflects the loaded session. Hydrate the slice
      // from it; otherwise the chip reads slice.profile = null and shows "-".
      const targetId = init.session_id ?? null;
      void runtime.profiles
        .getActive()
        .then((active) => {
          // getActive() is async: a session switch can land between the fetch and the
          // write. setActiveProfile writes the CURRENT slice, so only adopt if the
          // session we hydrated for is still current.
          if (targetId && useSessionStore.getState().currentSessionId !== targetId) {
            return;
          }
          adoptProfileResult(active);
        })
        .catch(() => {});
      return false;
    },
    [adoptProfileResult, runtime],
  );

  const applyMountedInit = useCallback(
    (
      init: InitResult,
      options: Parameters<typeof applyInitResult>[2] = {},
    ) => {
      applyInitResult(
        init,
        {
          mountedRef,
          sessionIdRef,
          setSessionId,
          rememberActiveSessionId,
          setSnapshot,
          setReconciledMessages,
          applySnapshotToolCalls,
          adoptSessionProfile,
          taskIdRef,
          acceptActiveTurnEventsRef,
          setInFlight,
        },
        options,
      );
    },
    [adoptSessionProfile, applySnapshotToolCalls, setReconciledMessages],
  );

  useSessionRuntimeEventSubscriptions({
    runtime,
    acceptActiveTurnEventsRef,
    activeProfileRef,
    activeSessionMetaRef,
    activeTurnOutputStartedRef,
    advanceLiveResponseSegmentAfterTool,
    apiModeRef,
    applyMountedInit,
    clearStreaming,
    hiddenToolStartsRef,
    inFlightRef,
    lastTurnActivityAtRef,
    liveResponseSegmentEpochRef,
    liveResponseSegmentHasTextRef,
    liveResponseSegmentRef,
    loadMountedSession,
    markStreamingOpaqueReasoning,
    markLiveRowsErrored,
    appendRunErrorMessage,
    messagesRef,
    mountedRef,
    navigationEpochRef,
    optimisticUserMessagesRef,
    recordBackgroundSessionEvent,
    refreshActiveProfile,
    refreshChatFromPactStream,
    sessionId,
    sessionIdRef,
    setActiveProfile,
    setActiveSessionMeta,
    setApiMode,
    setAuxiliaryBubbles,
    setBootError,
    setChatHydrationStatus,
    setInFlight,
    setOverseerStatus,
    setProfiles,
    setReady,
    setReconciledMessages,
    setSessionId,
    setSnapshot,
    stripLiveResponseRows,
    staleTurnNotRunningCountRef,
    taskIdRef,
    toolCallAnchorsRef,
    updateToolCalls,
    updateToolCallsForSession,
    upsertLiveResponseSegment,
  });

  useActiveSessionSync({
    runtime,
    acceptActiveTurnEventsRef,
    activeSessionMetaRef,
    activeTurnStateDeps,
    backendSaysSessionEndedWithAssistant,
    clearBackgroundHydrationTimer,
    coldSessionIdsRef,
    currentTranscriptEndsWithAssistant,
    hydrationPromiseRef,
    inFlight,
    inFlightRef,
    lastTurnActivityAtRef,
    localSessionResetDeps,
    messagesRef,
    navigationEpochRef,
    optimisticUserMessagesRef,
    partialChatHydrationSessionRef,
    refreshChatFromPactStream,
    sessionIdRef,
    sessionQueues,
    setActiveSessionMeta,
    setSessionId,
    setSessionUiState,
    staleTurnNotRunningCountRef,
    taskIdRef,
    toolCallAnchorsRef,
    updateToolCalls,
  });

  const {
    clearQueued,
    continueSession,
    inject,
    invokeScaffoldAction,
    removeQueued,
    retryQueued,
    send,
    sendNow,
    sendQueuedNow,
    stop,
  } = useSessionTurnActions({
    runtime,
    acceptActiveTurnEventsRef,
    activeProfile,
    activeProfileRef,
    activeTurnOutputStartedRef,
    activeTurnModeRef,
    activeTurnStateDeps,
    adoptSessionProfile,
    apiMode,
    applyMountedInit,
    applySnapshotToolCalls,
    clearBackgroundHydrationTimer,
    clearStreaming,
    coldSessionIdsRef,
    draftProfileSyncRef,
    inFlight,
    inFlightRef,
    lastTurnActivityAtRef,
    loadMountedSession,
    messagesRef,
    mountedRef,
    navigationClientIdRef,
    navigationEpochRef,
    optimisticUserMessagesRef,
    partialChatHydrationSessionRef,
    pendingBranchesRef,
    pending,
    pendingDraftProjectIdRef,
    sessionIdRef,
    sessionQueues,
    setActiveSessionMeta,
    setBootError,
    setInFlight,
    setOptimisticUserMessages,
    setReconciledMessages,
    setSessionId,
    setSnapshot,
    taskIdRef,
    toolCallAnchorsRef,
  });

  const {
    branchFromMessageAction,
    editMessageAction,
    listRewindSnapshotsAction,
    loadSessionAction,
    newChat,
    newProjectSession,
    refreshContextAction,
    rewindToAction,
    setApiModeAction,
    setModelProvider,
    setReasoningEffort,
    switchProfile,
  } = useSessionNavigationActions({
    runtime,
    acceptActiveTurnEventsRef,
    activeProfile,
    activeProfileRef,
    activeTurnOutputStartedRef,
    apiModeRef,
    applyMountedInit,
    applySnapshotToolCalls,
    clearBackgroundHydrationTimer,
    clearStreaming,
    coldSessionIdsRef,
    draftProfileSyncRef,
    hydrationPromiseRef,
    inFlightRef,
    loadMountedSession,
    localSessionResetDeps,
    messagesRef,
    mountedRef,
    navigationClientIdRef,
    navigationEpochRef,
    optimisticUserMessagesRef,
    partialChatHydrationSessionRef,
    pendingBranchesRef,
    pendingDraftProjectIdRef,
    refreshActiveProfile,
    refreshChatFromPactStream,
    readCachedPactChatState,
    sessionIdRef,
    setActiveProfile,
    setActiveSessionMeta,
    setApiMode,
    setAuxiliaryBubbles,
    setBootError,
    setChatHydrationStatus,
    setInFlight,
    setMessages,
    setOptimisticUserMessages,
    setProfiles,
    setReconciledMessages,
    setSnapshot,
    taskIdRef,
    toolCallAnchorsRef,
    toolCallsRef,
    updateToolCalls,
    backgroundHydrationTimerRef,
  });

  useEffect(() => {
    if (rememberedSessionBootRef.current) return;
    rememberedSessionBootRef.current = true;
    void restoreRememberedActiveSessionOnBoot({
      currentSessionId: () => sessionIdRef.current,
      loadSession: loadSessionAction,
      readRememberedActiveSessionId,
      listSessions: () => runtime.sessions.list({ fallback: false }),
      forgetRememberedSession: forgetRememberedActiveSessionId,
      clearLocalSessionCaches: removeLocalSessionCaches,
    }).catch((error) => {
      traceWorkspace("remembered-session:restore-failed", {
        error: String(error),
      });
    });
  }, [loadSessionAction, runtime, sessionIdRef]);

  const { stream } = useSessionChatStream({
    auxiliaryBubbles,
    messages,
    optimisticUserMessages,
    pending,
    sessionId,
    streamingOpaqueReasoning,
    streamingOpaqueReasoningStartedAtRef,
    taskIdRef,
    toolCalls,
  });

  const value = useMemo<WorkspaceContextValue>(
    () => ({
      ready,
      bootError,
      sessionId,
      activeSessionMeta,
      snapshot,
      messages,
      toolCalls,
      stream,
      chatHydrationStatus,
      chatProjectionMode,
      chatViewport,
      chatPagination: sessionId
        ? {
            hasBefore: primaryViewport.hasBefore,
            loadingBefore: primaryViewport.loadingBefore,
          }
        : null,
      sessionUiState,
      overseerStatus,
      inFlight,
      pending,
      activeProfile,
      profiles,
      apiMode,
      reasoningEffort,
      actions: {
        send,
        sendNow,
        removeQueued,
        retryQueued,
        clearQueued,
        sendQueuedNow,
        inject,
        stop,
        continueSession,
        newChat,
        newProjectSession,
        loadSession: loadSessionAction,
        selectSession: loadSessionAction,
        switchProfile,
        refreshProfiles,
        setModelProvider,
        setApiMode: setApiModeAction,
        setChatProjectionMode: setChatProjectionModeAction,
        setReasoningEffort,
        invokeScaffold: invokeScaffoldAction,
        refreshContext: refreshContextAction,
        listRewindSnapshots: listRewindSnapshotsAction,
        branchFromMessage: branchFromMessageAction,
        editMessage: editMessageAction,
        rewindTo: rewindToAction,
        rememberSurfaceViewport,
        loadEarlierChat,
      },
    }),
    [
      ready,
      bootError,
      sessionId,
      activeSessionMeta,
      snapshot,
      messages,
      toolCalls,
      stream,
      chatHydrationStatus,
      chatProjectionMode,
      chatViewport,
      primaryViewport.hasBefore,
      primaryViewport.loadingBefore,
      sessionUiState,
      overseerStatus,
      inFlight,
      pending,
      activeProfile,
      profiles,
      apiMode,
      reasoningEffort,
      send,
      sendNow,
      removeQueued,
      retryQueued,
      clearQueued,
      sendQueuedNow,
      inject,
      stop,
      continueSession,
      newChat,
      newProjectSession,
      loadSessionAction,
      switchProfile,
      refreshProfiles,
      setModelProvider,
      setApiModeAction,
      setChatProjectionModeAction,
      setReasoningEffort,
      invokeScaffoldAction,
      refreshContextAction,
      listRewindSnapshotsAction,
      branchFromMessageAction,
      editMessageAction,
      rewindToAction,
      rememberSurfaceViewport,
      loadEarlierChat,
    ],
  );

  return (
    <SessionRuntimeContext.Provider value={value}>
      {children}
    </SessionRuntimeContext.Provider>
  );
}

/** The exact native session a chat tab shows (its queue's key), if any. */
function nativeQueueSessionId(surface: SurfaceInstance): string | null {
  return surface.sessionId?.trim() || egregoreSessionIdFromTargetBinding(surface.chatBinding) || null;
}
