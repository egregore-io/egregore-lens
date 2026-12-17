// @ts-nocheck
import { useCallback, useEffect, useRef } from "react";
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
  isSessionNotFoundError,
  nearestSnapshotForMessageOrdinal,
  rememberActiveSessionId,
  removeLocalSessionCaches,
} from "./session";
import { persistSnapshotCache, snapshotWithScaffolds } from "./scaffolds";
import { resetLocalSessionState } from "./lifecycle";
import { forgetToolCallAnchor } from "./tools";
import { traceWorkspace } from "./trace";
import { logInteraction } from "@/lib/interactionLog";
import { toast } from "@/stores/toasts";
import type { ReasoningEffort } from "./types";

type Deps = Record<string, any>;

function normalizeSendMode(value: unknown): SendMode {
  return value === "stream" || value === "astream" ? "stream" : "call";
}

function profileSwitchErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error);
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
    refreshActiveProfile,
    refreshChatFromPactStream,
    readCachedPactChatState,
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
    setReconciledMessages,
    setSnapshot,
    snapshotRef,
    taskIdRef,
    toolCallAnchorsRef,
    toolCallsRef,
    updateToolCalls,
    backgroundHydrationTimerRef,
  } = deps;

  const pendingRafIdsRef = useRef<Set<number>>(new Set());
  const missingSessionIdsRef = useRef<Set<string>>(new Set());
  const unmountedRef = useRef(false);

  const scheduleAnimationFrame = useCallback((fn: () => void) => {
    if (typeof window.requestAnimationFrame !== "function") {
      if (!unmountedRef.current) fn();
      return;
    }
    let handle = 0;
    handle = window.requestAnimationFrame(() => {
      pendingRafIdsRef.current.delete(handle);
      if (unmountedRef.current) return;
      fn();
    });
    pendingRafIdsRef.current.add(handle);
  }, []);

  useEffect(() => {
    unmountedRef.current = false;
    const pending = pendingRafIdsRef.current;
    return () => {
      unmountedRef.current = true;
      clearBackgroundHydrationTimer();
      for (const id of pending) {
        if (typeof window.cancelAnimationFrame === "function") {
          window.cancelAnimationFrame(id);
        }
      }
      pending.clear();
    };
  }, [clearBackgroundHydrationTimer]);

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

const createBranchFromMessage = useCallback(
  async (
    messageOrdinal: number,
    options: {
      messageId?: string;
      mode?: "before" | "at";
      branchKind?: "manual_fork" | "edit_rerun" | "undo" | string;
      composerInstanceId?: string;
    } = {},
  ) => {
    const parentSessionId = sessionIdRef.current;
    const composerInstanceId =
      typeof options.composerInstanceId === "string" &&
      options.composerInstanceId.length > 0
        ? options.composerInstanceId
        : undefined;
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
    const branchEpoch = navigationEpochRef.current + 1;
    navigationEpochRef.current = branchEpoch;
    hydrationPromiseRef.current = null;
    resetLocalSessionState(localSessionResetDeps, {
      sessionId: branchSessionId,
      mounted: false,
      clearActiveTurn: true,
      inFlight: false,
      clearStreaming: true,
      clearOptimisticUserMessages: true,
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
    const dispatchComposerFocus = () => {
      if (
        navigationEpochRef.current !== branchEpoch ||
        sessionIdRef.current !== branchSessionId
      ) {
        return;
      }
      window.dispatchEvent(
        new CustomEvent("lens:composer-focus", {
          detail: {
            sessionId: branchSessionId,
            targetRequired: true,
            ...(composerInstanceId ? { composerInstanceId } : {}),
          },
        }),
      );
    };
    scheduleAnimationFrame(dispatchComposerFocus);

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
        let resolvedReason: string | null = null;
        if (options.messageId) {
          const resolved = await runtime.sessions.resolveRewindTargetForMessage(
            options.messageId,
            options.mode ?? "at",
            parentSessionId,
          );
          resolvedTarget = resolved.target;
          resolvedBoundaryFound = resolved.target != null;
          resolvedReason =
            typeof resolved.reason === "string" ? resolved.reason : null;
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
        let target: number | string | null = null;
        if (options.messageId) {
          target = resolvedBoundaryFound ? resolvedTarget : null;
        } else {
          const result = await runtime.sessions.listRewindSnapshots(parentSessionId);
          snapshots = result.snapshots;
          traceWorkspace("branch:materialize-snapshots", {
            parentSessionId,
            branchSessionId,
            snapshotCount: snapshots.length,
            messageOrdinal,
          });
          target = nearestSnapshotForMessageOrdinal(snapshots, messageOrdinal);
        }
        if (target == null) {
          traceWorkspace("branch:materialize-no-target", {
            parentSessionId,
            branchSessionId,
            snapshotCount: snapshots.length,
            messageOrdinal,
            messageId: options.messageId ?? null,
            reason: resolvedReason,
          });
          if (options.messageId) {
            toast({
              kind: "error",
              message: resolvedReason
                ? `No rewind target is available for this turn yet: ${resolvedReason}`
                : "No rewind target is available for this turn yet.",
            });
          }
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
    return { branchSessionId, branchEpoch };
  },
  [
    activeProfile,
    applySnapshotToolCalls,
    clearBackgroundHydrationTimer,
    loadMountedSession,
    localSessionResetDeps,
    runtime,
    scheduleAnimationFrame,
    setReconciledMessages,
  ],
);

const branchFromMessageAction = useCallback(
  async (
    messageOrdinal: number,
    options: {
      messageId?: string;
      mode?: "before" | "at";
      branchKind?: "manual_fork" | "edit_rerun" | "undo" | string;
      composerInstanceId?: string;
    } = {},
  ) => {
    await createBranchFromMessage(messageOrdinal, options);
  },
  [createBranchFromMessage],
);

const editMessageAction = useCallback(
  async (
    messageOrdinal: number,
    messageId: string,
    content: string,
    options: {
      composerInstanceId?: string;
    } = {},
  ) => {
    const originSessionId = sessionIdRef.current;
    const originNavEpoch = navigationEpochRef.current;
    const originTaskId = taskIdRef.current;
    const originComposerInstanceId =
      typeof options?.composerInstanceId === "string" &&
      options.composerInstanceId.length > 0
        ? options.composerInstanceId
        : undefined;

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
      !toolCallsRef.current.some((call) => call.taskId === originTaskId);

    traceWorkspace("edit:request", {
      sessionId: originSessionId,
      messageOrdinal,
      messageId,
      inFlight: inFlightRef.current,
      outputStarted: activeTurnOutputStartedRef.current,
      canReviseActiveSend,
    });

    let targetSessionId: string | null = null;
    let targetNavEpoch = originNavEpoch;

    if (canReviseActiveSend) {
      try {
        await runtime.chat.stopSend(originSessionId, { discard_started_turn: true });
      } catch (e) {
        console.error("stop_send for edit failed", e);
      }
      if (originSessionId && originTaskId) {
        forgetToolCallAnchor(toolCallAnchorsRef.current, originSessionId, originTaskId);
      }
      // Revalidate the originating session, navigation epoch, and target turn
      // before touching any live state or dispatching composer events.
      const currentVisibleMessages = [
        ...messagesRef.current,
        ...optimisticUserMessagesRef.current,
      ].sort((a, b) => a.timestamp - b.timestamp);
      const currentMessageIndex = currentVisibleMessages.findIndex(
        (message) => message.id === messageId,
      );
      const targetStillLatestUserTurn =
        currentMessageIndex >= 0 &&
        currentMessageIndex === currentVisibleMessages.length - 1 &&
        currentVisibleMessages[currentMessageIndex]?.role === "user";
      const taskSuperseded =
        taskIdRef.current !== null && taskIdRef.current !== originTaskId;
      if (
        sessionIdRef.current !== originSessionId ||
        navigationEpochRef.current !== originNavEpoch ||
        !targetStillLatestUserTurn ||
        taskSuperseded
      ) {
        traceWorkspace("edit:aborted-stale", {
          originSessionId,
          currentSessionId: sessionIdRef.current,
          originNavEpoch,
          currentNavEpoch: navigationEpochRef.current,
          originTaskId,
          currentTaskId: taskIdRef.current,
          messageId,
          targetStillLatestUserTurn,
        });
        return;
      }

      if (originSessionId) {
        forgetToolCallAnchor(toolCallAnchorsRef.current, originSessionId, originTaskId);
        forgetToolCallAnchor(toolCallAnchorsRef.current, originSessionId, null);
      }
      taskIdRef.current = null;
      acceptActiveTurnEventsRef.current = false;
      activeTurnOutputStartedRef.current = false;
      setInFlight(false);
      clearStreaming();
      updateToolCalls((prev) =>
        prev.filter((call) => call.taskId !== originTaskId && call.anchorMessageId !== messageId),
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
      targetSessionId = originSessionId;
      targetNavEpoch = originNavEpoch;
    } else {
      const branch = await createBranchFromMessage(Math.max(0, messageOrdinal - 1), {
        messageId,
        mode: "before",
        branchKind: "edit_rerun",
        ...(originComposerInstanceId
          ? { composerInstanceId: originComposerInstanceId }
          : {}),
      });
      targetSessionId = branch.branchSessionId;
      targetNavEpoch = branch.branchEpoch;
    }

    const dispatchComposerDraft = () => {
      if (
        navigationEpochRef.current !== targetNavEpoch ||
        sessionIdRef.current !== targetSessionId
      ) {
        return;
      }
      if (!targetSessionId && !originComposerInstanceId) {
        return;
      }
      window.dispatchEvent(
        new CustomEvent("lens:composer-set-draft", {
          detail: {
            text: content,
            targetRequired: true,
            ...(targetSessionId ? { sessionId: targetSessionId } : {}),
            ...(originComposerInstanceId
              ? { composerInstanceId: originComposerInstanceId }
              : {}),
          },
        }),
      );
    };
    if (canReviseActiveSend) {
      dispatchComposerDraft();
    } else {
      scheduleAnimationFrame(dispatchComposerDraft);
    }
  },
  [clearStreaming, createBranchFromMessage, runtime, scheduleAnimationFrame],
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
      clearOptimisticUserMessages: true,
      clearToolCalls: true,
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

const newChat = useCallback((options?: { projectId?: string | null }) => {
  const outgoingSessionId = sessionIdRef.current;
  // Capture the active profile BEFORE the reset flips currentSessionId to the draft.
  // On a cold boot the boot resolution can land on the restored session's slice
  // (never the draft), so the draft profile is null → the chip shows ◆ — after New
  // chat (FE-PROF-STATUS-1). Seeding the draft from this fixes it. Data-only.
  const activeProfileForDraft = activeProfileRef.current;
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
  // Store the project association so the first send can attach it.
  pendingDraftProjectIdRef.current = options?.projectId ?? null;
  clearBackgroundHydrationTimer();
  navigationEpochRef.current += 1;
  // Reset all local chat state to the draft slot (currentSessionId = null).
  // The AG-UI subscription effect will unsubscribe from the old session
  // automatically (sessionId dep changes → cleanup runs).
  // Session is minted lazily on the first send (see dispatch in useSessionTurnActions).
  resetLocalSessionState(localSessionResetDeps, {
    clearStreaming: true,
    clearOptimisticUserMessages: true,
    clearToolCalls: true,
    clearViewport: true,
    clearSessionUiState: true,
    clearActiveTurn: true,
    inFlight: false,
    mounted: false,
    clearBootError: true,
    sessionId: null,
  });
  // A fresh chat ALWAYS shows the current profile's model: drop any draft-slot
  // model override so a prior draft deviation never leaks into the new chat (a
  // deviation on a real (sent) chat lives on its own slice), and SEED the draft's
  // profile from the active profile so the chip/composer/status show it instead of
  // ◆ — on a cold boot. Data-only: no activeProfile selector/global change → no mint.
  sessionManager.patch("__draft__", { profile: activeProfileForDraft });
  logInteraction("chat", "new-chat:draft-ready", {
    from: outgoingSessionId,
    projectId: options?.projectId ?? null,
  });
}, [
  activeProfileRef,
  clearBackgroundHydrationTimer,
  localSessionResetDeps,
  navigationEpochRef,
  pendingDraftProjectIdRef,
  sessionIdRef,
]);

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
      if (unmountedRef.current) return;
      if (navigationEpochRef.current !== epoch) return;
      if (sessionIdRef.current !== id) return;
      loadMountedSession(id, epoch)
        .then((init) => {
          if (unmountedRef.current) return;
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
          missingSessionIdsRef.current.delete(id);
          rememberActiveSessionId(id);
          setChatHydrationStatus("idle");
        })
        .catch((e) => {
          if (isSessionNotFoundError(e)) {
            missingSessionIdsRef.current.add(id);
            forgetRememberedActiveSessionId(id);
            removeLocalSessionCaches(id);
            coldSessionIdsRef.current.delete(id);
            traceWorkspace("load-session:background-missing", {
              sessionId: id,
            });
            if (navigationEpochRef.current === epoch && sessionIdRef.current === id) {
              setActiveSessionMeta(null);
              resetLocalSessionState(localSessionResetDeps, {
                clearSnapshot: true,
                clearMessages: true,
                clearStreaming: true,
                clearOptimisticUserMessages: true,
                clearToolCalls: true,
                clearViewport: true,
                clearSessionUiState: true,
                clearActiveTurn: true,
                inFlight: false,
                mounted: false,
                clearBootError: true,
                chatHydrationStatus: "idle",
                sessionId: null,
              });
            }
            return;
          }
          console.error("background load_session failed", e);
          if (navigationEpochRef.current === epoch && sessionIdRef.current === id) {
            setChatHydrationStatus("idle");
          }
        });
    }, 0);
  };
  resetLocalSessionState(localSessionResetDeps, {
    clearStreaming: true,
    clearOptimisticUserMessages: true,
    clearToolCalls: true,
    clearViewport: true,
    clearSessionUiState: true,
    clearActiveTurn: true,
    inFlight: false,
    mounted: false,
    clearBootError: true,
    sessionId: id,
  });
  const cachedChat = readCachedPactChatState(id);
  if (cachedChat.rowCount > 0) {
    setMessages(cachedChat.messages);
    updateToolCalls(cachedChat.toolCalls);
    setChatHydrationStatus("idle");
  } else {
    setMessages([]);
    setChatHydrationStatus("pact");
  }
  coldSessionIdsRef.current.delete(id);
  setActiveSessionMeta((prev) => (prev?.id === id ? prev : null));
  let selectedSession: SessionMeta | null = null;
  try {
    const res = await runtime.sessions.list({ fallback: false });
    if (navigationEpochRef.current !== epoch || sessionIdRef.current !== id) {
      return;
    }
    if (Array.isArray(res?.sessions)) {
      selectedSession = res.sessions.find((session) => session.id === id) ?? null;
    }
    if (selectedSession) {
      missingSessionIdsRef.current.delete(id);
      rememberActiveSessionId(id);
    } else if (missingSessionIdsRef.current.has(id)) {
      forgetRememberedActiveSessionId(id);
      removeLocalSessionCaches(id);
      setActiveSessionMeta(null);
      resetLocalSessionState(localSessionResetDeps, {
        clearSnapshot: true,
        clearMessages: true,
        clearStreaming: true,
        clearOptimisticUserMessages: true,
        clearToolCalls: true,
        clearViewport: true,
        clearSessionUiState: true,
        clearActiveTurn: true,
        inFlight: false,
        mounted: false,
        clearBootError: true,
        chatHydrationStatus: "idle",
        sessionId: null,
      });
      traceWorkspace("load-session:missing-cached", { sessionId: id });
      return;
    }
    setActiveSessionMeta(selectedSession);
    logInteraction("session", "switch:meta-loaded", {
      id,
      provider: selectedSession?.provider ?? null,
      title: selectedSession?.title ?? null,
      branchKind: selectedSession?.branch_kind ?? null,
      isRunning: selectedSession?.is_running ?? null,
    });
    traceWorkspace("branchView:exit", {
      sessionId: id,
      branchKind: selectedSession?.branch_kind ?? null,
      auxiliaryKind: selectedSession?.auxiliary_kind ?? null,
      parentSessionId: selectedSession?.parent_id ?? null,
    });
  } catch (error) {
    traceWorkspace("load-session:meta-refresh-failed", {
      sessionId: id,
      error: String(error),
    });
  }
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
  readCachedPactChatState,
  refreshChatFromPactStream,
  runtime,
  setChatHydrationStatus,
  setMessages,
  updateToolCalls,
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
  try {
    const init = await runtime.profiles.apply(profileId, targetSessionId);
    applyMountedInit(init, {
      reconcile: { preserveExistingOnEmpty: true },
      toolCalls: { source: "switch-profile" },
      adoptProfile: false,
    });
    const active = await runtime.profiles.getActive();
    setActiveProfile(active);
    activeProfileRef.current = active;
    // The model is the profile's provider (single source of truth), so switching the
    // profile above already changes the model — there is no override to clear.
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
    });
    // apply_profile rebuilds the agent only if one was already mounted;
    // otherwise it leaves _agent=None. Force a fresh lazy mount on the
    // next send so the new profile actually takes effect.
  } catch (error) {
    const message = `Profile switch failed: ${profileSwitchErrorMessage(error)}`;
    logInteraction("profile", "switch:error", {
      profileId,
      sessionId: targetSessionId,
      error: message,
    });
    setBootError(message);
    toast({ kind: "error", message });
    void Promise.resolve(refreshActiveProfile()).catch((refreshError) => {
      logInteraction("profile", "switch:refresh:error", {
        profileId,
        sessionId: targetSessionId,
        error: String(refreshError),
      });
    });
    throw error;
  }
}, [
  applyMountedInit,
  clearBackgroundHydrationTimer,
  localSessionResetDeps,
  refreshActiveProfile,
  runtime,
  setBootError,
]);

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
    const sid = sessionIdRef.current;
    const base = activeProfileRef.current;
    logInteraction("chat", "model-change:requested", {
      from: base?.bundle.provider ?? null,
      to: provider,
      sessionId: sid,
    });
    // Single source of truth = the slice's profile. A mid-run model change forks a
    // SESSION-SPECIFIC profile (the active profile carrying this provider) onto the
    // slice — no separate model override, no `??` fallback. A fresh chat keeps the
    // plain active profile, so it always shows the profile's model. The saved profile
    // is NEVER mutated. "__draft__" mirrors DRAFT_KEY so a pre-session change shows too.
    if (base) {
      sessionManager.patch(sid ?? "__draft__", {
        profile: { ...base, bundle: { ...base.bundle, provider } },
      });
    }
    // Push the model into the RUNNING session agent so it takes effect now (no
    // rebuild). No-op when no agent is mounted yet — a fresh chat mints from the
    // create() provider. Wrapped so "no live agent" never aborts the cache write.
    try {
      await runtime.agents.updateSettings({ provider });
      logInteraction("chat", "model-change:applied", { provider, sessionId: sid });
    } catch (error) {
      logInteraction("chat", "model-change:apply:skipped", {
        provider,
        sessionId: sid,
        error: String(error),
      });
    }
    logInteraction("chat", "model-change:done", { provider, sessionId: sid });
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
