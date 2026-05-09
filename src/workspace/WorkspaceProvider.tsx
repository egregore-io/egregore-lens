import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  applyProfile,
  getActiveProfile,
  getCachedMessages,
  getCachedScaffolds,
  getCachedToolCalls,
  initAgent,
  injectMessage,
  invokeScaffold as invokeScaffoldIpc,
  listRewindSnapshots,
  listProfiles,
  listProviders,
  listSessions,
  loadSession,
  newSession,
  onSnapshot,
  onToken,
  onToolEvent,
  onTurnComplete,
  reserveBranchSession,
  resolveRewindTargetForMessage,
  saveCurrentProfileBundle,
  sendMessage,
  setCachedMessages,
  setCachedScaffolds,
  setCachedToolCalls,
  stopSend,
  updateAgentSettings,
  rewindSession as rewindSessionIpc,
  type ActiveProfileResult,
  type InitResult,
  type ProfileMeta,
  type RewindSessionOptions,
  type RewindSnapshotMeta,
  type RuntimeEventMeta,
  type SendMode,
  type ToolEvent,
} from "@/lib/ipc";
import { useSubscribe } from "@/lib/useSubscribe";
import {
  addFileManagerPath,
  collectFileManagerOpenPaths,
  hasFileManagerOpenPath,
  normalizeFileManagerPath,
} from "@/lib/fileManagerContextPaths";
import type {
  ChatMessage,
  ChatStreamItem,
  ContextSnapshot,
  FileManagerState,
  ScaffoldPanelData,
  ToolCallChip,
} from "@/lib/types";

// IPC isolation boundary. Only this file imports from lib/ipc — every
// downstream surface and scaffold reads workspace state through hooks here.

// Synchronous localStorage cache for chat messages, keyed by session id.
// The IPC-backed file cache (`getCachedMessages` / `setCachedMessages`)
// is the durable backup. localStorage is the FAST path: zero IPC, zero
// async wait — the very first render after a session click already
// shows the transcript.
const LOCAL_CACHE_PREFIX = "lens:msg-cache:";
const LOCAL_TOOL_CACHE_PREFIX = "lens:tool-cache:";
const LOCAL_ACTIVE_SESSION_KEY = "lens:active-session-id";
const STALE_TURN_IDLE_MS = 10_000;
const STALE_TURN_POLL_MS = 5_000;
const STALE_TURN_CONFIRMATIONS = 2;
const STALE_RUNNING_TOOL_MS = 5 * 60_000;
const BACKGROUND_SESSION_HYDRATION_DELAY_MS = 100;

function traceWorkspace(message: string, details?: Record<string, unknown>): void {
  const debugWindow = window as typeof window & {
    __lensDevTrace?: (level: string, message: string, details?: unknown) => void;
  };
  debugWindow.__lensDevTrace?.("workspace", message, details);
  if (!debugWindow.__lensDevTrace) {
    console.warn(`[lens-workspace] ${message}`, details ?? {});
  }
}

function readLocalMessageCache(sessionId: string): ChatMessage[] | null {
  try {
    const raw = localStorage.getItem(LOCAL_CACHE_PREFIX + sessionId);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function writeLocalMessageCache(
  sessionId: string,
  messages: ChatMessage[],
): void {
  try {
    localStorage.setItem(
      LOCAL_CACHE_PREFIX + sessionId,
      JSON.stringify(messages),
    );
  } catch {
    // localStorage full or disabled — best-effort.
  }
}

function readRememberedActiveSessionId(): string | null {
  try {
    return localStorage.getItem(LOCAL_ACTIVE_SESSION_KEY);
  } catch {
    return null;
  }
}

function rememberActiveSessionId(sessionId: string): void {
  try {
    localStorage.setItem(LOCAL_ACTIVE_SESSION_KEY, sessionId);
  } catch {
    // localStorage full or disabled — best-effort.
  }
}

function forgetRememberedActiveSessionId(sessionId?: string | null): void {
  try {
    if (!sessionId || localStorage.getItem(LOCAL_ACTIVE_SESSION_KEY) === sessionId) {
      localStorage.removeItem(LOCAL_ACTIVE_SESSION_KEY);
    }
  } catch {
    // localStorage full or disabled - best-effort.
  }
}

function removeLocalSessionCaches(sessionId: string): void {
  try {
    localStorage.removeItem(LOCAL_CACHE_PREFIX + sessionId);
    localStorage.removeItem(LOCAL_TOOL_CACHE_PREFIX + sessionId);
  } catch {
    // localStorage full or disabled - best-effort.
  }
}

function readLocalToolCallCache(sessionId: string): ToolCallChip[] {
  try {
    const raw = localStorage.getItem(LOCAL_TOOL_CACHE_PREFIX + sessionId);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((item) => item?.kind === "tool_call")
      : [];
  } catch {
    return [];
  }
}

function writeLocalToolCallCache(
  sessionId: string,
  toolCalls: ToolCallChip[],
): void {
  try {
    localStorage.setItem(
      LOCAL_TOOL_CACHE_PREFIX + sessionId,
      JSON.stringify(toolCalls),
    );
  } catch {
    // localStorage full or disabled — best-effort.
  }
}

function persistToolCallCache(sessionId: string, toolCalls: ToolCallChip[]): void {
  writeLocalToolCallCache(sessionId, toolCalls);
  void setCachedToolCalls(sessionId, toolCalls).catch(() => {});
}

function restoreToolCallsFromCache(
  sessionId: string,
  toolCalls: ToolCallChip[],
): ToolCallChip[] {
  let changed = false;
  const now = Date.now();
  const next = toolCalls.map((call) => {
    if (call.status !== "running") return call;
    if (call.sessionId && call.sessionId !== sessionId) return call;
    if (now - call.timestamp < STALE_RUNNING_TOOL_MS) return call;
    changed = true;
    return {
      ...call,
      status: "error" as const,
      error: "Recovered from a stale running tool call.",
    };
  });
  if (changed) persistToolCallCache(sessionId, next);
  return changed ? next : toolCalls;
}

export interface PendingMessage {
  id: string;
  content: string;
}

interface OptimisticUserMessage extends ChatMessage {
  baseMessageCount: number;
}

type ChatMessageItem = ChatMessage & { kind: "message" };

interface ToolCallAnchor {
  messageId: string | null;
  messageCount: number;
}

interface WorkspaceState {
  ready: boolean;
  bootError: string | null;
  // Active session id — drives the message cache key. Null until the
  // backend's `is_current` session is discovered at boot or until
  // loadSession is called.
  sessionId: string | null;
  snapshot: ContextSnapshot | null;
  messages: ChatMessage[];
  // Tool-call chips accumulated from the backend's `tool_event` stream
  // (start / end / error). Snapshot.messages doesn't include tool calls,
  // so chat history interleaves these with messages by turn anchor via
  // `stream`. Persists across turns; reset on profile switch.
  toolCalls: ToolCallChip[];
  // Interleaved chat stream (messages + tool calls) in transcript order.
  // The single source of truth for ChatHistory rendering.
  stream: ChatStreamItem[];
  // Live token-by-token assistant text, accumulated mid-turn from the
  // backend's `token` event. Cleared at turn_complete (the final message
  // lands in `messages` via the snapshot). Empty string = no streaming
  // text yet (use this + inFlight to drive the thinking indicator).
  streaming: string;
  inFlight: boolean;
  // Frontend queue. Messages submitted while a turn is in flight pile up
  // here and drain one-at-a-time as each turn completes — each as a fresh
  // send_message turn. inject_message (mid-tool-loop) is a separate
  // explicit affordance via `actions.sendNow`.
  pending: PendingMessage[];
  // User-staged file paths that should be read into file_manager before
  // the next assistant turn. This is UI-visible scaffold intent; once the
  // live scaffold state contains the path, surfaces render it as loaded.
  queuedAgentContextPaths: Set<string>;
  // User-staged file paths that should be closed out of file_manager before
  // the next assistant turn. Pending adds are cancelled immediately instead.
  queuedAgentContextRemovalPaths: Set<string>;
  activeProfile: ActiveProfileResult | null;
  profiles: ProfileMeta[];
  // Selected dispatch mode for the Composer's send button. Hoisted here
  // so the docked + floating composers stay in sync without prop-drilling.
  apiMode: SendMode;
  reasoningEffort: ReasoningEffort;
}

interface WorkspaceActions {
  // Default mode = workspace-level apiMode; explicit `mode` arg overrides.
  // While a turn is in flight, this enqueues onto the frontend `pending`
  // list — drained when the turn completes.
  send: (text: string, mode?: SendMode) => Promise<void>;
  // Explicit power-user "send now": inject_message("now") routes through
  // the agent's between-hops yield queue so an in-flight tool loop sees
  // the message at its next yield. No-op when no turn is running.
  sendNow: (text: string) => Promise<void>;
  // Drop / clear queued items.
  removeQueued: (id: string) => void;
  clearQueued: () => void;
  sendQueuedNow: (ids?: string[]) => Promise<void>;
  inject: (text: string, priority?: "now" | "later") => Promise<void>;
  queueFileForAgentContext: (path: string) => void;
  removeFileFromAgentContext: (path: string) => void;
  stop: () => Promise<void>;
  // Start a blank local draft. This intentionally does not call
  // `new_session`; the session is only minted when the user sends a
  // message from the draft.
  newChat: () => Promise<void>;
  // Switch to an existing session — backend rebuilds the agent from
  // that session's profile + replays history. Wipes local stream
  // state; messages get repopulated from the loaded snapshot.
  loadSession: (sessionId: string) => Promise<void>;
  switchProfile: (profileId: string) => Promise<void>;
  refreshProfiles: () => Promise<void>;
  setApiMode: (mode: SendMode) => void;
  setReasoningEffort: (effort: ReasoningEffort) => Promise<void>;
  // User → scaffold direction. This is intentionally routed through the
  // workspace provider so the returned snapshot refreshes every scaffold UI.
  invokeScaffold: (
    scaffoldType: string,
    operation: string,
    params?: Record<string, unknown>,
  ) => Promise<unknown>;
  listRewindSnapshots: () => Promise<RewindSnapshotMeta[]>;
  branchFromMessage: (
    messageOrdinal: number,
    options?: { messageId?: string; mode?: "before" | "at" },
  ) => Promise<void>;
  rewindTo: (
    target: number | string,
    options?: Omit<RewindSessionOptions, "session_id">,
  ) => Promise<void>;
}

type WorkspaceContextValue = WorkspaceState & { actions: WorkspaceActions };
export type ReasoningEffort =
  | "none"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "auto";

function effortRequiresReasoningModel(value: ReasoningEffort) {
  return value !== "auto" && value !== "none";
}

const WorkspaceContext = createContext<WorkspaceContextValue | null>(null);

export function WorkspaceProvider({ children }: { children: ReactNode }) {
  const [snapshot, setSnapshot] = useState<ContextSnapshot | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [inFlight, setInFlight] = useState(false);
  const [bootError, setBootError] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [activeProfile, setActiveProfile] =
    useState<ActiveProfileResult | null>(null);
  const [profiles, setProfiles] = useState<ProfileMeta[]>([]);
  const [apiMode, setApiMode] = useState<SendMode>("call");
  const reasoningEffort = normalizeReasoningEffort(
    activeProfile?.bundle.agent_settings?.reasoning_effort,
  );
  const [streaming, setStreaming] = useState("");
  const [pending, setPending] = useState<PendingMessage[]>([]);
  const [optimisticUserMessages, setOptimisticUserMessages] = useState<
    OptimisticUserMessage[]
  >([]);
  const [queuedAgentContextPaths, setQueuedAgentContextPaths] = useState(
    () => new Set<string>(),
  );
  const [
    queuedAgentContextRemovalPaths,
    setQueuedAgentContextRemovalPaths,
  ] = useState(() => new Set<string>());
  const [toolCalls, setToolCalls] = useState<ToolCallChip[]>([]);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const sessionIdRef = useRef<string | null>(null);
  const taskIdRef = useRef<string | null>(null);
  const inFlightRef = useRef(inFlight);
  const messagesRef = useRef(messages);
  const pendingRef = useRef(pending);
  const snapshotRef = useRef(snapshot);
  const toolCallsRef = useRef(toolCalls);
  const seenTokenEventKeysRef = useRef(new Set<string>());
  const acceptActiveTurnEventsRef = useRef(false);
  const navigationEpochRef = useRef(0);
  const toolCallAnchorsRef = useRef(new Map<string, ToolCallAnchor>());
  const coldSessionIdsRef = useRef(new Set<string>());
  const lastTurnActivityAtRef = useRef(Date.now());
  const staleTurnNotRunningCountRef = useRef(0);
  const optimisticUserMessagesRef = useRef(optimisticUserMessages);
  const queuedAgentContextPathsRef = useRef(queuedAgentContextPaths);
  const queuedAgentContextRemovalPathsRef = useRef(
    queuedAgentContextRemovalPaths,
  );
  // The agent is mounted lazily — apply_profile only stamps the active
  // profile id; the actual LensAgent is bound on first init_agent call.
  // This ref tracks whether we've issued that call yet so dispatch can
  // do it on demand. init_agent is idempotent so this is just a fast
  // path to skip the round-trip on subsequent sends.
  const mountedRef = useRef(false);
  const hydrationPromiseRef = useRef<{
    sessionId: string;
    promise: Promise<InitResult>;
  } | null>(null);
  const pendingBranchesRef = useRef(new Map<string, Promise<void>>());
  const backgroundHydrationTimerRef = useRef<number | null>(null);

  const clearBackgroundHydrationTimer = useCallback(() => {
    if (backgroundHydrationTimerRef.current === null) return;
    window.clearTimeout(backgroundHydrationTimerRef.current);
    backgroundHydrationTimerRef.current = null;
  }, []);

  useEffect(() => clearBackgroundHydrationTimer, [clearBackgroundHydrationTimer]);

  useEffect(() => {
    sessionIdRef.current = sessionId;
  }, [sessionId]);

  useEffect(() => {
    inFlightRef.current = inFlight;
    if (!inFlight) staleTurnNotRunningCountRef.current = 0;
  }, [inFlight]);

  useEffect(() => {
    messagesRef.current = messages;
    setOptimisticUserMessages((prev) =>
      pruneResolvedOptimisticMessages(messages, prev),
    );
  }, [messages]);

  useEffect(() => {
    pendingRef.current = pending;
  }, [pending]);

  useEffect(() => {
    snapshotRef.current = snapshot;
    if (!snapshot) return;

    const openPaths = snapshotFileManagerPaths(snapshot);
    let queuedAdds = queuedAgentContextPathsRef.current;
    for (const path of queuedAdds) {
      if (hasFileManagerOpenPath(openPaths, path)) {
        queuedAdds = removePathFromSet(queuedAdds, path);
      }
    }
    if (queuedAdds !== queuedAgentContextPathsRef.current) {
      queuedAgentContextPathsRef.current = queuedAdds;
      setQueuedAgentContextPaths(queuedAdds);
    }

    let queuedRemovals = queuedAgentContextRemovalPathsRef.current;
    for (const path of queuedRemovals) {
      if (!hasFileManagerOpenPath(openPaths, path)) {
        queuedRemovals = removePathFromSet(queuedRemovals, path);
      }
    }
    if (queuedRemovals !== queuedAgentContextRemovalPathsRef.current) {
      queuedAgentContextRemovalPathsRef.current = queuedRemovals;
      setQueuedAgentContextRemovalPaths(queuedRemovals);
    }
  }, [snapshot]);

  useEffect(() => {
    toolCallsRef.current = toolCalls;
  }, [toolCalls]);

  useEffect(() => {
    optimisticUserMessagesRef.current = optimisticUserMessages;
  }, [optimisticUserMessages]);

  useEffect(() => {
    queuedAgentContextPathsRef.current = queuedAgentContextPaths;
  }, [queuedAgentContextPaths]);

  useEffect(() => {
    queuedAgentContextRemovalPathsRef.current =
      queuedAgentContextRemovalPaths;
  }, [queuedAgentContextRemovalPaths]);

  const setReconciledMessages = useCallback(
    (
      nextMessages: ChatMessage[] | null | undefined,
      options: { preserveExistingOnEmpty?: boolean } = {},
    ) => {
      if (!nextMessages) return;
      if (
        options.preserveExistingOnEmpty &&
        nextMessages.length === 0 &&
        messagesRef.current.length > 0
      ) {
        traceWorkspace("messages:preserve-visible-empty-hydrate", {
          sessionId: sessionIdRef.current,
          currentMessages: messagesRef.current.length,
        });
        return;
      }
      setMessages((prev) =>
        reconcileChatMessages(
          nextMessages,
          prev,
          optimisticUserMessagesRef.current,
        ),
      );
    },
    [],
  );

  const loadMountedSession = useCallback(
    (id: string, epoch: number | undefined): Promise<InitResult> => {
      const existing = hydrationPromiseRef.current;
      if (existing?.sessionId === id) {
        traceWorkspace("hydrate:reuse", { sessionId: id });
        return existing.promise;
      }

      traceWorkspace("hydrate:start", { sessionId: id, epoch });
      const promise = loadSession(id, epoch)
        .then((init) => {
          traceWorkspace("hydrate:done", {
            sessionId: id,
            returnedSessionId: init.session_id,
            agentId: init.agent_id,
            messageCount: init.snapshot.messages?.length ?? null,
            running: init.running ?? false,
          });
          return init;
        })
        .catch((error) => {
          traceWorkspace("hydrate:error", {
            sessionId: id,
            error: String(error),
          });
          throw error;
        })
        .finally(() => {
          if (hydrationPromiseRef.current?.promise === promise) {
            hydrationPromiseRef.current = null;
          }
        });

      hydrationPromiseRef.current = { sessionId: id, promise };
      return promise;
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
      const active = await getActiveProfile();
      setActiveProfile(active);
      setProfiles((prev) => ensureActiveProfileMeta(prev, active));
    } catch (e) {
      setBootError(String(e));
    }
  }, []);

  const refreshProfiles = useCallback(async () => {
    try {
      const [active, list] = await Promise.all([
        getActiveProfile(),
        listProfiles(),
      ]);
      setActiveProfile(active);
      setProfiles(ensureActiveProfileMeta(list.profiles, active));
    } catch (e) {
      setBootError(String(e));
    }
  }, []);

  // Boot: apply the active profile (stamps profile id + copies into
  // current/). Does NOT mount the agent — apply_profile is lazy. The
  // first send dispatches a real init_agent call. `ready` here means
  // "we know which profile is active and the UI can render"; mounting
  // is tracked separately via `mountedRef`.
  //
  // Bootstrapped default profile ships with `provider=""`; init_agent
  // throws on empty provider. If the active profile has no provider,
  // pick the first available one from list_providers and persist it
  // back so the next boot starts clean.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        let active = await getActiveProfile();
        if (cancelled) return;
        if (!active.bundle.provider) {
          const fixed = await ensureProvider(active);
          if (cancelled) return;
          if (fixed) active = fixed;
        }

        const init = await applyProfile(active.profile_id);
        if (cancelled) return;
        setSnapshot(init.snapshot);
        setReconciledMessages(init.snapshot.messages ?? [], {
          preserveExistingOnEmpty: true,
        });

        setActiveProfile(active);
        setProfiles((prev) => ensureActiveProfileMeta(prev, active));
        mountedRef.current = init.agent_id !== "";
        setReady(true);
      } catch (e) {
        if (!cancelled) setBootError(String(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [setReconciledMessages]);

  // Mid-turn snapshot pushes (after each tool call) keep scaffold panels
  // and chat in sync with the agent's live workspace.
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    onSnapshot((snap, meta) => {
      const eventSessionId = meta?.session_id ?? sessionIdRef.current;
      if (eventSessionId && eventSessionId !== sessionIdRef.current) {
        persistSnapshotCache(eventSessionId, snap);
        return;
      }
      if (!runtimeEventMatchesActiveSession(meta, sessionIdRef.current)) return;
      if (!acceptActiveTurnEventsRef.current) {
        if (eventSessionId) persistSnapshotCache(eventSessionId, snap);
        return;
      }
      lastTurnActivityAtRef.current = Date.now();
      setSnapshot(snap);
      setReconciledMessages(snap.messages, { preserveExistingOnEmpty: true });
    }).then((u) => {
      unlisten = u;
    });
    return () => unlisten?.();
  }, [setReconciledMessages]);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    onTurnComplete((payload) => {
      const eventSessionId = payload.session_id ?? sessionIdRef.current;
      if (eventSessionId) {
        forgetToolCallAnchor(
          toolCallAnchorsRef.current,
          eventSessionId,
          payload.task_id,
        );
        if (payload.snapshot) {
          persistSnapshotCache(eventSessionId, payload.snapshot);
        }
      }
      if (!runtimeEventMatchesActiveSession(payload, sessionIdRef.current)) return;
      const activeTaskId = taskIdRef.current;
      if (activeTaskId && payload.task_id !== activeTaskId) return;
      if (!activeTaskId && !acceptActiveTurnEventsRef.current) return;
      taskIdRef.current = null;
      acceptActiveTurnEventsRef.current = false;
      lastTurnActivityAtRef.current = Date.now();
      setInFlight(false);
      setStreaming("");
      seenTokenEventKeysRef.current.clear();
      if (payload.status === "error") {
        setBootError(payload.error ?? "Turn failed.");
      }
      setToolCalls((prev) => {
        const next = finalizeRunningToolCalls(
          prev,
          payload.task_id,
          payload.status,
          payload.error,
        );
        if (eventSessionId) persistToolCallCache(eventSessionId, next);
        return next;
      });
      if (payload.snapshot) {
        setSnapshot(payload.snapshot);
        setReconciledMessages(payload.snapshot.messages, {
          preserveExistingOnEmpty: true,
        });
      }
    }).then((u) => {
      unlisten = u;
    });
    return () => unlisten?.();
  }, [setReconciledMessages]);

  // Live token stream — appended into `streaming` for ChatHistory to
  // render as an in-progress assistant turn. Wiped at turn_complete; the
  // final message arrives via the post-turn snapshot.
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    onToken((delta, meta) => {
      if (!runtimeEventMatchesActiveSession(meta, sessionIdRef.current)) return;
      if (!acceptActiveTurnEventsRef.current) return;
      const eventKey = runtimeTokenEventKey(meta);
      if (eventKey) {
        if (seenTokenEventKeysRef.current.has(eventKey)) return;
        seenTokenEventKeysRef.current.add(eventKey);
      }
      lastTurnActivityAtRef.current = Date.now();
      setStreaming((s) => s + delta);
    }).then((u) => {
      unlisten = u;
    });
    return () => unlisten?.();
  }, []);

  // Tool-call lifecycle — start/end/error events fold into `toolCalls`.
  // Most-recent matching running chip is mutated for end/error so
  // concurrent calls of the same tool stay distinct in append order.
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    onToolEvent((ev) => {
      const eventSessionId = ev.session_id ?? sessionIdRef.current;
      const anchor = resolveToolEventAnchor(
        toolCallAnchorsRef.current,
        eventSessionId,
        ev.task_id,
        ev.phase,
        sessionIdRef.current,
        messagesRef.current,
        optimisticUserMessagesRef.current,
      );
      if (eventSessionId && eventSessionId !== sessionIdRef.current) {
        const cached = readLocalToolCallCache(eventSessionId);
        persistToolCallCache(eventSessionId, mergeToolEvent(cached, ev, anchor));
        return;
      }
      if (!acceptActiveTurnEventsRef.current) {
        if (eventSessionId) {
          const cached = readLocalToolCallCache(eventSessionId);
          persistToolCallCache(eventSessionId, mergeToolEvent(cached, ev, anchor));
        }
        return;
      }
      lastTurnActivityAtRef.current = Date.now();
      setToolCalls((prev) => {
        const next = mergeToolEvent(prev, ev, anchor);
        if (eventSessionId) persistToolCallCache(eventSessionId, next);
        return next;
      });
    }).then((u) => {
      unlisten = u;
    });
    return () => unlisten?.();
  }, []);

  // Profile mutations from any window/path push refresh signals; refetch
  // so the active-profile pill stays correct without polling.
  useSubscribe("profiles_changed", refreshActiveProfile);
  useSubscribe("agent_settings_changed", refreshActiveProfile);

  // On boot, find the currently-bound session id (lens marks one as
  // `is_current`). If the Python process was restarted and no backend
  // current-session global exists, fall back to the frontend's remembered
  // session, then to the newest real session. This keeps reload/HMR from
  // dumping a user who was continuing a session into a blank conversation.
  useEffect(() => {
    let cancelled = false;
    listSessions()
      .then((res) => {
        if (cancelled) return;
        const rememberedId = readRememberedActiveSessionId();
        const cur =
          res.sessions.find((s) => s.is_current) ??
          res.sessions.find((s) => s.id === rememberedId) ??
          res.sessions[0];
        if (!cur) return;

        sessionIdRef.current = cur.id;
        setSessionId(cur.id);
        rememberActiveSessionId(cur.id);
        setInFlight(Boolean(cur.is_running));
        acceptActiveTurnEventsRef.current = Boolean(cur.is_running);
        taskIdRef.current = cur.active_task_id ?? null;

        const local = readLocalMessageCache(cur.id);
        if (local && local.length > 0) {
          setReconciledMessages(local, { preserveExistingOnEmpty: true });
        }
        setToolCalls(
          restoreToolCallsFromCache(cur.id, readLocalToolCallCache(cur.id)),
        );
        getCachedMessages(cur.id)
          .then((cached) => {
            if (cancelled || sessionIdRef.current !== cur.id) return;
            if (cached.messages && cached.messages.length > 0) {
              setReconciledMessages(cached.messages, {
                preserveExistingOnEmpty: true,
              });
            }
          })
          .catch(() => {});
        getCachedScaffolds(cur.id)
          .then((cached) => {
            if (cancelled || sessionIdRef.current !== cur.id) return;
            if (cached.scaffolds) {
              setSnapshot((prev) =>
                cachedScaffoldSnapshot(
                  cached.scaffolds ?? [],
                  messagesRef.current,
                  prev,
                ),
              );
            }
          })
          .catch(() => {});
        getCachedToolCalls(cur.id)
          .then((cached) => {
            if (cancelled || sessionIdRef.current !== cur.id) return;
            if (cached.tool_calls) {
              setToolCalls(
                restoreToolCallsFromCache(cur.id, cached.tool_calls),
              );
            }
          })
          .catch(() => {});

        void loadMountedSession(cur.id, navigationEpochRef.current)
          .then((init) => {
            if (cancelled || sessionIdRef.current !== cur.id) return;
            if (inFlightRef.current && acceptActiveTurnEventsRef.current) {
              return;
            }
            mountedRef.current = init.agent_id !== "";
            if (init.session_id) {
              sessionIdRef.current = init.session_id;
              setSessionId(init.session_id);
              rememberActiveSessionId(init.session_id);
            }
            setSnapshot(init.snapshot);
            setReconciledMessages(init.snapshot.messages, {
              preserveExistingOnEmpty: true,
            });
            taskIdRef.current = init.active_task_id ?? null;
            acceptActiveTurnEventsRef.current = Boolean(init.running);
            setInFlight(Boolean(init.running));
            getActiveProfile()
              .then(setActiveProfile)
              .catch(() => {});
          })
          .catch((e) => {
            if (!cancelled && sessionIdRef.current === cur.id) {
              console.error("background boot load_session failed", e);
            }
          });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [loadMountedSession, setReconciledMessages]);

  const clearActiveTurnFromSessionState = useCallback(
    (activeSessionId: string | null, activeTaskId: string | null | undefined) => {
      const taskId = activeTaskId ?? taskIdRef.current;
      taskIdRef.current = null;
      acceptActiveTurnEventsRef.current = false;
      lastTurnActivityAtRef.current = Date.now();
      staleTurnNotRunningCountRef.current = 0;
      setInFlight(false);
      setStreaming("");
      seenTokenEventKeysRef.current.clear();
      if (activeSessionId) {
        forgetToolCallAnchor(toolCallAnchorsRef.current, activeSessionId, taskId);
        forgetToolCallAnchor(toolCallAnchorsRef.current, activeSessionId, null);
      }
      setToolCalls((prev) => {
        const next = finalizeRunningToolCalls(prev, taskId, "stopped");
        if (activeSessionId) persistToolCallCache(activeSessionId, next);
        return next;
      });
    },
    [],
  );

  const clearDeletedCurrentSessionState = useCallback((deletedSessionId: string | null) => {
    clearBackgroundHydrationTimer();
    navigationEpochRef.current += 1;
    hydrationPromiseRef.current = null;
    if (deletedSessionId) {
      forgetRememberedActiveSessionId(deletedSessionId);
      removeLocalSessionCaches(deletedSessionId);
      coldSessionIdsRef.current.delete(deletedSessionId);
      forgetToolCallAnchor(
        toolCallAnchorsRef.current,
        deletedSessionId,
        taskIdRef.current,
      );
      forgetToolCallAnchor(toolCallAnchorsRef.current, deletedSessionId, null);
    }
    sessionIdRef.current = null;
    setSessionId(null);
    snapshotRef.current = null;
    setSnapshot(null);
    messagesRef.current = [];
    setMessages([]);
    optimisticUserMessagesRef.current = [];
    setOptimisticUserMessages([]);
    toolCallsRef.current = [];
    setToolCalls([]);
    setStreaming("");
    pendingRef.current = [];
    setPending([]);
    queuedAgentContextPathsRef.current = new Set<string>();
    setQueuedAgentContextPaths(queuedAgentContextPathsRef.current);
    queuedAgentContextRemovalPathsRef.current = new Set<string>();
    setQueuedAgentContextRemovalPaths(
      queuedAgentContextRemovalPathsRef.current,
    );
    taskIdRef.current = null;
    acceptActiveTurnEventsRef.current = false;
    staleTurnNotRunningCountRef.current = 0;
    setInFlight(false);
    mountedRef.current = false;
    setBootError(null);
  }, [clearBackgroundHydrationTimer]);

  // Sessions table changes (rename, delete, new save, new_session) —
  // refresh which one is `is_current` so sessionId stays right after
  // a save mints a fresh id mid-conversation.
  useSubscribe<{
    id?: string | null;
    running?: boolean;
    task_id?: string | null;
    deleted?: boolean;
    was_current?: boolean;
  }>("sessions_changed", (payload) => {
    const eventSessionId = payload?.id ?? null;
    if (eventSessionId && payload?.deleted) {
      forgetRememberedActiveSessionId(eventSessionId);
      removeLocalSessionCaches(eventSessionId);
      coldSessionIdsRef.current.delete(eventSessionId);
    }
    if (payload?.deleted && payload.was_current) {
      clearDeletedCurrentSessionState(eventSessionId);
    }
    if (
      eventSessionId &&
      eventSessionId === sessionIdRef.current &&
      payload?.running === false
    ) {
      const activeTaskId = taskIdRef.current;
      const taskMatches =
        !payload.task_id || !activeTaskId || payload.task_id === activeTaskId;
      if (taskMatches && (acceptActiveTurnEventsRef.current || inFlightRef.current)) {
        clearActiveTurnFromSessionState(
          eventSessionId,
          payload.task_id ?? activeTaskId,
        );
      }
    }

    listSessions()
      .then((res) => {
        const cur = res.sessions.find((s) => s.is_current);
        if (!cur) {
          if (payload?.deleted && payload.was_current) {
            clearDeletedCurrentSessionState(eventSessionId);
          }
          return;
        }
        if (sessionIdRef.current && cur.id !== sessionIdRef.current) {
          traceWorkspace("sessions-changed:ignore-backend-current", {
            frontendSessionId: sessionIdRef.current,
            backendCurrentSessionId: cur.id,
            eventSessionId,
          });
          return;
        }
        if (cur.id === sessionIdRef.current) {
          setSessionId(cur.id);
          rememberActiveSessionId(cur.id);
          return;
        }
        sessionIdRef.current = cur.id;
        setSessionId(cur.id);
        rememberActiveSessionId(cur.id);
        setToolCalls(
          restoreToolCallsFromCache(cur.id, readLocalToolCallCache(cur.id)),
        );
        getCachedScaffolds(cur.id)
          .then((cached) => {
            if (sessionIdRef.current !== cur.id) return;
            if (cached.scaffolds) {
              setSnapshot((prev) =>
                cachedScaffoldSnapshot(
                  cached.scaffolds ?? [],
                  messagesRef.current,
                  prev,
                ),
              );
            }
          })
          .catch(() => {});
        getCachedToolCalls(cur.id)
          .then((cached) => {
            if (sessionIdRef.current !== cur.id) return;
            if (cached.tool_calls) {
              setToolCalls(
                restoreToolCallsFromCache(cur.id, cached.tool_calls),
              );
            }
          })
          .catch(() => {});
      })
      .catch(() => {});
  });

  useEffect(() => {
    if (!inFlight) return;
    let cancelled = false;

    const reconcileActiveTurn = async () => {
      const activeSessionId = sessionIdRef.current;
      if (!activeSessionId) return;
      if (!inFlightRef.current) return;
      const idleMs = Date.now() - lastTurnActivityAtRef.current;
      if (idleMs < STALE_TURN_IDLE_MS) {
        staleTurnNotRunningCountRef.current = 0;
        return;
      }

      try {
        const res = await listSessions({ fallback: false });
        if (cancelled) return;
        if (!inFlightRef.current || sessionIdRef.current !== activeSessionId) {
          return;
        }
        const activeSession = res.sessions.find((s) => s.id === activeSessionId);
        if (!activeSession) {
          staleTurnNotRunningCountRef.current = 0;
          return;
        }
        const activeTaskId = taskIdRef.current ?? activeSession.active_task_id ?? null;
        const staleRunningTool = toolCallsRef.current.find((call) => {
          if (call.status !== "running") return false;
          if (Date.now() - call.timestamp < STALE_RUNNING_TOOL_MS) return false;
          if (call.sessionId && call.sessionId !== activeSessionId) return false;
          if (activeTaskId && call.taskId && call.taskId !== activeTaskId) return false;
          return true;
        });

        if (activeSession.is_running && !staleRunningTool) {
          staleTurnNotRunningCountRef.current = 0;
          return;
        }

        if (activeSession.is_running && staleRunningTool) {
          try {
            await stopSend(activeSessionId);
          } catch (e) {
            console.error("stale turn stop_send failed", e);
          }
          clearActiveTurnFromSessionState(activeSessionId, activeTaskId);
          return;
        }

        staleTurnNotRunningCountRef.current += 1;
        if (staleTurnNotRunningCountRef.current < STALE_TURN_CONFIRMATIONS) {
          return;
        }

        clearActiveTurnFromSessionState(activeSessionId, activeTaskId);
      } catch {
        staleTurnNotRunningCountRef.current = 0;
      }
    };

    void reconcileActiveTurn();
    const intervalId = window.setInterval(
      reconcileActiveTurn,
      STALE_TURN_POLL_MS,
    );
    return () => {
      cancelled = true;
      window.clearInterval(intervalId);
    };
  }, [inFlight, clearActiveTurnFromSessionState]);

  // Persist the canonical messages list to BOTH caches whenever it
  // updates: localStorage for the synchronous fast path next visit,
  // and the file cache as the durable backup.
  //
  // Skips empty writes so that clicking a session whose cache hasn't
  // been populated yet doesn't clobber the disk cache with `[]` before
  // the first load_session can warm it. A genuinely empty session
  // simply skips this persist; reading from a missing cache returns
  // empty anyway, so no information is lost.
  useEffect(() => {
    if (!sessionId) return;
    if (messages.length === 0) return;
    writeLocalMessageCache(sessionId, messages);
    void setCachedMessages(sessionId, messages).catch(() => {});
  }, [sessionId, messages]);

  useEffect(() => {
    if (!sessionId) return;
    if (toolCalls.length === 0) return;
    persistToolCallCache(sessionId, toolCalls);
  }, [sessionId, toolCalls]);

  useEffect(() => {
    if (!sessionId || !snapshot) return;
    void setCachedScaffolds(sessionId, snapshot.scaffolds ?? []).catch(() => {});
  }, [sessionId, snapshot]);

  const addOptimisticUserMessage = useCallback((content: string) => {
    const message: OptimisticUserMessage = {
      id: `optimistic-user-${crypto.randomUUID()}`,
      role: "user",
      content,
      timestamp: Date.now(),
      baseMessageCount: messagesRef.current.length,
    };
    setOptimisticUserMessages((prev) => [...prev, message]);
    return message.id;
  }, []);

  const removeOptimisticUserMessage = useCallback((id: string) => {
    setOptimisticUserMessages((prev) => prev.filter((m) => m.id !== id));
  }, []);

  const queueFileForAgentContext = useCallback((path: string) => {
    const removalNext = removePathFromSet(
      queuedAgentContextRemovalPathsRef.current,
      path,
    );
    if (removalNext !== queuedAgentContextRemovalPathsRef.current) {
      queuedAgentContextRemovalPathsRef.current = removalNext;
      setQueuedAgentContextRemovalPaths(removalNext);
      return;
    }

    if (
      snapshotRef.current &&
      snapshotHasFileManagerPath(snapshotRef.current, path)
    ) {
      return;
    }

    const next = addPathToSet(queuedAgentContextPathsRef.current, path);
    if (next === queuedAgentContextPathsRef.current) return;
    queuedAgentContextPathsRef.current = next;
    setQueuedAgentContextPaths(next);
  }, []);

  const removeQueuedAgentContextPath = useCallback((path: string) => {
    const next = removePathFromSet(queuedAgentContextPathsRef.current, path);
    if (next === queuedAgentContextPathsRef.current) return;
    queuedAgentContextPathsRef.current = next;
    setQueuedAgentContextPaths(next);
  }, []);

  const removeQueuedAgentContextRemovalPath = useCallback((path: string) => {
    const next = removePathFromSet(
      queuedAgentContextRemovalPathsRef.current,
      path,
    );
    if (next === queuedAgentContextRemovalPathsRef.current) return;
    queuedAgentContextRemovalPathsRef.current = next;
    setQueuedAgentContextRemovalPaths(next);
  }, []);

  const removeFileFromAgentContext = useCallback((path: string) => {
    const addNext = removePathFromSet(queuedAgentContextPathsRef.current, path);
    if (addNext !== queuedAgentContextPathsRef.current) {
      queuedAgentContextPathsRef.current = addNext;
      setQueuedAgentContextPaths(addNext);
      return;
    }

    if (
      !snapshotRef.current ||
      !snapshotHasFileManagerPath(snapshotRef.current, path)
    ) {
      return;
    }

    const next = addPathToSet(
      queuedAgentContextRemovalPathsRef.current,
      path,
    );
    if (next === queuedAgentContextRemovalPathsRef.current) return;
    queuedAgentContextRemovalPathsRef.current = next;
    setQueuedAgentContextRemovalPaths(next);
  }, []);

  const refreshAgentContextFilesFromDisk = useCallback(async () => {
    const paths = snapshotRef.current
      ? Array.from(snapshotFileManagerPaths(snapshotRef.current))
      : [];
    if (paths.length === 0) return;

    for (const path of paths) {
      if (hasFileManagerOpenPath(queuedAgentContextRemovalPathsRef.current, path)) {
        continue;
      }
      try {
        const result = await invokeScaffoldIpc("file_manager", "read", {
          path,
        }, sessionIdRef.current);
        setSnapshot(result.snapshot);
        setReconciledMessages(result.snapshot.messages, {
          preserveExistingOnEmpty: true,
        });
      } catch (e) {
        console.error("file_manager.read refresh failed", e);
      }
    }
  }, [setReconciledMessages]);

  const drainQueuedAgentContext = useCallback(async () => {
    const removalPaths = Array.from(
      new Map(
        Array.from(queuedAgentContextRemovalPathsRef.current).map((path) => [
          normalizeFileManagerPath(path),
          path,
        ]),
      ).values(),
    );
    const paths = Array.from(
      new Map(
        Array.from(queuedAgentContextPathsRef.current).map((path) => [
          normalizeFileManagerPath(path),
          path,
        ]),
      ).values(),
    );
    if (removalPaths.length === 0 && paths.length === 0) return;

    for (const path of removalPaths) {
      try {
        const result = await invokeScaffoldIpc("file_manager", "close", {
          path,
        }, sessionIdRef.current);
        setSnapshot(result.snapshot);
        setReconciledMessages(result.snapshot.messages, {
          preserveExistingOnEmpty: true,
        });

        const op = result.result;
        if (isScaffoldOperationFailure(op)) {
          console.error("file_manager.close refused", op.message ?? op);
          removeQueuedAgentContextRemovalPath(path);
          continue;
        }

        if (!snapshotHasFileManagerPath(result.snapshot, path)) {
          removeQueuedAgentContextRemovalPath(path);
        } else {
          console.error(
            "file_manager.close returned without confirmed scaffold state for",
            path,
          );
        }
      } catch (e) {
        console.error("file_manager.close failed", e);
        removeQueuedAgentContextRemovalPath(path);
      }
    }

    for (const path of paths) {
      try {
        const result = await invokeScaffoldIpc("file_manager", "read", {
          path,
        }, sessionIdRef.current);
        setSnapshot(result.snapshot);
        setReconciledMessages(result.snapshot.messages, {
          preserveExistingOnEmpty: true,
        });

        const op = result.result;
        if (isScaffoldOperationFailure(op)) {
          console.error("file_manager.read refused", op.message ?? op);
          removeQueuedAgentContextPath(path);
          continue;
        }

        if (snapshotHasFileManagerPath(result.snapshot, path)) {
          removeQueuedAgentContextPath(path);
        } else {
          console.error(
            "file_manager.read returned without confirmed scaffold state for",
            path,
          );
        }
      } catch (e) {
        console.error("file_manager.read failed", e);
        removeQueuedAgentContextPath(path);
      }
    }
  }, [
    removeQueuedAgentContextPath,
    removeQueuedAgentContextRemovalPath,
    setReconciledMessages,
  ]);

  // Kick off a fresh turn. Throws are caught here so the composer can't
  // strand inFlight on backend-side failures. Lazy-mounts the agent on
  // the first send.
  //
  // Two mount paths:
  //   1. sessionId set + not mounted  → `load_session(id)` restores the
  //      saved session (history walk + scaffold hydrate). This is
  //      where the heavy backend work lives — clicking a session in
  //      the rail is instant; we only pay the cost when the user
  //      actually wants to chat.
  //   2. no sessionId + not mounted   → `init_agent(provider, scaffolds)`
  //      mints a fresh agent (new conversation).
  const dispatch = useCallback(
    async (text: string, mode?: SendMode) => {
      let targetSessionId = sessionIdRef.current;
      let turnBaseMessageCount = messagesRef.current.length;
      traceWorkspace("send:dispatch-start", {
        targetSessionId,
        mounted: mountedRef.current,
        messageCount: turnBaseMessageCount,
        mode: mode ?? apiMode,
        activeProfile: activeProfile?.profile_id ?? null,
      });
      setInFlight(true);
      setStreaming("");
      seenTokenEventKeysRef.current.clear();
      lastTurnActivityAtRef.current = Date.now();
      acceptActiveTurnEventsRef.current = true;
      const optimisticMessageId = addOptimisticUserMessage(text);
      let turnAnchor: ToolCallAnchor = {
        messageId: optimisticMessageId,
        messageCount: turnBaseMessageCount + 1,
      };
      if (targetSessionId) {
        rememberToolCallAnchor(
          toolCallAnchorsRef.current,
          targetSessionId,
          null,
          turnAnchor,
        );
      }
      try {
        const pendingBranch = targetSessionId
          ? pendingBranchesRef.current.get(targetSessionId)
          : undefined;
        if (pendingBranch) {
          traceWorkspace("send:await-pending-branch:start", { targetSessionId });
          try {
            await pendingBranch;
            traceWorkspace("send:await-pending-branch:done", { targetSessionId });
          } catch (e) {
            traceWorkspace("send:await-pending-branch:error", {
              targetSessionId,
              error: String(e),
            });
            throw e;
          }
          targetSessionId = sessionIdRef.current;
          turnBaseMessageCount = messagesRef.current.length;
        }
        if (!mountedRef.current) {
          if (targetSessionId) {
            if (coldSessionIdsRef.current.has(targetSessionId)) {
              traceWorkspace("send:mount-cold-session", { targetSessionId });
              if (!activeProfile?.bundle.provider) {
                throw new Error(
                  "No provider configured for the active profile. Open Settings and pick a model.",
                );
              }
              const init = await initAgent(
                activeProfile.bundle.provider,
                activeProfile.bundle.scaffolds,
                targetSessionId,
              );
              coldSessionIdsRef.current.delete(targetSessionId);
              mountedRef.current = init.agent_id !== "";
              if (init.session_id) {
                sessionIdRef.current = init.session_id;
                setSessionId(init.session_id);
                rememberActiveSessionId(init.session_id);
              }
              setSnapshot(init.snapshot);
              setReconciledMessages(init.snapshot.messages, {
                preserveExistingOnEmpty: true,
              });
              turnBaseMessageCount =
                init.snapshot.messages?.length ?? turnBaseMessageCount;
            } else {
              traceWorkspace("send:mount-existing-session", { targetSessionId });
              // User picked a session via the rail; hydrate the agent
              // from saved history before sending. Reconcile the
              // canonical snapshot so any stale cache delta gets fixed.
              let init;
              try {
                init = await loadMountedSession(
                  targetSessionId,
                  navigationEpochRef.current,
                );
              } catch (e) {
                if (!activeProfile?.bundle.provider || messagesRef.current.length > 0) {
                  throw e;
                }
                init = await initAgent(
                  activeProfile.bundle.provider,
                  activeProfile.bundle.scaffolds,
                  targetSessionId,
                );
              }
              if (init.agent_id === "" && activeProfile?.bundle.provider) {
                init = await initAgent(
                  activeProfile.bundle.provider,
                  activeProfile.bundle.scaffolds,
                  targetSessionId,
                );
              }
              mountedRef.current = init.agent_id !== "";
              if (init.session_id) {
                sessionIdRef.current = init.session_id;
                setSessionId(init.session_id);
                rememberActiveSessionId(init.session_id);
              }
              setSnapshot(init.snapshot);
              setReconciledMessages(init.snapshot.messages, {
                preserveExistingOnEmpty: true,
              });
              turnBaseMessageCount =
                init.snapshot.messages?.length ?? turnBaseMessageCount;
              // load_session may have swapped the active profile to
              // match the session's saved profile_id — refresh.
              getActiveProfile()
                .then(setActiveProfile)
                .catch(() => {});
            }
          } else if (activeProfile) {
            traceWorkspace("send:create-session-before-mount", {
              profileId: activeProfile.profile_id,
            });
            if (!activeProfile.bundle.provider) {
              throw new Error(
                "No provider configured for the active profile. Open Settings and pick a model.",
              );
            }
            const epoch = navigationEpochRef.current;
            const created = await newSession(
              activeProfile.bundle.provider,
              activeProfile.bundle.scaffolds,
              epoch,
            );
            if (created.session_id) {
              targetSessionId = created.session_id;
              sessionIdRef.current = created.session_id;
              setSessionId(created.session_id);
              rememberActiveSessionId(created.session_id);
            }
            const init = await initAgent(
              activeProfile.bundle.provider,
              activeProfile.bundle.scaffolds,
              targetSessionId,
            );
            mountedRef.current = true;
            if (init.session_id) {
              sessionIdRef.current = init.session_id;
              setSessionId(init.session_id);
              rememberActiveSessionId(init.session_id);
            }
            setSnapshot(init.snapshot);
            setReconciledMessages(init.snapshot.messages);
            turnBaseMessageCount =
              init.snapshot.messages?.length ?? turnBaseMessageCount;
          } else {
            throw new Error("No active profile or session to mount.");
          }
        }
        turnAnchor = {
          messageId: optimisticMessageId,
          messageCount: turnBaseMessageCount + 1,
        };
        if (sessionIdRef.current) {
          rememberToolCallAnchor(
            toolCallAnchorsRef.current,
            sessionIdRef.current,
            null,
            turnAnchor,
          );
        }
        traceWorkspace("send:before-drain-context", {
          sessionId: sessionIdRef.current,
          queuedAdds: queuedAgentContextPathsRef.current.size,
          queuedRemovals: queuedAgentContextRemovalPathsRef.current.size,
        });
        await drainQueuedAgentContext();
        await refreshAgentContextFilesFromDisk();
        traceWorkspace("send:before-backend", {
          sessionId: sessionIdRef.current,
          mode: mode ?? apiMode,
        });
        const result = await sendMessage(text, mode ?? apiMode, sessionIdRef.current);
        traceWorkspace("send:backend-ack", {
          sessionId: sessionIdRef.current,
          taskId: result.task_id,
        });
        if (!acceptActiveTurnEventsRef.current) return;
        taskIdRef.current = result.task_id;
        if (sessionIdRef.current) {
          rememberToolCallAnchor(
            toolCallAnchorsRef.current,
            sessionIdRef.current,
            result.task_id,
            turnAnchor,
          );
        }
      } catch (e) {
        traceWorkspace("send:dispatch-error", {
          sessionId: sessionIdRef.current,
          error: String(e),
        });
        console.error("send_message failed", e);
        acceptActiveTurnEventsRef.current = false;
        if (sessionIdRef.current) {
          forgetToolCallAnchor(toolCallAnchorsRef.current, sessionIdRef.current, null);
          forgetToolCallAnchor(
            toolCallAnchorsRef.current,
            sessionIdRef.current,
            taskIdRef.current,
          );
        }
        removeOptimisticUserMessage(optimisticMessageId);
        setInFlight(false);
        lastTurnActivityAtRef.current = Date.now();
        setStreaming("");
        setBootError(String(e));
      }
    },
    [
      addOptimisticUserMessage,
      apiMode,
      activeProfile,
      drainQueuedAgentContext,
      refreshAgentContextFilesFromDisk,
      loadMountedSession,
      removeOptimisticUserMessage,
      setReconciledMessages,
    ],
  );

  const send = useCallback(
    async (text: string, mode?: SendMode) => {
      if (inFlight) {
        traceWorkspace("send:queued-while-in-flight", {
          sessionId: sessionIdRef.current,
          pendingCount: pendingRef.current.length,
        });
        // Frontend queue — drains one-at-a-time when turn_complete clears
        // inFlight. We do NOT call inject_message here; injection only
        // makes sense mid tool-loop and is exposed as `actions.sendNow`.
        const queued = { id: crypto.randomUUID(), content: text };
        setPending((prev) => {
          const next = [...prev, queued];
          pendingRef.current = next;
          return next;
        });
        return;
      }
      traceWorkspace("send:accepted", {
        sessionId: sessionIdRef.current,
        mounted: mountedRef.current,
      });
      await dispatch(text, mode);
    },
    [inFlight, dispatch],
  );

  const sendNow = useCallback(async (text: string) => {
    if (!taskIdRef.current) return;
    try {
      await injectMessage(text, "now", sessionIdRef.current);
    } catch (e) {
      console.error("inject_message(now) failed", e);
    }
  }, []);

  const sendQueuedNow = useCallback(async (ids?: string[]) => {
    const idSet = ids ? new Set(ids) : null;
    const selected = pendingRef.current.filter(
      (message) => idSet == null || idSet.has(message.id),
    );
    if (selected.length === 0) return;
    if (!taskIdRef.current) return;

    const selectedIds = new Set(selected.map((message) => message.id));
    setPending((prev) => {
      const next = prev.filter((message) => !selectedIds.has(message.id));
      pendingRef.current = next;
      return next;
    });

    for (const message of selected) {
      try {
        await injectMessage(message.content, "now", sessionIdRef.current);
      } catch (e) {
        console.error("inject_message(now) failed", e);
        const failedIndex = selected.findIndex((item) => item.id === message.id);
        const remaining = selected.slice(failedIndex);
        setPending((prev) => {
          const next = [...remaining, ...prev];
          pendingRef.current = next;
          return next;
        });
        return;
      }
    }
  }, []);

  const removeQueued = useCallback((id: string) => {
    setPending((prev) => {
      const next = prev.filter((m) => m.id !== id);
      pendingRef.current = next;
      return next;
    });
  }, []);

  const clearQueued = useCallback(() => {
    pendingRef.current = [];
    setPending([]);
  }, []);

  // Drain the pending queue when a turn finishes. Each item starts as a
  // fresh turn — same dispatch path as a manual send.
  useEffect(() => {
    if (inFlight) return;
    if (pending.length === 0) return;
    const head = pendingRef.current[0];
    if (!head) return;
    setPending((prev) => {
      const next =
        prev[0]?.id === head.id
          ? prev.slice(1)
          : prev.filter((message) => message.id !== head.id);
      pendingRef.current = next;
      return next;
    });
    void dispatch(head.content);
  }, [inFlight, pending.length, dispatch]);

  const inject = useCallback(
    async (text: string, priority: "now" | "later" = "later") => {
      await injectMessage(text, priority, sessionIdRef.current);
    },
    [],
  );

  const stop = useCallback(async () => {
    const stoppedSessionId = sessionIdRef.current;
    const stoppedTaskId = taskIdRef.current;
    try {
      await stopSend(sessionIdRef.current);
    } catch (e) {
      console.error("stop_send failed", e);
    }
    // Defensive: don't trust turn_complete alone — if the backend drops
    // the event we'd be stuck inFlight forever. Clear locally too. The
    // task_id check on incoming turn_complete events guards against any
    // late "ok" arriving for a stopped task.
    if (stoppedSessionId) {
      forgetToolCallAnchor(
        toolCallAnchorsRef.current,
        stoppedSessionId,
        stoppedTaskId,
      );
      forgetToolCallAnchor(toolCallAnchorsRef.current, stoppedSessionId, null);
    }
    taskIdRef.current = null;
    acceptActiveTurnEventsRef.current = false;
    setInFlight(false);
    setStreaming("");
    seenTokenEventKeysRef.current.clear();
  }, []);

  const invokeScaffoldAction = useCallback(
    async (
      scaffoldType: string,
      operation: string,
      params: Record<string, unknown> = {},
    ) => {
      const targetSessionId = sessionIdRef.current;
      if (!mountedRef.current) {
        if (targetSessionId) {
          const init = await loadMountedSession(
            targetSessionId,
            navigationEpochRef.current,
          );
          mountedRef.current = init.agent_id !== "";
          if (init.session_id) {
            sessionIdRef.current = init.session_id;
            setSessionId(init.session_id);
            rememberActiveSessionId(init.session_id);
          }
          setSnapshot(init.snapshot);
          setReconciledMessages(init.snapshot.messages, {
            preserveExistingOnEmpty: true,
          });
          getActiveProfile()
            .then(setActiveProfile)
            .catch(() => {});
        } else if (activeProfile) {
          if (!activeProfile.bundle.provider) {
            throw new Error(
              "No provider configured for the active profile. Open Settings and pick a model.",
            );
          }
          const init = await initAgent(
            activeProfile.bundle.provider,
            activeProfile.bundle.scaffolds,
            targetSessionId,
          );
          mountedRef.current = true;
          if (init.session_id) {
            sessionIdRef.current = init.session_id;
            setSessionId(init.session_id);
            rememberActiveSessionId(init.session_id);
          }
          setSnapshot(init.snapshot);
          setReconciledMessages(init.snapshot.messages);
        } else {
          throw new Error("No active profile or session to mount.");
        }
      }

      const result = await invokeScaffoldIpc(
        scaffoldType,
        operation,
        params,
        sessionIdRef.current,
      );
      setSnapshot(result.snapshot);
      setReconciledMessages(result.snapshot.messages, {
        preserveExistingOnEmpty: true,
      });
      return result.result;
    },
    [activeProfile, loadMountedSession, setReconciledMessages],
  );

  const listRewindSnapshotsAction = useCallback(async () => {
    const activeSessionId = sessionIdRef.current;
    if (activeSessionId && !mountedRef.current) {
      const init = await loadMountedSession(
        activeSessionId,
        navigationEpochRef.current,
      );
      if (sessionIdRef.current === activeSessionId) {
        mountedRef.current = init.agent_id !== "";
        taskIdRef.current = init.active_task_id ?? null;
        acceptActiveTurnEventsRef.current = Boolean(init.running);
        setInFlight(Boolean(init.running));
        setSnapshot(init.snapshot);
        setReconciledMessages(init.snapshot.messages ?? [], {
          preserveExistingOnEmpty: true,
        });
      }
    }
    const result = await listRewindSnapshots(sessionIdRef.current);
    return result.snapshots;
  }, [loadMountedSession, setReconciledMessages]);

  const branchFromMessageAction = useCallback(
    async (
      messageOrdinal: number,
      options: { messageId?: string; mode?: "before" | "at" } = {},
    ) => {
      const parentSessionId = sessionIdRef.current;
      traceWorkspace("branch:request", {
        parentSessionId,
        messageOrdinal,
        messageId: options.messageId ?? null,
        mode: options.mode ?? null,
        mounted: mountedRef.current,
        inFlight: inFlightRef.current,
        messageCount: messagesRef.current.length,
      });
      if (!parentSessionId) {
        traceWorkspace("branch:request-rejected", {
          reason: "missing-active-session",
          messageOrdinal,
        });
        throw new Error("No active session to branch.");
      }
      if (inFlightRef.current) {
        traceWorkspace("branch:request-rejected", {
          reason: "turn-in-flight",
          parentSessionId,
          messageOrdinal,
        });
        throw new Error("Stop the running turn before branching this session.");
      }

      const branchSessionId = crypto.randomUUID().replace(/-/g, "");
      const now = Date.now();
      const branchMessages = messagesRef.current
        .slice(0, Math.max(0, messageOrdinal))
        .map((message) => ({ ...message }));
      const branchToolCalls = toolCallsRef.current
        .filter((call) => {
          const count = call.anchorMessageCount;
          return typeof count === "number" && count <= messageOrdinal;
        })
        .map((call) => ({
          ...call,
          sessionId: branchSessionId,
        }));
      const branchSnapshot = cachedScaffoldSnapshot(
        snapshotRef.current?.scaffolds ?? [],
        branchMessages,
        snapshotRef.current,
      );

      traceWorkspace("branch:optimistic-create", {
        parentSessionId,
        branchSessionId,
        messageOrdinal,
        messages: branchMessages.length,
        toolCalls: branchToolCalls.length,
        scaffoldCount: branchSnapshot.scaffolds?.length ?? 0,
      });

      clearBackgroundHydrationTimer();
      navigationEpochRef.current += 1;
      hydrationPromiseRef.current = null;
      sessionIdRef.current = branchSessionId;
      setSessionId(branchSessionId);
      rememberActiveSessionId(branchSessionId);
      mountedRef.current = false;
      taskIdRef.current = null;
      acceptActiveTurnEventsRef.current = false;
      setInFlight(false);
      setStreaming("");
      seenTokenEventKeysRef.current.clear();
      setPending([]);
      setOptimisticUserMessages([]);
      setMessages(branchMessages);
      setToolCalls(branchToolCalls);
      toolCallAnchorsRef.current.clear();
      queuedAgentContextPathsRef.current = new Set<string>();
      setQueuedAgentContextPaths(queuedAgentContextPathsRef.current);
      queuedAgentContextRemovalPathsRef.current = new Set<string>();
      setQueuedAgentContextRemovalPaths(
        queuedAgentContextRemovalPathsRef.current,
      );
      setSnapshot(branchSnapshot);
      writeLocalMessageCache(branchSessionId, branchMessages);
      writeLocalToolCallCache(branchSessionId, branchToolCalls);
      traceWorkspace("branch:optimistic-cache-write", {
        parentSessionId,
        branchSessionId,
        messages: branchMessages.length,
        toolCalls: branchToolCalls.length,
      });
      void setCachedMessages(branchSessionId, branchMessages).catch(() => {});
      void setCachedToolCalls(branchSessionId, branchToolCalls).catch(() => {});
      void setCachedScaffolds(branchSessionId, branchSnapshot.scaffolds ?? []).catch(
        () => {},
      );

      window.dispatchEvent(
        new CustomEvent("lens:optimistic-session-upsert", {
          detail: {
            id: branchSessionId,
            title: "Branch",
            provider: activeProfile?.bundle.provider ?? "",
            scaffolds: activeProfile?.bundle.scaffolds ?? [],
            created_at: now,
            updated_at: now,
            parent_id: parentSessionId,
            is_current: true,
            is_running: true,
            hydration_state: "branching",
          },
        }),
      );
      traceWorkspace("branch:optimistic-ui-committed", {
        parentSessionId,
        branchSessionId,
      });
      window.dispatchEvent(new CustomEvent("lens:sessions-refresh"));
      window.dispatchEvent(new CustomEvent("lens:composer-focus"));

      const branchReservation = reserveBranchSession({
        branch_session_id: branchSessionId,
        parent_session_id: parentSessionId,
        title: "Branch",
        provider: activeProfile?.bundle.provider ?? "",
        scaffolds: activeProfile?.bundle.scaffolds ?? [],
      });

      const branchPromise = (async () => {
        let snapshots: RewindSnapshotMeta[] = [];
        try {
          traceWorkspace("branch:reserve:start", {
            parentSessionId,
            branchSessionId,
          });
          await branchReservation;
          traceWorkspace("branch:reserve:done", {
            parentSessionId,
            branchSessionId,
          });
          if (messageOrdinal <= 0) {
            traceWorkspace("branch:materialize-empty-start", {
              parentSessionId,
              branchSessionId,
            });
            if (sessionIdRef.current === branchSessionId) {
              mountedRef.current = false;
              setSnapshot(branchSnapshot);
              setReconciledMessages(branchMessages, {
                preserveExistingOnEmpty: true,
              });
              setInFlight(false);
              setStreaming("");
              setBootError(null);
            }
            return;
          }
          traceWorkspace("branch:materialize-parent-load:start", {
            parentSessionId,
            branchSessionId,
          });
          await loadMountedSession(parentSessionId, navigationEpochRef.current);
          traceWorkspace("branch:materialize-parent-load:done", {
            parentSessionId,
            branchSessionId,
          });
          let resolvedTarget: number | string | null = null;
          let resolvedBoundaryFound = false;
          if (options.messageId) {
            const resolved = await resolveRewindTargetForMessage(
              options.messageId,
              options.mode ?? "at",
              parentSessionId,
            );
            resolvedTarget = resolved.target;
            resolvedBoundaryFound =
              resolved.target != null || resolved.first_snapshot_id != null;
            traceWorkspace("branch:materialize-message-target", {
              parentSessionId,
              branchSessionId,
              messageId: options.messageId,
              mode: options.mode ?? "at",
              target: resolved.target,
              reason: resolved.reason ?? null,
              firstSnapshotId: resolved.first_snapshot_id ?? null,
              firstSnapshotIndex: resolved.first_snapshot_index ?? null,
              messageIsLatestInFirstSnapshot:
                resolved.message_is_latest_in_first_snapshot,
              snapshotCount: resolved.snapshot_count,
            });
          }
          const result = await listRewindSnapshots(parentSessionId);
          snapshots = result.snapshots;
          traceWorkspace("branch:materialize-snapshots", {
            parentSessionId,
            branchSessionId,
            snapshotCount: snapshots.length,
            messageOrdinal,
          });
          const target =
            resolvedBoundaryFound
              ? resolvedTarget
              : nearestSnapshotForMessageOrdinal(snapshots, messageOrdinal);
          if (target == null) {
            traceWorkspace("branch:materialize-no-target", {
              parentSessionId,
              branchSessionId,
              snapshotCount: snapshots.length,
              messageOrdinal,
              messageId: options.messageId ?? null,
            });
            if (sessionIdRef.current === branchSessionId) {
              mountedRef.current = false;
              setSnapshot(branchSnapshot);
              setReconciledMessages(branchMessages, {
                preserveExistingOnEmpty: true,
              });
              setInFlight(false);
              setStreaming("");
              setBootError(null);
            }
            return;
          }
          traceWorkspace("branch:materialize-rewind:start", {
            parentSessionId,
            branchSessionId,
            target,
          });
          const rewind = await rewindSessionIpc(target, {
            session_id: parentSessionId,
            fork_session_id: branchSessionId,
            context_only: true,
            reason: `Lens conversation branch from message ${messageOrdinal}`,
          });
          traceWorkspace("branch:materialize-rewind:done", {
            parentSessionId,
            branchSessionId,
            backendSessionId: rewind.session_id,
            messages: rewind.snapshot.messages?.length ?? 0,
          });

          persistSnapshotCache(branchSessionId, rewind.snapshot);
          writeLocalMessageCache(
            branchSessionId,
            rewind.snapshot.messages ?? branchMessages,
          );
          if (sessionIdRef.current === branchSessionId) {
            mountedRef.current = true;
            setSnapshot(rewind.snapshot);
            setReconciledMessages(rewind.snapshot.messages ?? branchMessages, {
              preserveExistingOnEmpty: true,
            });
            setInFlight(false);
            setStreaming("");
            setBootError(null);
          }
        } catch (e) {
          traceWorkspace("branch:materialize:error", {
            parentSessionId,
            branchSessionId,
            error: String(e),
            snapshotCount: snapshots.length,
          });
          console.error("optimistic branch materialization failed", e);
          if (sessionIdRef.current === branchSessionId) {
            mountedRef.current = false;
            setInFlight(false);
            setStreaming("");
            setBootError(`Branch is still local: ${String(e)}`);
          }
          throw e;
        } finally {
          traceWorkspace("branch:materialize:finish", {
            parentSessionId,
            branchSessionId,
            stillPending: pendingBranchesRef.current.has(branchSessionId),
          });
          pendingBranchesRef.current.delete(branchSessionId);
          window.dispatchEvent(new CustomEvent("lens:sessions-refresh"));
        }
      })();

      pendingBranchesRef.current.set(branchSessionId, branchPromise);
      branchPromise.catch(() => {});
    },
    [activeProfile, clearBackgroundHydrationTimer, loadMountedSession, setReconciledMessages],
  );

  const rewindToAction = useCallback(
    async (
      target: number | string,
      options: Omit<RewindSessionOptions, "session_id"> = {},
    ) => {
      if (inFlightRef.current) {
        throw new Error("Stop the running turn before rewinding this session.");
      }
      const result = await rewindSessionIpc(target, {
        ...options,
        session_id: sessionIdRef.current,
      });
      const branchSessionId = result.session_id;

      clearBackgroundHydrationTimer();
      navigationEpochRef.current += 1;
      hydrationPromiseRef.current = null;
      sessionIdRef.current = branchSessionId;
      setSessionId(branchSessionId);
      rememberActiveSessionId(branchSessionId);
      mountedRef.current = true;
      taskIdRef.current = null;
      acceptActiveTurnEventsRef.current = false;
      setInFlight(false);
      setStreaming("");
      seenTokenEventKeysRef.current.clear();
      setPending([]);
      setOptimisticUserMessages([]);
      setToolCalls([]);
      toolCallAnchorsRef.current.clear();
      queuedAgentContextPathsRef.current = new Set<string>();
      setQueuedAgentContextPaths(queuedAgentContextPathsRef.current);
      queuedAgentContextRemovalPathsRef.current = new Set<string>();
      setQueuedAgentContextRemovalPaths(
        queuedAgentContextRemovalPathsRef.current,
      );
      setSnapshot(result.snapshot);
      setReconciledMessages(result.snapshot.messages ?? [], {
        preserveExistingOnEmpty: true,
      });
      persistSnapshotCache(branchSessionId, result.snapshot);
      writeLocalMessageCache(branchSessionId, result.snapshot.messages ?? []);
      void setCachedMessages(branchSessionId, result.snapshot.messages ?? []).catch(
        () => {},
      );
      getActiveProfile()
        .then(setActiveProfile)
        .catch(() => {});
      window.dispatchEvent(new CustomEvent("lens:sessions-refresh"));
    },
    [clearBackgroundHydrationTimer, setReconciledMessages],
  );

  const newChat = useCallback(async () => {
    clearBackgroundHydrationTimer();
    const epoch = navigationEpochRef.current + 1;
    navigationEpochRef.current = epoch;
    acceptActiveTurnEventsRef.current = false;
    // Clear sessionId first so the cache-persist effect doesn't write
    // the empty reset over the outgoing session's cache. No backend session
    // is minted until the first send from this blank draft.
    forgetRememberedActiveSessionId(sessionIdRef.current);
    sessionIdRef.current = null;
    setSessionId(null);
    setMessages([]);
    setOptimisticUserMessages([]);
    setToolCalls([]);
    setStreaming("");
    setPending([]);
    queuedAgentContextPathsRef.current = new Set<string>();
    setQueuedAgentContextPaths(queuedAgentContextPathsRef.current);
    queuedAgentContextRemovalPathsRef.current = new Set<string>();
    setQueuedAgentContextRemovalPaths(
      queuedAgentContextRemovalPathsRef.current,
    );
    setSnapshot(null);
    taskIdRef.current = null;
    setInFlight(false);
    mountedRef.current = false;
    setBootError(null);
  }, [clearBackgroundHydrationTimer]);

  const loadSessionAction = useCallback(async (id: string) => {
    clearBackgroundHydrationTimer();
    const epoch = navigationEpochRef.current + 1;
    navigationEpochRef.current = epoch;
    // Hot path: hydrate from the synchronous localStorage cache. This
    // is what makes session-switching feel instant for sessions the
    // user has visited before under the cached build.
    //
    // Empty arrays (`[]`) are treated as a cache MISS — they're either
    // a genuinely-empty session (rare) or a residue from the earlier
    // clobber bug. Either way, falling through to the backend gives a
    // correct transcript and primes the cache properly.
    const local = readLocalMessageCache(id);
    const localHasContent = local != null && local.length > 0;
    const cachedToolCalls = restoreToolCallsFromCache(
      id,
      readLocalToolCallCache(id),
    );
    let canonicalSnapshotLoaded = false;
    const scheduleBackgroundHydration = () => {
      clearBackgroundHydrationTimer();
      backgroundHydrationTimerRef.current = window.setTimeout(() => {
        backgroundHydrationTimerRef.current = null;
        if (navigationEpochRef.current !== epoch) return;
        if (sessionIdRef.current !== id) return;
        loadMountedSession(id, epoch)
          .then((init) => {
            if (navigationEpochRef.current !== epoch) return;
            if (sessionIdRef.current !== id) return;
            canonicalSnapshotLoaded = true;
            if (init.snapshot.messages) {
              setReconciledMessages(init.snapshot.messages, {
                preserveExistingOnEmpty: true,
              });
            }
            setSnapshot(init.snapshot);
            mountedRef.current = init.agent_id !== "";
            taskIdRef.current = init.active_task_id ?? null;
            acceptActiveTurnEventsRef.current = Boolean(init.running);
            setInFlight(Boolean(init.running));
            getActiveProfile()
              .then(setActiveProfile)
              .catch(() => {});
          })
          .catch((e) => {
            console.error("background load_session failed", e);
          });
      }, BACKGROUND_SESSION_HYDRATION_DELAY_MS);
    };
    setStreaming("");
    setPending([]);
    setOptimisticUserMessages([]);
    setToolCalls(cachedToolCalls);
    queuedAgentContextPathsRef.current = new Set<string>();
    setQueuedAgentContextPaths(queuedAgentContextPathsRef.current);
    queuedAgentContextRemovalPathsRef.current = new Set<string>();
    setQueuedAgentContextRemovalPaths(
      queuedAgentContextRemovalPathsRef.current,
    );
    taskIdRef.current = null;
    acceptActiveTurnEventsRef.current = false;
    setInFlight(false);
    mountedRef.current = false;
    coldSessionIdsRef.current.delete(id);
    setBootError(null);
    sessionIdRef.current = id;
    setSessionId(id);
    rememberActiveSessionId(id);
    setMessages(localHasContent ? local : []);
    getCachedScaffolds(id)
      .then((cached) => {
        if (navigationEpochRef.current !== epoch) return;
        if (canonicalSnapshotLoaded) return;
        if (cached.scaffolds) {
          setSnapshot((prev) =>
            cachedScaffoldSnapshot(
              cached.scaffolds ?? [],
              localHasContent ? local ?? [] : messagesRef.current,
              prev,
            ),
          );
        }
      })
      .catch(() => {});
    getCachedToolCalls(id)
      .then((cached) => {
        if (navigationEpochRef.current !== epoch) return;
        if (cached.tool_calls) {
          setToolCalls(restoreToolCallsFromCache(id, cached.tool_calls));
        }
      })
      .catch(() => {});

    // Cache-miss fallback. localStorage was empty or only has `[]` —
    // try the file cache and start backend hydration in parallel.
    // Waiting for the IPC cache miss before scheduling load_session
    // made uncached session clicks feel sticky.
    if (!localHasContent) {
      scheduleBackgroundHydration();
      getCachedMessages(id)
        .then((cached) => {
          if (navigationEpochRef.current !== epoch) return;
          if (cached.messages && cached.messages.length > 0) {
            setReconciledMessages(cached.messages, {
              preserveExistingOnEmpty: true,
            });
          }
        })
        .catch(() => {});
    } else {
      scheduleBackgroundHydration();
    }
  }, [
    clearBackgroundHydrationTimer,
    loadMountedSession,
    setReconciledMessages,
  ]);

  const switchProfile = useCallback(async (profileId: string) => {
    clearBackgroundHydrationTimer();
    navigationEpochRef.current += 1;
    const init = await applyProfile(profileId);
    setSnapshot(init.snapshot);
    setReconciledMessages(init.snapshot.messages ?? [], {
      preserveExistingOnEmpty: true,
    });
    const active = await getActiveProfile();
    setActiveProfile(active);
    taskIdRef.current = null;
    acceptActiveTurnEventsRef.current = false;
    setInFlight(false);
    setStreaming("");
    setToolCalls([]);
    setOptimisticUserMessages([]);
    queuedAgentContextPathsRef.current = new Set<string>();
    setQueuedAgentContextPaths(queuedAgentContextPathsRef.current);
    queuedAgentContextRemovalPathsRef.current = new Set<string>();
    setQueuedAgentContextRemovalPaths(
      queuedAgentContextRemovalPathsRef.current,
    );
    // apply_profile rebuilds the agent only if one was already mounted;
    // otherwise it leaves _agent=None. Force a fresh lazy mount on the
    // next send so the new profile actually takes effect.
    mountedRef.current = init.agent_id !== "";
  }, [clearBackgroundHydrationTimer, setReconciledMessages]);

  const setReasoningEffort = useCallback(
    async (effort: ReasoningEffort) => {
      const updates: Record<string, unknown> = { reasoning_effort: effort };
      if (effortRequiresReasoningModel(effort)) {
        updates.reasoning = true;
      }
      const settings = await updateAgentSettings(updates);
      setActiveProfile((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          bundle: {
            ...prev.bundle,
            agent_settings: {
              ...prev.bundle.agent_settings,
              ...settings.settings,
              reasoning_effort: effort,
            },
          },
        };
      });
      getActiveProfile()
        .then(setActiveProfile)
        .catch(() => {});
    },
    [],
  );

  const stream = useMemo<ChatStreamItem[]>(() => {
    const visibleOptimisticMessages = pruneResolvedOptimisticMessages(
      messages,
      optimisticUserMessages,
    );
    const messageItems: ChatMessageItem[] = [
      ...messages,
      ...visibleOptimisticMessages,
    ].map((m) => ({
      ...m,
      kind: "message",
    }));
    return buildChatStream(messageItems, toolCalls);
  }, [messages, optimisticUserMessages, toolCalls]);

  const value = useMemo<WorkspaceContextValue>(
    () => ({
      ready,
      bootError,
      sessionId,
      snapshot,
      messages,
      toolCalls,
      stream,
      streaming,
      inFlight,
      pending,
      queuedAgentContextPaths,
      queuedAgentContextRemovalPaths,
      activeProfile,
      profiles,
      apiMode,
      reasoningEffort,
      actions: {
        send,
        sendNow,
        removeQueued,
        clearQueued,
        sendQueuedNow,
        inject,
        queueFileForAgentContext,
        removeFileFromAgentContext,
        stop,
        newChat,
        loadSession: loadSessionAction,
        switchProfile,
        refreshProfiles,
        setApiMode,
        setReasoningEffort,
        invokeScaffold: invokeScaffoldAction,
        listRewindSnapshots: listRewindSnapshotsAction,
        branchFromMessage: branchFromMessageAction,
        rewindTo: rewindToAction,
      },
    }),
    [
      ready,
      bootError,
      sessionId,
      snapshot,
      messages,
      toolCalls,
      stream,
      streaming,
      inFlight,
      pending,
      queuedAgentContextPaths,
      queuedAgentContextRemovalPaths,
      activeProfile,
      profiles,
      apiMode,
      reasoningEffort,
      send,
      sendNow,
      removeQueued,
      clearQueued,
      sendQueuedNow,
      inject,
      queueFileForAgentContext,
      removeFileFromAgentContext,
      stop,
      newChat,
      loadSessionAction,
      switchProfile,
      refreshProfiles,
      setReasoningEffort,
      invokeScaffoldAction,
      listRewindSnapshotsAction,
      branchFromMessageAction,
      rewindToAction,
    ],
  );

  return (
    <WorkspaceContext.Provider value={value}>
      {children}
    </WorkspaceContext.Provider>
  );
}

export function useWorkspace(): WorkspaceContextValue {
  const ctx = useContext(WorkspaceContext);
  if (!ctx) throw new Error("useWorkspace must be used inside WorkspaceProvider");
  return ctx;
}

export function useScaffold(name: string): ScaffoldPanelData | null {
  const { snapshot } = useWorkspace();
  if (!snapshot || !snapshot.scaffolds) return null;
  return snapshot.scaffolds.find((s) => s.type === name) ?? null;
}

export function useScaffolds(): ScaffoldPanelData[] {
  const { snapshot } = useWorkspace();
  if (!snapshot || !snapshot.scaffolds) return [];
  return snapshot.scaffolds;
}

function isScaffoldOperationFailure(
  result: unknown,
): result is { success: false; message?: string } {
  return (
    typeof result === "object" &&
    result != null &&
    "success" in result &&
    (result as { success?: unknown }).success === false
  );
}

function snapshotHasFileManagerPath(snapshot: ContextSnapshot, path: string) {
  return hasFileManagerOpenPath(snapshotFileManagerPaths(snapshot), path);
}

function snapshotFileManagerPaths(snapshot: ContextSnapshot) {
  const fileManager = snapshot.scaffolds?.find(
    (scaffold) => scaffold.type === "file_manager",
  );
  const state = fileManager?.state as FileManagerState | undefined;
  return collectFileManagerOpenPaths(state?.files);
}

function addPathToSet(paths: Set<string>, path: string) {
  if (hasFileManagerOpenPath(paths, path)) return paths;
  const next = new Set(paths);
  addFileManagerPath(next, path);
  return next;
}

function removePathFromSet(paths: Set<string>, path: string) {
  if (!hasFileManagerOpenPath(paths, path)) return paths;
  const target = normalizeFileManagerPath(path);
  return new Set(
    Array.from(paths).filter(
      (queuedPath) => normalizeFileManagerPath(queuedPath) !== target,
    ),
  );
}

function pruneResolvedOptimisticMessages(
  messages: ChatMessage[],
  optimistic: OptimisticUserMessage[],
) {
  return optimistic.filter((message) => {
    const newerCanonicalMessages = messages.slice(message.baseMessageCount);
    return !newerCanonicalMessages.some(
      (canonical) =>
        canonical.role === "user" && canonical.content === message.content,
    );
  });
}

function reconcileChatMessages(
  nextMessages: ChatMessage[],
  currentMessages: ChatMessage[],
  optimisticMessages: OptimisticUserMessage[],
): ChatMessage[] {
  const existingById = new Map(
    currentMessages.map((message) => [message.id, message]),
  );
  const reusableByContent = new Map<string, ChatMessage[]>();

  for (const message of [...currentMessages, ...optimisticMessages]) {
    const key = messageContentKey(message);
    const list = reusableByContent.get(key);
    if (list) list.push(message);
    else reusableByContent.set(key, [message]);
  }

  return nextMessages.map((message, index) => {
    const existing = existingById.get(message.id);
    if (existing) {
      return { ...message, timestamp: existing.timestamp };
    }

    const reusable = reusableByContent.get(messageContentKey(message));
    const matched = reusable?.shift();
    if (matched) {
      return { ...message, timestamp: matched.timestamp };
    }

    return {
      ...message,
      timestamp: normalizeMessageTimestamp(message.timestamp, index),
    };
  });
}

function messageContentKey(message: Pick<ChatMessage, "role" | "content">) {
  return `${message.role}\u0000${message.content}`;
}

function normalizeMessageTimestamp(timestamp: number, index: number) {
  return Number.isFinite(timestamp) && timestamp > 0
    ? timestamp
    : Date.now() + index;
}

function runtimeEventMatchesActiveSession(
  meta: { session_id?: string | null } | null | undefined,
  activeSessionId: string | null,
) {
  if (!meta?.session_id) return true;
  return meta.session_id === activeSessionId;
}

function runtimeTokenEventKey(
  meta: RuntimeEventMeta | null | undefined,
): string | null {
  if (meta?.sequence == null) return null;
  return `${meta.session_id ?? ""}\u0000${meta.task_id ?? ""}\u0000${meta.sequence}`;
}

function cachedScaffoldSnapshot(
  scaffolds: ScaffoldPanelData[],
  messages: ChatMessage[],
  previous: ContextSnapshot | null,
): ContextSnapshot {
  return {
    episode: previous?.episode ?? 0,
    scaffolds,
    history: previous?.history ?? [],
    active: previous?.active ?? null,
    usage: previous?.usage,
    provider: previous?.provider,
    messages,
  };
}

function persistSnapshotCache(sessionId: string, snap: ContextSnapshot): void {
  if (snap.messages && snap.messages.length > 0) {
    writeLocalMessageCache(sessionId, snap.messages);
    void setCachedMessages(sessionId, snap.messages).catch(() => {});
  }
  void setCachedScaffolds(sessionId, snap.scaffolds ?? []).catch(() => {});
}

function nearestSnapshotForMessageOrdinal(
  snapshots: RewindSnapshotMeta[],
  messageOrdinal: number,
): string | number | null {
  if (snapshots.length === 0) return null;
  const sorted = snapshots
    .slice()
    .sort((a, b) => a.message_cycle - b.message_cycle || a.index - b.index);
  let candidate = sorted[0];
  for (const snapshot of sorted) {
    if (snapshot.message_cycle > messageOrdinal) break;
    candidate = snapshot;
  }
  return candidate.id || candidate.index;
}

function toolCallAnchorKey(sessionId: string, taskId: string | null | undefined) {
  return `${sessionId}\u0000${taskId ?? "pending"}`;
}

function rememberToolCallAnchor(
  anchors: Map<string, ToolCallAnchor>,
  sessionId: string,
  taskId: string | null | undefined,
  anchor: ToolCallAnchor,
): void {
  anchors.set(toolCallAnchorKey(sessionId, taskId), anchor);
}

function lookupToolCallAnchor(
  anchors: Map<string, ToolCallAnchor>,
  sessionId: string | null | undefined,
  taskId: string | null | undefined,
): ToolCallAnchor | null {
  if (!sessionId) return null;
  if (taskId) {
    const taskAnchor = anchors.get(toolCallAnchorKey(sessionId, taskId));
    if (taskAnchor) return taskAnchor;
  }
  return anchors.get(toolCallAnchorKey(sessionId, null)) ?? null;
}

function forgetToolCallAnchor(
  anchors: Map<string, ToolCallAnchor>,
  sessionId: string,
  taskId: string | null | undefined,
): void {
  anchors.delete(toolCallAnchorKey(sessionId, taskId));
}

function resolveToolEventAnchor(
  anchors: Map<string, ToolCallAnchor>,
  sessionId: string | null | undefined,
  taskId: string | null | undefined,
  phase: ToolEvent["phase"],
  activeSessionId: string | null,
  activeMessages: ChatMessage[],
  optimisticMessages: OptimisticUserMessage[],
): ToolCallAnchor | null {
  if (!sessionId) return null;

  const existing = lookupToolCallAnchor(anchors, sessionId, taskId);
  if (phase !== "start") return existing;

  const improved = improveToolCallAnchor(
    sessionId,
    activeSessionId,
    activeMessages,
    optimisticMessages,
    existing,
  );
  if (taskId) rememberToolCallAnchor(anchors, sessionId, taskId, improved);
  return improved;
}

function improveToolCallAnchor(
  sessionId: string,
  activeSessionId: string | null,
  activeMessages: ChatMessage[],
  optimisticMessages: OptimisticUserMessage[],
  fallback: ToolCallAnchor | null,
): ToolCallAnchor {
  const visualMessages =
    sessionId === activeSessionId
      ? [
          ...activeMessages,
          ...pruneResolvedOptimisticMessages(activeMessages, optimisticMessages),
        ]
      : readLocalMessageCache(sessionId) ?? [];

  const visualCount = visualMessages.length;
  const fallbackCount = fallback?.messageCount ?? 0;
  const messageCount = Math.max(visualCount, fallbackCount);
  const visualTail = visualMessages[visualCount - 1];
  return {
    messageId:
      visualTail && visualCount >= fallbackCount
        ? visualTail.id
        : fallback?.messageId ?? null,
    messageCount,
  };
}

function buildChatStream(
  messages: ChatMessageItem[],
  toolCalls: ToolCallChip[],
): ChatStreamItem[] {
  if (toolCalls.length === 0) return messages;

  const buckets = new Map<number, ToolCallChip[]>();
  for (const call of toolCalls) {
    const anchorIndex = resolveToolCallAnchorIndex(call, messages);
    const list = buckets.get(anchorIndex);
    if (list) list.push(call);
    else buckets.set(anchorIndex, [call]);
  }

  const out: ChatStreamItem[] = [];
  const pushBucket = (index: number) => {
    const list = buckets.get(index);
    if (!list) return;
    out.push(...list.slice().sort(compareToolCalls));
  };

  pushBucket(0);
  messages.forEach((message, index) => {
    out.push(message);
    pushBucket(index + 1);
  });
  return out;
}

function resolveToolCallAnchorIndex(
  call: ToolCallChip,
  messages: ChatMessageItem[],
) {
  if (messages.length === 0) return 0;

  if (call.anchorMessageId) {
    const messageIndex = messages.findIndex(
      (message) => message.id === call.anchorMessageId,
    );
    if (messageIndex >= 0) return messageIndex + 1;
  }

  if (
    typeof call.anchorMessageCount === "number" &&
    Number.isFinite(call.anchorMessageCount)
  ) {
    return clamp(Math.trunc(call.anchorMessageCount), 0, messages.length);
  }

  if (Number.isFinite(call.timestamp)) {
    const timestampIndex = messages.findIndex(
      (message) => message.timestamp > call.timestamp,
    );
    if (timestampIndex < 0) return messages.length;
    // Old cached tool rows predate turn anchors. If restored messages
    // all receive fresh timestamps, every old tool row appears "before"
    // the transcript. Keep them under the first user turn instead of
    // floating at the top.
    if (timestampIndex === 0 && messages[0]?.role === "user") return 1;
    return timestampIndex;
  }

  return messages[0]?.role === "user" ? 1 : 0;
}

function compareToolCalls(a: ToolCallChip, b: ToolCallChip) {
  const aSequence = typeof a.sequence === "number" ? a.sequence : null;
  const bSequence = typeof b.sequence === "number" ? b.sequence : null;
  if (aSequence != null && bSequence != null && aSequence !== bSequence) {
    return aSequence - bSequence;
  }
  return a.timestamp - b.timestamp;
}

function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, value));
}

// Bootstrap fallback for the default profile: list providers, pick the
// first available model id, persist it back via save_current_profile_bundle
// so the next boot starts with a usable provider. Returns the new
// ActiveProfileResult, or null when nothing actionable was available.
async function ensureProvider(
  active: ActiveProfileResult,
): Promise<ActiveProfileResult | null> {
  let providerId: string | null = null;
  try {
    const list = await listProviders();
    for (const g of list.groups) {
      if (!g.available) continue;
      if (g.models.length > 0) {
        providerId = g.models[0].id;
        break;
      }
    }
    if (!providerId) {
      // No credentialed provider — fall back to ANY model id so the
      // user at least sees something useful in the model chip and can
      // swap from there.
      for (const g of list.groups) {
        if (g.models.length > 0) {
          providerId = g.models[0].id;
          break;
        }
      }
    }
  } catch (e) {
    console.warn("[boot] list_providers failed", e);
    return null;
  }
  if (!providerId) return null;
  try {
    await saveCurrentProfileBundle({
      ...active.bundle,
      provider: providerId,
      profile_id: active.profile_id,
    });
    return await getActiveProfile();
  } catch (e) {
    console.warn("[boot] save_current_profile_bundle failed", e);
    return null;
  }
}

// Fold a tool_event into the existing chip list. start = append running
// chip; end/error = mutate the most recent matching running chip (so
// concurrent calls of the same tool stay distinct in append order). If
// no match is found (event arrived without a start, e.g. on reconnect),
// append a terminal chip rather than dropping it.
function mergeToolEvent(
  prev: ToolCallChip[],
  ev: ToolEvent,
  anchor?: ToolCallAnchor | null,
): ToolCallChip[] {
  if (ev.phase === "start") {
    return [
      ...prev,
      {
        kind: "tool_call",
        id: crypto.randomUUID(),
        name: ev.name,
        params: ev.params,
        status: "running",
        timestamp: Date.now(),
        anchorMessageId: anchor?.messageId ?? null,
        anchorMessageCount: anchor?.messageCount ?? null,
        sequence: ev.sequence ?? null,
        sessionId: ev.session_id ?? null,
        taskId: ev.task_id ?? null,
      },
    ];
  }

  const next = [...prev];
  for (let i = next.length - 1; i >= 0; i--) {
    const it = next[i];
    if (runningToolCallMatchesEvent(it, ev)) {
      if (ev.phase === "end") {
        next[i] = {
          ...it,
          status: ev.ok ? "done" : "error",
          result: ev.result,
          durationMs: ev.duration_ms,
        };
      } else {
        next[i] = { ...it, status: "error", error: ev.error };
      }
      return next;
    }
  }
  // No matching running chip — append a terminal chip so we don't drop
  // the event entirely.
  if (ev.phase === "end") {
    return [
      ...prev,
      {
        kind: "tool_call",
        id: crypto.randomUUID(),
        name: ev.name,
        params: ev.params,
        status: ev.ok ? "done" : "error",
        result: ev.result,
        durationMs: ev.duration_ms,
        timestamp: Date.now(),
        anchorMessageId: anchor?.messageId ?? null,
        anchorMessageCount: anchor?.messageCount ?? null,
        sequence: ev.sequence ?? null,
        sessionId: ev.session_id ?? null,
        taskId: ev.task_id ?? null,
      },
    ];
  }
  return [
    ...prev,
    {
      kind: "tool_call",
      id: crypto.randomUUID(),
      name: ev.name,
      params: {},
      status: "error",
      error: ev.error,
      timestamp: Date.now(),
      anchorMessageId: anchor?.messageId ?? null,
      anchorMessageCount: anchor?.messageCount ?? null,
      sequence: ev.sequence ?? null,
      sessionId: ev.session_id ?? null,
      taskId: ev.task_id ?? null,
    },
  ];
}

function finalizeRunningToolCalls(
  prev: ToolCallChip[],
  taskId: string | null | undefined,
  status: "ok" | "stopped" | "error",
  error?: string,
): ToolCallChip[] {
  let changed = false;
  const next = prev.map((call) => {
    if (call.status !== "running") return call;
    if (taskId && call.taskId && call.taskId !== taskId) return call;
    changed = true;
    if (status === "error") {
      return {
        ...call,
        status: "error" as const,
        error: error ?? "Turn failed before the tool reported completion.",
      };
    }
    return {
      ...call,
      status: status === "stopped" ? ("error" as const) : ("done" as const),
      error: status === "stopped" ? "Turn stopped before the tool reported completion." : call.error,
    };
  });
  return changed ? next : prev;
}

function runningToolCallMatchesEvent(call: ToolCallChip, ev: ToolEvent) {
  if (call.status !== "running") return false;
  if (call.name !== ev.name) return false;
  if (ev.session_id && call.sessionId && call.sessionId !== ev.session_id) {
    return false;
  }
  if (ev.task_id && call.taskId && call.taskId !== ev.task_id) {
    return false;
  }
  return true;
}

function normalizeReasoningEffort(value: unknown): ReasoningEffort {
  switch (value) {
    case "none":
    case "minimal":
    case "low":
    case "medium":
    case "high":
    case "xhigh":
    case "auto":
      return value;
    default:
      return "auto";
  }
}

function ensureActiveProfileMeta(
  profiles: ProfileMeta[],
  active: ActiveProfileResult,
): ProfileMeta[] {
  const meta: ProfileMeta = {
    id: active.profile_id,
    name: active.bundle.name || active.profile_id,
    provider: active.bundle.provider,
    scaffold_profile_id: active.bundle.scaffold_profile_id ?? null,
    scaffolds: active.bundle.scaffolds,
    created_at: active.bundle.created_at,
    updated_at: active.bundle.updated_at,
  };
  const index = profiles.findIndex((profile) => profile.id === meta.id);
  if (index < 0) return [meta, ...profiles];
  const next = profiles.slice();
  next[index] = { ...next[index], ...meta };
  return next;
}
