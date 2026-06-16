// @ts-nocheck
import { useCallback } from "react";
import type {
  RewindSessionOptions,
  RewindSnapshotMeta,
  SessionMeta,
} from "@/runtime/types/sessions";
import type { SendMode } from "@/runtime/types/chat";
import { normalizeToolCallChips } from "./chat";
import { sessionManager } from "@/stores/session/store/sessionManager";
import {
  activeProfileFromInit,
  effortRequiresReasoningModel,
  ensureActiveProfileMeta,
  forgetRememberedActiveSessionId,
  nearestSnapshotForMessageOrdinal,
  readonlyBranchViewFromSession,
  rememberActiveSessionId,
} from "./session";
import { persistSnapshotCache, snapshotWithScaffolds } from "./scaffolds";
import { resetLocalSessionState } from "./lifecycle";
import { forgetToolCallAnchor } from "./tools";
import { traceWorkspace } from "./trace";
import { logInteraction } from "@/lib/interactionLog";
import type { ReasoningEffort } from "./types";

type Deps = Record<string, any>;

function normalizeSendMode(value: unknown): SendMode {
  return value === "stream" || value === "astream" ? "stream" : "call";
}

export function useSessionNavigationActions(deps: Deps) {
  const {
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
    readonlyBranchViewRef,
    refreshActiveProfile,
    refreshChatFromPactStream,
    runtime,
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
    setReadonlyBranchView,
    setReconciledMessages,
    setSnapshot,
    taskIdRef,
    toolCallAnchorsRef,
    toolCallsRef,
    updateToolCalls,
    backgroundHydrationTimerRef,
  } = deps;

const listRewindSnapshotsAction = useCallback(async () => {
  const activeSessionId = sessionIdRef.current;
  if (activeSessionId && !mountedRef.current) {
    const init = await loadMountedSession(
      activeSessionId,
      navigationEpochRef.current,
    );
    if (sessionIdRef.current === activeSessionId) {
      applyMountedInit(init, {
        reconcile: { preserveExistingOnEmpty: true },
        toolCalls: {
          source: "list-rewind-mount",
          preserveLiveRows: Boolean(init.running),
        },
        runningState: true,
        adoptProfile: false,
      });
    }
  }
  const result = await runtime.sessions.listRewindSnapshots(sessionIdRef.current);
  return result.snapshots;
}, [applyMountedInit, loadMountedSession, runtime]);

const branchFromMessageAction = useCallback(
  async (
    messageOrdinal: number,
    options: {
      messageId?: string;
      mode?: "before" | "at";
      branchKind?: "manual_fork" | "edit_rerun" | "undo" | string;
    } = {},
  ) => {
    const parentSessionId = sessionIdRef.current;
    const branchKind = options.branchKind ?? "manual_fork";
    const branchReason =
      branchKind === "edit_rerun"
        ? `Lens edit rerun branch from message ${messageOrdinal}`
        : branchKind === "undo"
          ? `Lens undo branch from message ${messageOrdinal}`
          : `Lens conversation branch from message ${messageOrdinal}`;
    const forkRef = {
      kind: branchKind,
      reason: branchReason,
      message_ordinal: messageOrdinal,
      message_id: options.messageId ?? null,
      mode: options.mode ?? "at",
    };
    traceWorkspace("branch:request", {
      parentSessionId,
      messageOrdinal,
      messageId: options.messageId ?? null,
      mode: options.mode ?? null,
      branchKind,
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
    const branchSnapshot = snapshotWithScaffolds(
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
    resetLocalSessionState(localSessionResetDeps, {
      sessionId: branchSessionId,
      mounted: false,
      clearActiveTurn: true,
      inFlight: false,
      clearStreaming: true,
      clearPending: true,
      clearOptimisticUserMessages: true,
      clearQueuedAgentContext: true,
    });
    rememberActiveSessionId(branchSessionId);
    setMessages(branchMessages);
    updateToolCalls(branchToolCalls);
    toolCallAnchorsRef.current.clear();
    setSnapshot(branchSnapshot);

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
          branch_kind: "worker",
          fork_ref: forkRef,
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

    const branchReservation = runtime.sessions.reserveBranch({
      branch_session_id: branchSessionId,
      parent_session_id: parentSessionId,
      title: "Branch",
      provider: activeProfile?.bundle.provider ?? "",
      scaffolds: activeProfile?.bundle.scaffolds ?? [],
      branch_kind: "worker",
      fork_ref: forkRef,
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
            clearStreaming();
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
          const resolved = await runtime.sessions.resolveRewindTargetForMessage(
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
        const result = await runtime.sessions.listRewindSnapshots(parentSessionId);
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
            clearStreaming();
            setBootError(null);
          }
          return;
        }
        traceWorkspace("branch:materialize-rewind:start", {
          parentSessionId,
          branchSessionId,
          target,
        });
        const rewind = await runtime.sessions.rewind(target, {
          session_id: parentSessionId,
          fork_session_id: branchSessionId,
          context_only: true,
          reason: branchReason,
        });
        traceWorkspace("branch:materialize-rewind:done", {
          parentSessionId,
          branchSessionId,
          backendSessionId: rewind.session_id,
          messages: rewind.snapshot.messages?.length ?? 0,
        });

        persistSnapshotCache(branchSessionId, rewind.snapshot);
        if (sessionIdRef.current === branchSessionId) {
          mountedRef.current = true;
          setSnapshot(rewind.snapshot);
          setReconciledMessages(rewind.snapshot.messages ?? branchMessages, {
            preserveExistingOnEmpty: true,
          });
          applySnapshotToolCalls(rewind.snapshot, "branch-materialize-rewind");
          setInFlight(false);
          clearStreaming();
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
          clearStreaming();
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
  [
    activeProfile,
    applySnapshotToolCalls,
    clearBackgroundHydrationTimer,
    loadMountedSession,
    localSessionResetDeps,
    runtime,
    setReconciledMessages,
  ],
);

const editMessageAction = useCallback(
  async (messageOrdinal: number, messageId: string, content: string) => {
    const visibleMessages = [
      ...messagesRef.current,
      ...optimisticUserMessagesRef.current,
    ].sort((a, b) => a.timestamp - b.timestamp);
    const explicitIndex = visibleMessages.findIndex((message) => message.id === messageId);
    const ordinalIndex =
      explicitIndex >= 0 ? explicitIndex : Math.max(0, messageOrdinal - 1);
    const target = visibleMessages[ordinalIndex];
    const isLatestUserMessage =
      target?.role === "user" &&
      target.id === messageId &&
      ordinalIndex === visibleMessages.length - 1;
    const canReviseActiveSend =
      inFlightRef.current &&
      isLatestUserMessage &&
      !activeTurnOutputStartedRef.current &&
      !toolCallsRef.current.some((call) => call.taskId === taskIdRef.current);

    traceWorkspace("edit:request", {
      sessionId: sessionIdRef.current,
      messageOrdinal,
      messageId,
      inFlight: inFlightRef.current,
      outputStarted: activeTurnOutputStartedRef.current,
      canReviseActiveSend,
    });

    if (canReviseActiveSend) {
      const stoppedSessionId = sessionIdRef.current;
      const stoppedTaskId = taskIdRef.current;
      try {
        await runtime.chat.stopSend(stoppedSessionId, { discard_started_turn: true });
      } catch (e) {
        console.error("stop_send for edit failed", e);
      }
      if (stoppedSessionId) {
        forgetToolCallAnchor(toolCallAnchorsRef.current, stoppedSessionId, stoppedTaskId);
        forgetToolCallAnchor(toolCallAnchorsRef.current, stoppedSessionId, null);
      }
      taskIdRef.current = null;
      acceptActiveTurnEventsRef.current = false;
      activeTurnOutputStartedRef.current = false;
      setInFlight(false);
      clearStreaming();
        updateToolCalls((prev) =>
        prev.filter((call) => call.taskId !== stoppedTaskId && call.anchorMessageId !== messageId),
      );
      setMessages((prev) => {
        let dropIndex = prev.findIndex((message) => message.id === messageId);
        if (dropIndex < 0) {
          for (let index = prev.length - 1; index >= 0; index -= 1) {
            const message = prev[index]!;
            if (message.role === "user" && message.content === content) {
              dropIndex = index;
              break;
            }
          }
        }
        const next =
          dropIndex >= 0
            ? prev.filter((_, index) => index !== dropIndex)
            : prev;
        messagesRef.current = next;
        return next;
      });
      let droppedOptimistic = false;
      optimisticUserMessagesRef.current = optimisticUserMessagesRef.current.filter(
        (message) => {
          if (message.id === messageId) return false;
          if (
            !droppedOptimistic &&
            message.role === "user" &&
            message.content === content &&
            message.baseMessageCount >= Math.max(0, messageOrdinal - 1)
          ) {
            droppedOptimistic = true;
            return false;
          }
          return true;
        },
      );
      setOptimisticUserMessages(optimisticUserMessagesRef.current);
    } else {
      await branchFromMessageAction(Math.max(0, messageOrdinal - 1), {
        messageId,
        mode: "before",
        branchKind: "edit_rerun",
      });
    }

    window.dispatchEvent(
      new CustomEvent("lens:composer-set-draft", {
        detail: { text: content },
      }),
    );
  },
  [branchFromMessageAction, clearStreaming, runtime],
);

const rewindToAction = useCallback(
  async (
    target: number | string,
    options: Omit<RewindSessionOptions, "session_id"> = {},
  ) => {
    if (inFlightRef.current) {
      throw new Error("Stop the running turn before rewinding this session.");
    }
    const result = await runtime.sessions.rewind(target, {
      ...options,
      session_id: sessionIdRef.current,
    });
    const branchSessionId = result.session_id;

    clearBackgroundHydrationTimer();
    navigationEpochRef.current += 1;
    hydrationPromiseRef.current = null;
    resetLocalSessionState(localSessionResetDeps, {
      sessionId: branchSessionId,
      mounted: true,
      clearActiveTurn: true,
      inFlight: false,
      clearStreaming: true,
      clearPending: true,
      clearOptimisticUserMessages: true,
      clearToolCalls: true,
      clearQueuedAgentContext: true,
    });
    rememberActiveSessionId(branchSessionId);
    toolCallAnchorsRef.current.clear();
    setSnapshot(result.snapshot);
    setReconciledMessages(result.snapshot.messages ?? [], {
      preserveExistingOnEmpty: true,
    });
    applySnapshotToolCalls(result.snapshot, "rewind-session");
    persistSnapshotCache(branchSessionId, result.snapshot);
    runtime.profiles.getActive()
      .then(setActiveProfile)
      .catch(() => {});
    window.dispatchEvent(new CustomEvent("lens:sessions-refresh"));
  },
  [
    applySnapshotToolCalls,
    clearBackgroundHydrationTimer,
    localSessionResetDeps,
    runtime,
    setReconciledMessages,
  ],
);

const newChat = useCallback(async (options?: { projectId?: string | null }) => {
  const outgoingSessionId = sessionIdRef.current;
  logInteraction("chat", "new-chat:requested", {
    from: outgoingSessionId,
    projectId: options?.projectId ?? null,
  });
  window.dispatchEvent(
    new CustomEvent("lens:new-chat-requested", {
      detail: {
        projectId: options?.projectId ?? null,
        outgoingSessionId,
      },
    }),
  );
  // AG-UI chat: mint a REAL session up front (like newProjectSession) so the chat
  // mounts on a session id immediately — no local draft, so no old-UI → new-UI
  // flash from the A/B gate. loadSessionAction is defined below; it's only called
  // here at runtime, so the forward reference in this closure is fine.
  // Mint a REAL session up front (like newProjectSession) so the native chat mounts on a
  // session id immediately and the AG-UI reader can subscribe to its `agui:<id>` channel from
  // the first turn. A local draft (sessionId=null) would race the reader's per-session
  // subscription and could drop the first turn's live stream + completion.
  try {
    let profile = activeProfileRef.current;
    if (!profile) {
      logInteraction("chat", "new-chat:active-profile:fetch", {});
      profile = await runtime.profiles.getActive();
      activeProfileRef.current = profile;
    }
    const epoch = navigationEpochRef.current + 1;
    navigationEpochRef.current = epoch;
    logInteraction("chat", "new-chat:create:start", {
      epoch,
      provider: profile.bundle.provider || null,
      scaffoldCount: profile.bundle.scaffolds?.length ?? 0,
      projectId: options?.projectId ?? null,
    });
    const created = await runtime.sessions.create(
      profile.bundle.provider,
      profile.bundle.scaffolds ?? [],
      epoch,
      navigationClientIdRef.current,
      options?.projectId ?? null,
    );
    logInteraction("chat", "new-chat:create:done", {
      sessionId: created.session_id ?? null,
      provider: created.provider || null,
      scaffoldCount: created.scaffolds?.length ?? 0,
      profileId: created.profile_id ?? null,
    });
    if (created.session_id) {
      window.dispatchEvent(
        new CustomEvent("lens:new-chat-created", {
          detail: {
            sessionId: created.session_id,
            outgoingSessionId,
          },
        }),
      );
      logInteraction("chat", "new-chat:load:start", {
        sessionId: created.session_id,
      });
      await loadSessionAction(created.session_id);
      logInteraction("chat", "new-chat:load:done", {
        sessionId: created.session_id,
      });
    }
  } catch (error) {
    logInteraction("chat", "new-chat:FAILED", {
      error: String(error),
      from: outgoingSessionId,
    });
    throw error;
  }
}, [runtime]);

const loadSessionAction = useCallback(async (id: string) => {
  logInteraction("session", "switch:request", {
    to: id,
    from: sessionIdRef.current,
  });
  if (
    sessionIdRef.current === id &&
    (mountedRef.current ||
      inFlightRef.current ||
      messagesRef.current.length > 0 ||
      toolCallsRef.current.length > 0)
  ) {
    logInteraction("session", "switch:reuse-active", { id });
    traceWorkspace("load-session:reuse-active", {
      sessionId: id,
      mounted: mountedRef.current,
      inFlight: inFlightRef.current,
      messages: messagesRef.current.length,
      toolCalls: toolCallsRef.current.length,
    });
    return;
  }
  clearBackgroundHydrationTimer();
  const epoch = navigationEpochRef.current + 1;
  navigationEpochRef.current = epoch;
  partialChatHydrationSessionRef.current = null;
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
          // `refreshChatFromPactStream` already loaded the authoritative messages + tool calls
          // from PACT for this session (it is awaited before this runs). This background mount is
          // only for the agent + running state — do NOT re-apply the agent snapshot's messages or
          // tools: that snapshot trails PACT by a turn (drops the final assistant message, bug 1)
          // and carries no tool history (clears the PACT-hydrated tool rows on switch-and-return,
          // bug 2). Matches the boot path (`reconcile: false, toolCalls: false`).
          applyMountedInit(init, {
            reconcile: false,
            toolCalls: false,
            runningState: true,
          });
          setChatHydrationStatus("idle");
        })
        .catch((e) => {
          console.error("background load_session failed", e);
          if (navigationEpochRef.current === epoch && sessionIdRef.current === id) {
            setChatHydrationStatus("idle");
          }
        });
    }, 0);
  };
  resetLocalSessionState(localSessionResetDeps, {
    clearStreaming: true,
    clearPending: true,
    clearOptimisticUserMessages: true,
    clearToolCalls: true,
    clearViewport: true,
    clearSessionUiState: true,
    clearQueuedAgentContext: true,
    clearActiveTurn: true,
    inFlight: false,
    mounted: false,
    clearBootError: true,
    sessionId: id,
  });
  coldSessionIdsRef.current.delete(id);
  setActiveSessionMeta((prev) => (prev?.id === id ? prev : null));
  rememberActiveSessionId(id);
  let selectedSession: SessionMeta | null = null;
  try {
    const res = await runtime.sessions.list({ fallback: false });
    if (navigationEpochRef.current !== epoch || sessionIdRef.current !== id) {
      return;
    }
    selectedSession = res.sessions.find((session) => session.id === id) ?? null;
    setActiveSessionMeta(selectedSession);
    logInteraction("session", "switch:meta-loaded", {
      id,
      provider: selectedSession?.provider ?? null,
      title: selectedSession?.title ?? null,
      branchKind: selectedSession?.branch_kind ?? null,
      isRunning: selectedSession?.is_running ?? null,
    });
    const view = readonlyBranchViewFromSession(selectedSession);
    readonlyBranchViewRef.current = view;
    setReadonlyBranchView(view);
    traceWorkspace(view ? "branchView:enter" : "branchView:exit", {
      sessionId: id,
      branchKind: selectedSession?.branch_kind ?? null,
      auxiliaryKind: selectedSession?.auxiliary_kind ?? null,
      parentSessionId: selectedSession?.parent_id ?? null,
    });
    if (view) {
      setMessages([]);
      toolCallsRef.current = [];
      updateToolCalls([]);
      setAuxiliaryBubbles([]);
      setChatHydrationStatus("pact");
      try {
        const auxSnapshot = await runtime.chat.getAuxiliaryBranchTranscript(id);
        if (navigationEpochRef.current !== epoch || sessionIdRef.current !== id) {
          return;
        }
        const auxiliaryToolCalls = normalizeToolCallChips(auxSnapshot.tool_calls ?? []);
        setSnapshot(auxSnapshot);
        toolCallsRef.current = auxiliaryToolCalls;
        updateToolCalls(auxiliaryToolCalls);
        setReconciledMessages(auxSnapshot.messages ?? [], {
          preserveExistingOnEmpty: false,
        });
      } catch (error) {
        traceWorkspace("branchView:transcript-failed", {
          sessionId: id,
          error: String(error),
        });
      }
      if (navigationEpochRef.current !== epoch || sessionIdRef.current !== id) {
        return;
      }
      setChatHydrationStatus("idle");
      return;
    }
  } catch (error) {
    traceWorkspace("load-session:meta-refresh-failed", {
      sessionId: id,
      error: String(error),
    });
  }
  setMessages([]);
  setChatHydrationStatus("pact");
  void (async () => {
    await refreshChatFromPactStream(id, "load-session").catch(() => false);
    if (navigationEpochRef.current !== epoch) return;
    if (sessionIdRef.current !== id) return;
    logInteraction("session", "switch:hydrated", { id });
    scheduleBackgroundHydration();
  })();
}, [
  clearBackgroundHydrationTimer,
  applyMountedInit,
  localSessionResetDeps,
  loadMountedSession,
  refreshChatFromPactStream,
  runtime,
]);

const refreshContextAction = useCallback(async () => {
  const activeSessionId = sessionIdRef.current;
  try {
    const next = await runtime.chat.getContext(activeSessionId);
    setSnapshot(next);
    if (activeSessionId) {
      persistSnapshotCache(activeSessionId, next);
    }
    return next;
  } catch (e) {
    setBootError(String(e));
    return null;
  }
}, [runtime]);

const switchProfile = useCallback(async (profileId: string) => {
  clearBackgroundHydrationTimer();
  navigationEpochRef.current += 1;
  const targetSessionId = sessionIdRef.current;
  const init = await runtime.profiles.apply(profileId, targetSessionId);
  applyMountedInit(init, {
    reconcile: { preserveExistingOnEmpty: true },
    toolCalls: { source: "switch-profile" },
    adoptProfile: false,
  });
  const active = await runtime.profiles.getActive();
  setActiveProfile(active);
  activeProfileRef.current = active;
  const nextMode = normalizeSendMode(active.bundle.call_mode);
  setApiMode(nextMode);
  apiModeRef.current = nextMode;
  resetLocalSessionState(localSessionResetDeps, {
    clearActiveTurn: true,
    inFlight: false,
    clearStreaming: true,
    clearToolCalls: true,
    clearViewport: true,
    clearSessionUiState: true,
    clearOptimisticUserMessages: true,
    clearQueuedAgentContext: true,
  });
  // apply_profile rebuilds the agent only if one was already mounted;
  // otherwise it leaves _agent=None. Force a fresh lazy mount on the
  // next send so the new profile actually takes effect.
}, [applyMountedInit, clearBackgroundHydrationTimer, localSessionResetDeps, runtime]);

const setReasoningEffort = useCallback(
  async (effort: ReasoningEffort) => {
    const updates: Record<string, unknown> = { reasoning_effort: effort };
    if (effortRequiresReasoningModel(effort)) {
      updates.reasoning = true;
    }
    const settings = await runtime.agents.updateSettings(updates);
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
    runtime.profiles.getActive()
      .then(setActiveProfile)
      .catch(() => {});
  },
  [runtime],
);

const setModelProvider = useCallback(
  async (provider: string) => {
    // Trace the whole model-change sync: chip → profile → live agent → session slice.
    // ceteris paribus the chip shows the profile's model; a user change must update the
    // profile AND the running agent AND the slice the chip reads, or they diverge.
    logInteraction("chat", "model-change:requested", {
      from: activeProfileRef.current?.bundle.provider ?? null,
      to: provider,
      sessionId: sessionIdRef.current,
    });
    let profile = activeProfileRef.current;
    if (!sessionIdRef.current && draftProfileSyncRef.current) {
      const syncedProfile = await draftProfileSyncRef.current;
      if (syncedProfile) profile = syncedProfile;
    }
    if (!profile) {
      logInteraction("chat", "model-change:skipped", {
        reason: "no-active-profile",
        to: provider,
      });
      return;
    }
    const bundle = profile.bundle;
    const updated = await runtime.profiles.saveCurrentBundle({
      name: bundle.name,
      provider,
      scaffold_profile_id: bundle.scaffold_profile_id,
      instructions: bundle.instructions,
      scaffolds: bundle.scaffolds,
      scaffold_configs: bundle.scaffold_configs,
      call_mode: bundle.call_mode,
      agent_settings: {
        ...bundle.agent_settings,
        reasoning: false,
        reasoning_effort: "auto",
      },
      profile_id: null,
      session_id: sessionIdRef.current,
    });
    logInteraction("chat", "model-change:profile-saved", {
      provider: updated.bundle.provider,
      profileId: updated.profile_id,
      sessionId: sessionIdRef.current,
    });
    setActiveProfile(updated);
    activeProfileRef.current = updated;
    const nextMode = normalizeSendMode(updated.bundle.call_mode);
    setApiMode(nextMode);
    apiModeRef.current = nextMode;
    setProfiles((prev) => ensureActiveProfileMeta(prev, updated));
    mountedRef.current = false;
    // Phase 0 (session-store plan): push the new provider into the LIVE session agent.
    // saveCurrentBundle only persists the profile; the AG-UI send path reuses the cached
    // agent and ignores mountedRef, so without this the chip and the agent diverge.
    // apply_profile reconfigures the running agent in place (no rebuild). Wrapped so a
    // failed apply (e.g. the Phase-6 seam path, task #42) is logged and never aborts the
    // slice sync below — otherwise the chip and the session source-of-truth would diverge.
    if (updated.profile_id) {
      logInteraction("chat", "model-change:apply:start", {
        profileId: updated.profile_id,
        provider: updated.bundle.provider,
        sessionId: sessionIdRef.current,
      });
      try {
        await runtime.profiles.apply(updated.profile_id, sessionIdRef.current);
        logInteraction("chat", "model-change:apply:ok", {
          profileId: updated.profile_id,
          sessionId: sessionIdRef.current,
        });
      } catch (error) {
        logInteraction("chat", "model-change:apply:error", {
          profileId: updated.profile_id,
          sessionId: sessionIdRef.current,
          error: String(error),
        });
      }
    }
    // Phase 2 (session-store plan): write the new profile into the session slice (the
    // source of truth the chip reads). Redundant with the Phase-1 mirror today; explicit
    // for when the provider mirror is removed in Phase 5.
    if (sessionIdRef.current) {
      sessionManager.patch(sessionIdRef.current, {
        profile: updated,
        model: { provider, reasoningEffort: "auto" },
      });
      logInteraction("chat", "model-change:done", {
        provider,
        sessionId: sessionIdRef.current,
      });
    }
  },
  [runtime],
);

const setApiModeAction = useCallback(async (mode: SendMode) => {
  const nextMode = normalizeSendMode(mode);
  setApiMode(nextMode);
  apiModeRef.current = nextMode;
  const profile = activeProfileRef.current;
  if (!profile) return;
  const bundle = profile.bundle;
  try {
    const updated = await runtime.profiles.saveCurrentBundle({
      name: bundle.name,
      provider: bundle.provider,
      scaffold_profile_id: bundle.scaffold_profile_id,
      instructions: bundle.instructions,
      scaffolds: bundle.scaffolds,
      scaffold_configs: bundle.scaffold_configs,
      call_mode: nextMode,
      agent_settings: bundle.agent_settings,
      profile_id: null,
      session_id: sessionIdRef.current,
    });
    setActiveProfile(updated);
    activeProfileRef.current = updated;
    setProfiles((prev) => ensureActiveProfileMeta(prev, updated));
  } catch (e) {
    setBootError(String(e));
    void refreshActiveProfile();
  }
}, [refreshActiveProfile, runtime]);


  // Mint a REAL backend session bound to a project (unlike `newChat`, which
  // stays a local draft until the first send) and load it as current. The
  // session shows up under the project immediately.
  const newProjectSession = useCallback(
    async (projectId: string): Promise<string | null> => {
      let profile = activeProfileRef.current;
      if (!profile) {
        profile = await runtime.profiles.getActive();
        activeProfileRef.current = profile;
      }
      const epoch = navigationEpochRef.current + 1;
      navigationEpochRef.current = epoch;
      const created = await runtime.sessions.create(
        profile.bundle.provider,
        profile.bundle.scaffolds ?? [],
        epoch,
        navigationClientIdRef.current,
        projectId,
      );
      if (!created.session_id) return null;
      await loadSessionAction(created.session_id);
      return created.session_id;
    },
    [loadSessionAction, runtime],
  );

  return {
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
  };
}
