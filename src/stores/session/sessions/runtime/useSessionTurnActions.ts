// @ts-nocheck
import { useCallback, useEffect } from "react";
import type { ChatMediaAttachment, SendMode } from "@/runtime/types/chat";
import { pendingUserMessageId } from "./chat";
import { armActiveTurn, loadOrInitSessionForTurn } from "./lifecycle";
import { rememberActiveSessionId } from "./session";
import { forgetToolCallAnchor, rememberToolCallAnchor } from "./tools";
import { traceWorkspace } from "./trace";
import { logInteraction } from "@/lib/interactionLog";
import { logData } from "@/lib/dataLog";
import type {
  OptimisticUserMessage,
  PendingMessage,
  ToolCallAnchor,
} from "./types";

type Deps = Record<string, any>;

export function useSessionTurnActions(deps: Deps) {
  const {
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
    pendingDraftProjectIdRef,
    pendingBranchesRef,
    pendingRef,
    pending,
    runtime,
    sessionIdRef,
    setActiveSessionMeta,
    setBootError,
    setInFlight,
    setPending,
    setReconciledMessages,
    setSessionId,
    setSnapshot,
    setOptimisticUserMessages,
    taskIdRef,
    toolCallAnchorsRef,
  } = deps;

  const addOptimisticUserMessage = useCallback((
    content: string,
    options: { id?: string; timestamp?: number } = {},
  ) => {
    const message: OptimisticUserMessage = {
      id: options.id ?? `optimistic-user-${crypto.randomUUID()}`,
      role: "user",
      content,
      timestamp: options.timestamp ?? Date.now(),
      baseMessageCount: messagesRef.current.length,
    };
    optimisticUserMessagesRef.current = [
      ...optimisticUserMessagesRef.current,
      message,
    ];
    setOptimisticUserMessages(optimisticUserMessagesRef.current);
    return message.id;
  }, []);

  const removeOptimisticUserMessage = useCallback((id: string) => {
    optimisticUserMessagesRef.current = optimisticUserMessagesRef.current.filter(
      (m) => m.id !== id,
    );
    setOptimisticUserMessages(optimisticUserMessagesRef.current);
  }, []);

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
    async (
      text: string,
      mode?: SendMode,
      attachments: ChatMediaAttachment[] = [],
      optimisticOptions: { id?: string; timestamp?: number } = {},
    ) => {
      // RACE GUARD (composer premature-bubble fix): a turn can start natively
      // (stream `running` event, attach-to-live-session hydrate, queue drain)
      // in the window before React commits `inFlight=true`. Closure/state
      // checks upstream see stale `false` and route here, which would paint
      // an optimistic user bubble — and clearStreaming() below would blow
      // away the running turn's live output — while the backend actually
      // queues/steers the text. `acceptActiveTurnEventsRef` is set
      // synchronously at every turn-start (and cleared at every terminal
      // path), so the composite check is race-proof: reroute to the pending
      // queue instead. Coupling invariant: acceptRef=true always accompanies
      // setInFlight(true) in the same tick, so a queued message here is
      // guaranteed a later drain when that turn's inFlight clears.
      if (inFlightRef.current || acceptActiveTurnEventsRef.current) {
        const queued: PendingMessage = {
          id: crypto.randomUUID(),
          content: text,
          attachments,
          timestamp: optimisticOptions.timestamp ?? Date.now(),
        };
        traceWorkspace("send:queued-at-dispatch-gate", {
          sessionId: sessionIdRef.current,
          pendingCount: pendingRef.current.length,
          drainOrigin: Boolean(optimisticOptions.id),
        });
        logData("send", "gate", {
          sessionId: sessionIdRef.current,
          text,
          attachmentCount: attachments.length,
          reason: "turn-active at dispatch entry (pre-render race)",
          queueDepth: pendingRef.current.length + 1,
        }, { corr: sessionIdRef.current ?? undefined });
        setPending((prev: PendingMessage[]) => {
          // Drain-origin re-dispatch goes back to the front to preserve
          // FIFO order; a fresh user submit appends behind existing queue.
          const next = optimisticOptions.id
            ? [queued, ...prev]
            : [...prev, queued];
          pendingRef.current = next;
          return next;
        });
        return;
      }
      let targetSessionId = sessionIdRef.current;
      let turnBaseMessageCount = messagesRef.current.length;
      const turnMode = mode ?? apiMode;
      activeTurnModeRef.current = turnMode;
      traceWorkspace("send:dispatch-start", {
        targetSessionId,
        mounted: mountedRef.current,
        messageCount: turnBaseMessageCount,
        mode: turnMode,
        activeProfile: activeProfile?.profile_id ?? null,
        attachmentCount: attachments.length,
      });
      logInteraction("chat", "send:dispatch:start", {
        targetSessionId,
        mounted: mountedRef.current,
        messageCount: turnBaseMessageCount,
        mode: turnMode,
        activeProfile: activeProfile?.profile_id ?? null,
        textLen: text.length,
        attachmentCount: attachments.length,
      });
      clearBackgroundHydrationTimer();
      clearStreaming();
      partialChatHydrationSessionRef.current = null;
        armActiveTurn(activeTurnStateDeps);
      const optimisticMessageId = addOptimisticUserMessage(
        text,
        optimisticOptions,
      );
      let turnAnchor: ToolCallAnchor = {
        messageId: optimisticMessageId,
        messageCount: turnBaseMessageCount + 1,
      };
      let dispatchProfile = activeProfileRef.current;
      if (targetSessionId) {
        rememberToolCallAnchor(
          toolCallAnchorsRef.current,
          targetSessionId,
          null,
          turnAnchor,
        );
      } else if (draftProfileSyncRef.current) {
        const syncedProfile = await draftProfileSyncRef.current;
        if (syncedProfile) dispatchProfile = syncedProfile;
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
            const wasColdSession = coldSessionIdsRef.current.has(targetSessionId);
            const mountSource = wasColdSession
              ? "send-mount-cold-session"
              : "send-mount-existing-session";
            traceWorkspace(
              wasColdSession
                ? "send:mount-cold-session"
                : "send:mount-existing-session",
              { targetSessionId },
            );
            const init = await loadOrInitSessionForTurn({
              targetSessionId,
              dispatchProfile,
              epoch: navigationEpochRef.current,
              navigationClientId: navigationClientIdRef.current,
              loadMountedSession,
              initAgent: runtime.chat.initAgent,
            });
            if (wasColdSession) {
              coldSessionIdsRef.current.delete(targetSessionId);
            }
            applyMountedInit(init, {
              reconcile: { preserveExistingOnEmpty: true },
              toolCalls: {
                source: mountSource,
                preserveLiveRows: true,
              },
            });
            turnBaseMessageCount =
              init.snapshot.messages?.length ?? turnBaseMessageCount;
          } else if (dispatchProfile) {
            traceWorkspace("send:create-session-before-mount", {
              profileId: dispatchProfile.profile_id,
            });
            logInteraction("chat", "send:create-session:start", {
              profileId: dispatchProfile.profile_id,
              provider: dispatchProfile.bundle.provider || null,
              scaffoldCount: dispatchProfile.bundle.scaffolds?.length ?? 0,
              projectId: pendingDraftProjectIdRef.current ?? null,
            });
            if (!dispatchProfile.bundle.provider) {
              throw new Error(
                "No provider configured for the active profile. Open Settings and pick a model.",
              );
            }
            const epoch = navigationEpochRef.current;
            const created = await runtime.sessions.create(
              dispatchProfile.bundle.provider,
              dispatchProfile.bundle.scaffolds,
              epoch,
              navigationClientIdRef.current,
              pendingDraftProjectIdRef.current,
            );
            logInteraction("chat", "send:create-session:done", {
              sessionId: created.session_id ?? null,
              provider: created.provider || null,
              scaffoldCount: created.scaffolds?.length ?? 0,
              profileId: created.profile_id ?? null,
            });
            adoptSessionProfile(created);
            if (created.session_id) {
              window.dispatchEvent(
                new CustomEvent("lens:new-chat-created", {
                  detail: {
                    sessionId: created.session_id,
                    outgoingSessionId: targetSessionId,
                  },
                }),
              );
              targetSessionId = created.session_id;
              sessionIdRef.current = created.session_id;
              setSessionId(created.session_id);
              // Subscription race note: setting sessionId here triggers the AG-UI
              // useEffect in useSessionRuntimeEventSubscriptions to re-run on the NEXT
              // React commit. initAgent is an async IPC call (≥1 Tauri round-trip).
              // The effect subscribes before initAgent resolves, so no events are lost.
              // Do NOT reintroduce runtime.sessions.create in newChat to "fix" this —
              // the race is theoretical, not observed.
              rememberActiveSessionId(created.session_id);
              if (pendingDraftProjectIdRef.current) {
                try {
                  const meta = await runtime.projects.setSessionProject(
                    created.session_id,
                    {
                      project_id: pendingDraftProjectIdRef.current,
                    },
                  );
                  setActiveSessionMeta(meta);
                } catch (error) {
                  console.error("set project for new chat failed", error);
                }
              }
            }
            logInteraction("chat", "send:init-agent:start", {
              sessionId: targetSessionId ?? null,
              provider: dispatchProfile.bundle.provider || null,
            });
            const init = await runtime.chat.initAgent(
              dispatchProfile.bundle.provider,
              dispatchProfile.bundle.scaffolds,
              targetSessionId,
              epoch,
              navigationClientIdRef.current,
            );
            logInteraction("chat", "send:init-agent:done", {
              sessionId: init.session_id ?? targetSessionId ?? null,
              provider: init.provider || null,
              running: init.running ?? null,
            });
            applyMountedInit(init, {
              mountState: "mounted",
              toolCalls: {
                source: "send-init-agent",
                preserveLiveRows: true,
              },
            });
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
        // Re-arm after lazy mount/context refresh work. New-session creation
        // can emit session updates in this window; the actual turn events
        // should still be accepted for the conversation we just mounted.
        armActiveTurn(activeTurnStateDeps);
        activeTurnOutputStartedRef.current = false;
        traceWorkspace("send:before-backend", {
          sessionId: sessionIdRef.current,
          mode: turnMode,
        });
        logInteraction("chat", "send:backend:start", {
          sessionId: sessionIdRef.current,
          mode: turnMode,
        });
        // SEND boundary: the full outgoing message (text + mode + nav identity)
        // with a timestamp, correlated by session — the start of the end-to-end
        // trace that the agui:* recv events complete.
        const sentAt = Date.now();
        logData("send", "send", {
          sessionId: sessionIdRef.current,
          mode: turnMode,
          text,
          attachmentCount: attachments.length,
          navigationEpoch: navigationEpochRef.current,
          navigationClientId: navigationClientIdRef.current,
        }, { corr: sessionIdRef.current ?? undefined });
        const result = await runtime.chat.sendMessage(
          text,
          turnMode,
          sessionIdRef.current,
          navigationEpochRef.current,
          navigationClientIdRef.current,
          attachments,
        );
        logData("send", "recv", {
          sessionId: sessionIdRef.current,
          taskId: result.task_id,
          roundtripMs: Date.now() - sentAt,
        }, { corr: sessionIdRef.current ?? undefined });
        traceWorkspace("send:backend-ack", {
          sessionId: sessionIdRef.current,
          taskId: result.task_id,
        });
        logInteraction("chat", "send:backend:ack", {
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
        logInteraction("chat", "send:dispatch:FAILED", {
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
        clearStreaming();
        setBootError(String(e));
        throw e;
      }
    },
    [
      addOptimisticUserMessage,
      apiMode,
      adoptSessionProfile,
      activeTurnStateDeps,
      clearBackgroundHydrationTimer,
      loadMountedSession,
      removeOptimisticUserMessage,
      runtime,
      applySnapshotToolCalls,
      setReconciledMessages,
    ],
  );

  const send = useCallback(
    async (
      text: string,
      mode?: SendMode,
      attachments: ChatMediaAttachment[] = [],
    ) => {
      // Composite ref check instead of closure `inFlight`: refs are updated
      // synchronously at turn-start, closure state lags a render behind.
      if (inFlightRef.current || acceptActiveTurnEventsRef.current) {
        traceWorkspace("send:queued-while-in-flight", {
          sessionId: sessionIdRef.current,
          pendingCount: pendingRef.current.length,
        });
        // GATE boundary: a send arriving mid-turn (e.g. during a tool-call) is
        // queued, not dropped — log it with the full text so the "I sent during
        // tool-calling and it vanished" report has ground truth (sent → queued
        // → later drained), and the queue depth at the moment of blocking.
        logData("send", "gate", {
          sessionId: sessionIdRef.current,
          text,
          attachmentCount: attachments.length,
          reason: "in-flight (turn/tool-call running)",
          queueDepth: pendingRef.current.length + 1,
        }, { corr: sessionIdRef.current ?? undefined });
        // Frontend queue — drains one-at-a-time when turn_complete clears
        // inFlight. Native runtime queue/steer is exposed explicitly as
        // `actions.inject` / `actions.sendNow`.
        const queued: PendingMessage = {
          id: crypto.randomUUID(),
          content: text,
          attachments,
          timestamp: Date.now(),
        };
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
      await dispatch(text, mode, attachments);
    },
    [dispatch],
  );

  const continueSession = useCallback(async () => {
    const targetSessionId = sessionIdRef.current;
    if (!targetSessionId || inFlightRef.current || acceptActiveTurnEventsRef.current) return;

    traceWorkspace("continue:accepted", {
      sessionId: targetSessionId,
      mounted: mountedRef.current,
      messages: messagesRef.current.length,
    });
    clearBackgroundHydrationTimer();
    clearStreaming();
    activeTurnOutputStartedRef.current = false;
    partialChatHydrationSessionRef.current = null;
    armActiveTurn(activeTurnStateDeps);

    let turnAnchor: ToolCallAnchor = {
      messageId: null,
      messageCount: messagesRef.current.length,
    };
    rememberToolCallAnchor(
      toolCallAnchorsRef.current,
      targetSessionId,
      null,
      turnAnchor,
    );

    try {
      if (!mountedRef.current) {
        traceWorkspace("continue:mount-session", { sessionId: targetSessionId });
        const init = await loadMountedSession(
          targetSessionId,
          navigationEpochRef.current,
        );
        applyMountedInit(init, {
          reconcile: { preserveExistingOnEmpty: true },
          toolCalls: {
            source: "continue-mount-session",
            preserveLiveRows: true,
          },
        });
        turnAnchor = {
          messageId: null,
          messageCount: init.snapshot.messages?.length ?? messagesRef.current.length,
        };
        rememberToolCallAnchor(
          toolCallAnchorsRef.current,
          targetSessionId,
          null,
          turnAnchor,
        );
      }

      armActiveTurn(activeTurnStateDeps);
      const result = await runtime.chat.continueSession(
        targetSessionId,
        navigationEpochRef.current,
        navigationClientIdRef.current,
      );
      traceWorkspace("continue:backend-ack", {
        sessionId: targetSessionId,
        taskId: result.task_id,
      });
      if (!acceptActiveTurnEventsRef.current) return;
      taskIdRef.current = result.task_id;
      rememberToolCallAnchor(
        toolCallAnchorsRef.current,
        targetSessionId,
        result.task_id,
        turnAnchor,
      );
    } catch (e) {
      traceWorkspace("continue:error", {
        sessionId: targetSessionId,
        error: String(e),
      });
      console.error("continue_session failed", e);
      acceptActiveTurnEventsRef.current = false;
      forgetToolCallAnchor(toolCallAnchorsRef.current, targetSessionId, null);
      forgetToolCallAnchor(
        toolCallAnchorsRef.current,
        targetSessionId,
        taskIdRef.current,
      );
      taskIdRef.current = null;
      setInFlight(false);
      lastTurnActivityAtRef.current = Date.now();
      clearStreaming();
      setBootError(String(e));
    }
  }, [
    activeTurnStateDeps,
    clearBackgroundHydrationTimer,
    loadMountedSession,
    runtime,
    applySnapshotToolCalls,
    setReconciledMessages,
  ]);

  const sendNow = useCallback(async (text: string) => {
    traceWorkspace("send-now:inject", {
      sessionId: sessionIdRef.current,
      messageChars: text.length,
      inFlight: inFlightRef.current,
    });
    logData("send", "inject", {
      sessionId: sessionIdRef.current,
      priority: "now",
      messageChars: text.length,
      inFlight: inFlightRef.current,
    }, { corr: sessionIdRef.current ?? undefined });
    await runtime.chat.injectMessage(text, "now", sessionIdRef.current);
  }, [runtime]);

  const sendQueuedNow = useCallback(async (ids?: string[]) => {
    const idSet = ids ? new Set(ids) : null;
    const selected = pendingRef.current.filter(
      (message) => idSet == null || idSet.has(message.id),
    );
    if (selected.length === 0) return;

    const selectedIds = new Set(selected.map((message) => message.id));
    traceWorkspace("send-queued-now:inject", {
      sessionId: sessionIdRef.current,
      count: selected.length,
      inFlight: inFlightRef.current,
    });
    setPending((prev) => {
      const next = prev.filter((message) => !selectedIds.has(message.id));
      pendingRef.current = next;
      return next;
    });

    for (const message of selected) {
      try {
        logData("send", "inject", {
          sessionId: sessionIdRef.current,
          priority: "now",
          messageChars: message.content.length,
          pendingId: message.id,
          inFlight: inFlightRef.current,
        }, { corr: sessionIdRef.current ?? undefined });
        await runtime.chat.injectMessage(message.content, "now", sessionIdRef.current);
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
  }, [runtime]);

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
    if (pending.length === 0) return;
    // Drain on the synchronous refs, not closure state: `inFlight` state can
    // be stale (turn started natively, or completion settled by another hook
    // instance), so a state dep is NOT a reliable wake-up — verified live: a
    // queued steer never drained after turn_complete because no dep changed
    // in this instance. While the queue is non-empty, poll the authoritative
    // refs until the turn truly ends, then dispatch the head. Draining
    // shrinks `pending.length`, re-running this effect for the next item;
    // dispatch re-arms the refs synchronously, re-blocking the poller for
    // any message queued behind it. No cascade risk: drain calls dispatch
    // directly (no send() gate), so nothing re-queues mid-cycle.
    const tryDrain = () => {
      if (inFlightRef.current || acceptActiveTurnEventsRef.current) return false;
      const head = pendingRef.current[0];
      if (!head) return false;
      // Drain: the gated message reaches the backend now (next available
      // slot). Closes the send→gate→drain trace and surfaces the wait.
      logData("send", "hydrate", {
        sessionId: sessionIdRef.current,
        text: head.content,
        attachmentCount: head.attachments?.length ?? 0,
        waitedMs: Date.now() - head.timestamp,
        remainingInQueue: pendingRef.current.length - 1,
      }, { corr: sessionIdRef.current ?? undefined });
      setPending((prev) => {
        const next =
          prev[0]?.id === head.id
            ? prev.slice(1)
            : prev.filter((message) => message.id !== head.id);
        pendingRef.current = next;
        return next;
      });
      void dispatch(head.content, undefined, head.attachments ?? [], {
        id: pendingUserMessageId(head.id),
        timestamp: head.timestamp,
      });
      return true;
    };
    if (tryDrain()) return;
    const poll = window.setInterval(() => {
      if (tryDrain()) window.clearInterval(poll);
    }, 300);
    return () => window.clearInterval(poll);
  }, [pending.length, dispatch]);

  const inject = useCallback(
    async (text: string, priority: "now" | "later" = "later") => {
      traceWorkspace("inject:runtime-message", {
        sessionId: sessionIdRef.current,
        priority,
        messageChars: text.length,
        inFlight: inFlightRef.current,
      });
      logData("send", "inject", {
        sessionId: sessionIdRef.current,
        priority,
        messageChars: text.length,
        inFlight: inFlightRef.current,
      }, { corr: sessionIdRef.current ?? undefined });
      await runtime.chat.injectMessage(text, priority, sessionIdRef.current);
    },
    [runtime],
  );

  const stop = useCallback(async () => {
    const stoppedSessionId = sessionIdRef.current;
    const stoppedTaskId = taskIdRef.current;
    try {
      await runtime.chat.stopSend(sessionIdRef.current);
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
    activeTurnOutputStartedRef.current = false;
    setInFlight(false);
    clearStreaming();
  }, [runtime]);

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
          applyMountedInit(init, {
            reconcile: { preserveExistingOnEmpty: true },
            toolCalls: {
              source: "scaffold-mount-session",
              preserveLiveRows: true,
            },
          });
        } else if (activeProfile) {
          if (!activeProfile.bundle.provider) {
            throw new Error(
              "No provider configured for the active profile. Open Settings and pick a model.",
            );
          }
          const init = await runtime.chat.initAgent(
            activeProfile.bundle.provider,
            activeProfile.bundle.scaffolds,
            targetSessionId,
            navigationEpochRef.current,
            navigationClientIdRef.current,
          );
          applyMountedInit(init, {
            mountState: "mounted",
            toolCalls: {
              source: "scaffold-init-agent",
              preserveLiveRows: true,
            },
            adoptProfile: false,
          });
        } else {
          throw new Error("No active profile or session to mount.");
        }
      }

      const result = await runtime.scaffolds.invoke(
        scaffoldType,
        operation,
        params,
        sessionIdRef.current,
      );
      if (result.snapshot) {
        setSnapshot(result.snapshot);
        setReconciledMessages(result.snapshot.messages, {
          preserveExistingOnEmpty: true,
        });
        applySnapshotToolCalls(result.snapshot, "scaffold-invoke", {
          preserveLiveRows: inFlightRef.current,
        });
      }
      return result.result;
    },
    [activeProfile, applyMountedInit, loadMountedSession, runtime],
  );

  return {
    clearQueued,
    continueSession,
    inject,
    invokeScaffoldAction,
    removeQueued,
    send,
    sendNow,
    sendQueuedNow,
    stop,
  };
}
