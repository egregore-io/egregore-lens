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
  initAgent,
  injectMessage,
  invokeScaffold as invokeScaffoldIpc,
  listProfiles,
  listProviders,
  listSessions,
  loadSession,
  newSession,
  onSnapshot,
  onToken,
  onToolEvent,
  onTurnComplete,
  saveCurrentProfileBundle,
  sendMessage,
  setCachedMessages,
  stopSend,
  type ActiveProfileResult,
  type ProfileMeta,
  type SendMode,
  type ToolEvent,
} from "@/lib/ipc";
import { useSubscribe } from "@/lib/useSubscribe";
import type {
  ChatMessage,
  ChatStreamItem,
  ContextSnapshot,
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

export interface PendingMessage {
  id: string;
  content: string;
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
  // so chat history interleaves these with messages by timestamp via
  // `stream`. Persists across turns; reset on profile switch.
  toolCalls: ToolCallChip[];
  // Interleaved chat stream (messages + tool calls) sorted by timestamp.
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
  activeProfile: ActiveProfileResult | null;
  profiles: ProfileMeta[];
  // Selected dispatch mode for the Composer's send button. Hoisted here
  // so the docked + floating composers stay in sync without prop-drilling.
  apiMode: SendMode;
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
  inject: (text: string, priority?: "now" | "later") => Promise<void>;
  stop: () => Promise<void>;
  // Mint a fresh blank session. Tears down the current agent on the
  // backend; the next send lazy-mounts a fresh one from the active
  // profile. All local stream state (messages, tool calls, streaming
  // text, queue) is wiped.
  newChat: () => Promise<void>;
  // Switch to an existing session — backend rebuilds the agent from
  // that session's profile + replays history. Wipes local stream
  // state; messages get repopulated from the loaded snapshot.
  loadSession: (sessionId: string) => Promise<void>;
  switchProfile: (profileId: string) => Promise<void>;
  refreshProfiles: () => Promise<void>;
  setApiMode: (mode: SendMode) => void;
  // User → scaffold direction. This is intentionally routed through the
  // workspace provider so the returned snapshot refreshes every scaffold UI.
  invokeScaffold: (
    scaffoldType: string,
    operation: string,
    params?: Record<string, unknown>,
  ) => Promise<unknown>;
}

type WorkspaceContextValue = WorkspaceState & { actions: WorkspaceActions };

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
  const [apiMode, setApiMode] = useState<SendMode>("acall");
  const [streaming, setStreaming] = useState("");
  const [pending, setPending] = useState<PendingMessage[]>([]);
  const [toolCalls, setToolCalls] = useState<ToolCallChip[]>([]);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const taskIdRef = useRef<string | null>(null);
  // The agent is mounted lazily — apply_profile only stamps the active
  // profile id; the actual LensAgent is bound on first init_agent call.
  // This ref tracks whether we've issued that call yet so dispatch can
  // do it on demand. init_agent is idempotent so this is just a fast
  // path to skip the round-trip on subsequent sends.
  const mountedRef = useRef(false);

  const refreshProfiles = useCallback(async () => {
    try {
      const list = await listProfiles();
      setProfiles(list.profiles);
      const active = await getActiveProfile();
      setActiveProfile(active);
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
        const init = await applyProfile(active.profile_id);
        if (cancelled) return;
        setSnapshot(init.snapshot);
        setMessages(init.snapshot.messages ?? []);

        if (!active.bundle.provider) {
          const fixed = await ensureProvider(active);
          if (cancelled) return;
          if (fixed) active = fixed;
        }

        setActiveProfile(active);
        mountedRef.current = init.agent_id !== "";
        setReady(true);
        const list = await listProfiles();
        if (!cancelled) setProfiles(list.profiles);
      } catch (e) {
        if (!cancelled) setBootError(String(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Mid-turn snapshot pushes (after each tool call) keep scaffold panels
  // and chat in sync with the agent's live workspace.
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    onSnapshot((snap) => {
      setSnapshot(snap);
      if (snap.messages) setMessages(snap.messages);
    }).then((u) => {
      unlisten = u;
    });
    return () => unlisten?.();
  }, []);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    onTurnComplete((payload) => {
      if (payload.task_id !== taskIdRef.current) return;
      taskIdRef.current = null;
      setInFlight(false);
      setStreaming("");
      if (payload.snapshot) {
        setSnapshot(payload.snapshot);
        if (payload.snapshot.messages) setMessages(payload.snapshot.messages);
      }
    }).then((u) => {
      unlisten = u;
    });
    return () => unlisten?.();
  }, []);

  // Live token stream — appended into `streaming` for ChatHistory to
  // render as an in-progress assistant turn. Wiped at turn_complete; the
  // final message arrives via the post-turn snapshot.
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    onToken((delta) => {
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
      setToolCalls((prev) => mergeToolEvent(prev, ev));
    }).then((u) => {
      unlisten = u;
    });
    return () => unlisten?.();
  }, []);

  // Profile mutations from any window/path push refresh signals; refetch
  // so the active-profile pill stays correct without polling.
  useSubscribe("profiles_changed", refreshProfiles);
  useSubscribe("agent_settings_changed", refreshProfiles);

  // On boot, find the currently-bound session id (lens marks one as
  // `is_current`). Sets the cache key so the very first messages
  // change after boot writes to the right entry.
  useEffect(() => {
    let cancelled = false;
    listSessions()
      .then((res) => {
        if (cancelled) return;
        const cur = res.sessions.find((s) => s.is_current);
        if (cur) setSessionId(cur.id);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  // Sessions table changes (rename, delete, new save, new_session) —
  // refresh which one is `is_current` so sessionId stays right after
  // a save mints a fresh id mid-conversation.
  useSubscribe("sessions_changed", () => {
    listSessions()
      .then((res) => {
        const cur = res.sessions.find((s) => s.is_current);
        if (cur) setSessionId(cur.id);
      })
      .catch(() => {});
  });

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
      setInFlight(true);
      setStreaming("");
      try {
        if (!mountedRef.current) {
          if (sessionId) {
            // User picked a session via the rail; hydrate the agent
            // from saved history before sending. Reconcile the
            // canonical snapshot so any stale cache delta gets fixed.
            const init = await loadSession(sessionId);
            mountedRef.current = init.agent_id !== "";
            setSnapshot(init.snapshot);
            if (init.snapshot.messages) setMessages(init.snapshot.messages);
            // load_session may have swapped the active profile to
            // match the session's saved profile_id — refresh.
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
            );
            mountedRef.current = true;
            setSnapshot(init.snapshot);
            if (init.snapshot.messages) setMessages(init.snapshot.messages);
          } else {
            throw new Error("No active profile or session to mount.");
          }
        }
        const result = await sendMessage(text, mode ?? apiMode);
        taskIdRef.current = result.task_id;
      } catch (e) {
        console.error("send_message failed", e);
        setInFlight(false);
        setStreaming("");
        setBootError(String(e));
      }
    },
    [apiMode, activeProfile, sessionId],
  );

  const send = useCallback(
    async (text: string, mode?: SendMode) => {
      if (inFlight) {
        // Frontend queue — drains one-at-a-time when turn_complete clears
        // inFlight. We do NOT call inject_message here; injection only
        // makes sense mid tool-loop and is exposed as `actions.sendNow`.
        setPending((prev) => [
          ...prev,
          { id: crypto.randomUUID(), content: text },
        ]);
        return;
      }
      await dispatch(text, mode);
    },
    [inFlight, dispatch],
  );

  const sendNow = useCallback(async (text: string) => {
    if (!taskIdRef.current) return;
    try {
      await injectMessage(text, "now");
    } catch (e) {
      console.error("inject_message(now) failed", e);
    }
  }, []);

  const removeQueued = useCallback((id: string) => {
    setPending((prev) => prev.filter((m) => m.id !== id));
  }, []);

  const clearQueued = useCallback(() => {
    setPending([]);
  }, []);

  // Drain the pending queue when a turn finishes. Each item starts as a
  // fresh turn — same dispatch path as a manual send.
  useEffect(() => {
    if (inFlight) return;
    if (pending.length === 0) return;
    const [head, ...rest] = pending;
    setPending(rest);
    void dispatch(head.content);
  }, [inFlight, pending, dispatch]);

  const inject = useCallback(
    async (text: string, priority: "now" | "later" = "later") => {
      await injectMessage(text, priority);
    },
    [],
  );

  const stop = useCallback(async () => {
    try {
      await stopSend();
    } catch (e) {
      console.error("stop_send failed", e);
    }
    // Defensive: don't trust turn_complete alone — if the backend drops
    // the event we'd be stuck inFlight forever. Clear locally too. The
    // task_id check on incoming turn_complete events guards against any
    // late "ok" arriving for a stopped task.
    taskIdRef.current = null;
    setInFlight(false);
    setStreaming("");
  }, []);

  const invokeScaffoldAction = useCallback(
    async (
      scaffoldType: string,
      operation: string,
      params: Record<string, unknown> = {},
    ) => {
      if (!mountedRef.current) {
        if (sessionId) {
          const init = await loadSession(sessionId);
          mountedRef.current = init.agent_id !== "";
          setSnapshot(init.snapshot);
          if (init.snapshot.messages) setMessages(init.snapshot.messages);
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
          );
          mountedRef.current = true;
          setSnapshot(init.snapshot);
          if (init.snapshot.messages) setMessages(init.snapshot.messages);
        } else {
          throw new Error("No active profile or session to mount.");
        }
      }

      const result = await invokeScaffoldIpc(scaffoldType, operation, params);
      setSnapshot(result.snapshot);
      if (result.snapshot.messages) setMessages(result.snapshot.messages);
      return result.result;
    },
    [activeProfile, sessionId],
  );

  const newChat = useCallback(async () => {
    if (!activeProfile) return;
    // Clear sessionId first so the cache-persist effect doesn't write
    // the empty reset over the outgoing session's cache. The
    // sessions_changed subscription picks up the new minted id.
    setSessionId(null);
    try {
      await newSession(
        activeProfile.bundle.provider,
        activeProfile.bundle.scaffolds,
      );
    } catch (e) {
      console.error("new_session failed", e);
      setBootError(String(e));
      return;
    }
    // Reset all stream + transient state. The backend has torn down
    // the agent; first send will lazy-mount a fresh one.
    setMessages([]);
    setToolCalls([]);
    setStreaming("");
    setPending([]);
    setSnapshot(null);
    taskIdRef.current = null;
    setInFlight(false);
    mountedRef.current = false;
    setBootError(null);
  }, [activeProfile]);

  const loadSessionAction = useCallback(async (id: string) => {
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
    setStreaming("");
    setPending([]);
    setToolCalls([]);
    taskIdRef.current = null;
    setInFlight(false);
    mountedRef.current = false;
    setBootError(null);
    setSessionId(id);
    setMessages(localHasContent ? local : []);

    // Cache-miss fallback. localStorage was empty or only has `[]` —
    // try the file cache (written by the backend after every save).
    // If that's also empty, fire a background load_session to
    // materialize the transcript. UI stays responsive throughout;
    // setMessages updates when the backend returns. After that one
    // hit the cache is primed and every subsequent click is instant.
    if (!localHasContent) {
      getCachedMessages(id)
        .then((cached) => {
          if (cached.messages && cached.messages.length > 0) {
            setMessages(cached.messages);
            return;
          }
          loadSession(id)
            .then((init) => {
              if (init.snapshot.messages) {
                setMessages(init.snapshot.messages);
              }
              setSnapshot(init.snapshot);
              mountedRef.current = init.agent_id !== "";
              getActiveProfile()
                .then(setActiveProfile)
                .catch(() => {});
            })
            .catch((e) => {
              console.error("background load_session failed", e);
            });
        })
        .catch(() => {});
    }
  }, []);

  const switchProfile = useCallback(async (profileId: string) => {
    const init = await applyProfile(profileId);
    setSnapshot(init.snapshot);
    setMessages(init.snapshot.messages ?? []);
    const active = await getActiveProfile();
    setActiveProfile(active);
    taskIdRef.current = null;
    setInFlight(false);
    setStreaming("");
    setToolCalls([]);
    // apply_profile rebuilds the agent only if one was already mounted;
    // otherwise it leaves _agent=None. Force a fresh lazy mount on the
    // next send so the new profile actually takes effect.
    mountedRef.current = init.agent_id !== "";
  }, []);

  const stream = useMemo<ChatStreamItem[]>(() => {
    const messageItems: ChatStreamItem[] = messages.map((m) => ({
      ...m,
      kind: "message",
    }));
    const merged: ChatStreamItem[] = [...messageItems, ...toolCalls];
    merged.sort((a, b) => a.timestamp - b.timestamp);
    return merged;
  }, [messages, toolCalls]);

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
      activeProfile,
      profiles,
      apiMode,
      actions: {
        send,
        sendNow,
        removeQueued,
        clearQueued,
        inject,
        stop,
        newChat,
        loadSession: loadSessionAction,
        switchProfile,
        refreshProfiles,
        setApiMode,
        invokeScaffold: invokeScaffoldAction,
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
      activeProfile,
      profiles,
      apiMode,
      send,
      sendNow,
      removeQueued,
      clearQueued,
      inject,
      stop,
      newChat,
      loadSessionAction,
      switchProfile,
      refreshProfiles,
      invokeScaffoldAction,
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
function mergeToolEvent(prev: ToolCallChip[], ev: ToolEvent): ToolCallChip[] {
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
      },
    ];
  }

  const next = [...prev];
  for (let i = next.length - 1; i >= 0; i--) {
    const it = next[i];
    if (it.name === ev.name && it.status === "running") {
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
    },
  ];
}
