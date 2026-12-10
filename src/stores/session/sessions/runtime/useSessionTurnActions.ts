// @ts-nocheck
import { useCallback, useEffect } from "react";
import type { ChatMediaAttachment, SendMode } from "@/runtime/types/chat";
import { pendingUserMessageId } from "./chat";
import { armActiveTurn, loadOrInitSessionForTurn } from "./lifecycle";
import { rememberActiveSessionId } from "./session";
import { sessionQueueKey } from "./sessionQueueStore";
import {
  deliveryOf,
  isNotAdmittedRefusal,
  withDelivery,
} from "./sendAdmission";
import {
  forgetToolCallAnchor,
  rememberToolCallAnchor,
  toolCallAnchorKey,
} from "./tools";
import { traceWorkspace } from "./trace";
import { logInteraction } from "@/lib/interactionLog";
import { logData } from "@/lib/dataLog";
import type {
  OptimisticUserMessage,
  PendingMessage,
  ToolCallAnchor,
} from "./types";

type Deps = Record<string, any>;

/** dispatch() result when a drained row met a live turn and was not sent. */
export const DISPATCH_GATED = "gated" as const;

/** A queued row's send was withdrawn before its RPC: the row is gone, edited
 *  or no longer claimed by this attempt. Nothing was sent. */
export class QueueRowWithdrawnError extends Error {
  constructor() {
    super("The queued message was removed or changed before it was sent.");
    this.name = "QueueRowWithdrawnError";
  }
}

/** Queued messages with images cannot go through the text-only runtime inject;
 *  they stay queued and are sent whole (with their images) by the drain. */
export class QueuedAttachmentsNotInjectableError extends Error {
  constructor() {
    super(
      "A queued message with images can't be sent now. It stays queued and is sent with its images when the current turn ends.",
    );
    this.name = "QueuedAttachmentsNotInjectableError";
  }
}

/** A flush stopped at a held row: nothing behind it is sent out of order. */
export class QueueHeldError extends Error {
  constructor() {
    super(
      "Queued messages are waiting behind a message that needs attention. Retry or remove it first.",
    );
    this.name = "QueueHeldError";
  }
}

/** A chat with no session yet cannot hold a queue: follow-ups sent while a
 *  draft's first send is still creating its session go back to the sender. */
export class DraftQueueRefusedError extends Error {
  constructor() {
    super("This chat is still starting. Send again once it has started.");
    this.name = "DraftQueueRefusedError";
  }
}

// A row the drain may send: still plainly queued, not claimed by an earlier
// dispatch, not failed/held, not already handed to the runtime.
function isDrainable(message: PendingMessage | undefined): boolean {
  if (!message) return false;
  return (
    (message.state ?? "queued") === "queued" &&
    !message.deliveryEvidence &&
    message.mode !== "redirect"
  );
}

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
    pending,
    runtime,
    sessionIdRef,
    sessionQueues,
    setActiveSessionMeta,
    setBootError,
    setInFlight,
    setReconciledMessages,
    setSessionId,
    setSnapshot,
    setOptimisticUserMessages,
    taskIdRef,
    toolCallAnchorsRef,
  } = deps;

  // T-969: the frontend queue is SESSION state, held in the host's session
  // queue store under the exact session id. The pane reads and writes only the
  // queue of the session it shows; navigation never clears or moves a queue.
  // A draft (no session yet) accepts no queue rows.
  const currentQueueKey = () =>
    sessionQueueKey(sessionIdRef.current, navigationEpochRef.current);
  const queueOf = (key: string) => sessionQueues.get(key) as PendingMessage[];
  const enqueue = (key: string, row: PendingMessage) => {
    sessionQueues.update(key, (prev: PendingMessage[]) => [...prev, row]);
  };
  const patchRow = (
    key: string,
    id: string,
    patch: Partial<PendingMessage> | null,
  ) => {
    sessionQueues.update(key, (prev: PendingMessage[]) => {
      if (!prev.some((message) => message.id === id)) return prev;
      return patch === null
        ? prev.filter((message) => message.id !== id)
        : prev.map((message) =>
            message.id === id ? { ...message, ...patch } : message,
          );
    });
  };
  // Back to plain queued: no claim, no evidence, no error.
  const plainRow = (message: PendingMessage): PendingMessage => {
    const {
      state: _state,
      deliveryEvidence: _evidence,
      error: _error,
      claimToken: _claim,
      ...rest
    } = message;
    return rest;
  };
  const rowOf = (key: string, id: string) =>
    queueOf(key).find((message) => message.id === id);
  // Row ownership. Every async path that acts on a queue row claims it right
  // before its RPC and re-checks the claim before the RPC and before settling.
  // A claim is taken only if the row is still in this session's queue, still
  // the same row the caller chose (content and attachments unchanged), and
  // still plainly queued (not held, claimed or uncertain).
  const claimRow = (key: string, chosen: PendingMessage): string | null => {
    const row = rowOf(key, chosen.id);
    if (
      !row ||
      !isDrainable(row) ||
      row.content !== chosen.content ||
      row.attachments !== chosen.attachments
    ) {
      return null;
    }
    const token = crypto.randomUUID();
    patchRow(key, row.id, {
      state: "claimed",
      deliveryEvidence: "dispatching",
      claimToken: token,
    });
    return token;
  };
  const ownsClaim = (key: string, id: string, token: string) =>
    rowOf(key, id)?.claimToken === token;
  /** Settle only a row this attempt still owns: removed on a confirmed send,
   *  held as failed on a refusal, or back to queued when not sent. */
  const settleClaim = (
    key: string,
    id: string,
    token: string,
    outcome:
      | { sent: true }
      | { unsent: true }
      // Proven not admitted (no RPC issued, or the backend's pre-admission
      // refusal): held as failed; Retry is safe.
      | { refused: string }
      // Anything else, a lost reply included: delivery unknown. Held, no
      // Retry, and it keeps holding the rows behind it until removed.
      | { unknown: string },
  ) => {
    if (!ownsClaim(key, id, token)) return;
    if ("sent" in outcome) {
      patchRow(key, id, null);
      return;
    }
    sessionQueues.update(key, (prev: PendingMessage[]) =>
      prev.map((message) => {
        if (message.id !== id) return message;
        const plain = plainRow(message);
        if ("refused" in outcome) {
          return { ...plain, state: "failed", error: outcome.refused };
        }
        if ("unknown" in outcome) {
          return {
            ...plain,
            state: "failed",
            deliveryEvidence: "ack_pending_uncertain",
            error: outcome.unknown,
          };
        }
        return plain;
      }),
    );
  };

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
      optimisticOptions: {
        id?: string;
        timestamp?: number;
        attemptId?: string;
        drainRow?: boolean;
        /** Re-checked immediately before the send RPC (queue row ownership). */
        beforeSend?: () => boolean;
      } = {},
    ) => {
      // T-969: the exact composer attempt (host/draft/attempt) this send came
      // from; carried into the session-mint events so only its own draft is
      // handed to the session it mints.
      const attemptId = optimisticOptions.attemptId;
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
        const gateKey = currentQueueKey();
        traceWorkspace("send:queued-at-dispatch-gate", {
          sessionId: sessionIdRef.current,
          pendingCount: queueOf(gateKey).length,
          drainOrigin: Boolean(optimisticOptions.drainRow),
        });
        logData("send", "gate", {
          sessionId: sessionIdRef.current,
          text,
          attachmentCount: attachments.length,
          reason: "turn-active at dispatch entry (pre-render race)",
          queueDepth: queueOf(gateKey).length + 1,
        }, { corr: sessionIdRef.current ?? undefined });
        // A drained row is still in its session's queue (claimed); the drain
        // puts it back to queued in place, so FIFO order holds and nothing is
        // duplicated. A fresh submit appends behind the session's queue.
        if (optimisticOptions.drainRow) return DISPATCH_GATED;
        if (!sessionIdRef.current) throw new DraftQueueRefusedError();
        enqueue(gateKey, {
          id: crypto.randomUUID(),
          content: text,
          attachments,
          timestamp: optimisticOptions.timestamp ?? Date.now(),
        });
        return;
      }
      let targetSessionId = sessionIdRef.current;
      let turnBaseMessageCount = messagesRef.current.length;
      const turnMode = mode ?? apiMode;
      activeTurnModeRef.current = turnMode;
      // T-969: this attempt's pane visit, captured before the first await.
      // Every outcome of every await below (success, rejection or throw)
      // writes pane state (task, anchor, error, running, stream, mount, meta)
      // only while this attempt is still the pane's foreground one. Once the
      // user has moved on, the attempt is detached: it is delivered by exact
      // session id or settles to its own composer draft, never into the pane.
      const dispatchEpoch = navigationEpochRef.current;
      let detachedFromPane = false;
      // Set right before the send RPC: a failure before it proves the message
      // was never sent; after it, only the backend's refusal marker does.
      let sendIssued = false;
      const foreground = () =>
        !detachedFromPane && navigationEpochRef.current === dispatchEpoch;
      // Detached delivery: exactly into this attempt's own session, by id. The
      // exact-session send ensures its agent itself; no binding initAgent, no
      // publish, no mount, no pane state.
      const ensureStillOwned = () => {
        if (optimisticOptions.beforeSend && !optimisticOptions.beforeSend()) {
          throw new QueueRowWithdrawnError();
        }
      };
      const deliverDetached = async (sessionIdForAttempt: string) => {
        detachedFromPane = true;
        ensureStillOwned();
        sendIssued = true;
        logInteraction("chat", "send:detached-delivery", {
          sessionId: sessionIdForAttempt,
          epoch: dispatchEpoch,
          currentEpoch: navigationEpochRef.current,
        });
        await runtime.chat.sendMessage(
          text,
          turnMode,
          sessionIdForAttempt,
          dispatchEpoch,
          navigationClientIdRef.current,
          attachments,
        );
      };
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
          if (!foreground()) {
            // Moved on while the branch was being prepared: this pane's send
            // is abandoned; the composer keeps the text for its own draft.
            throw new Error("The chat moved on before this message was sent.");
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
              epoch: dispatchEpoch,
              navigationClientId: navigationClientIdRef.current,
              loadMountedSession,
              initAgent: runtime.chat.initAgent,
            });
            if (!foreground()) {
              // Moved on while the session was loading: deliver to it by id,
              // without mounting it into the pane the user is now on.
              await deliverDetached(targetSessionId);
              return;
            }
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
            const epoch = dispatchEpoch;
            // T-969: the draft this send came from, captured before the await:
            // its navigation epoch and its pending project.
            const draftProjectId = pendingDraftProjectIdRef.current;
            // T-969: mint WITHOUT binding the backend's current session. A
            // first send can become detached (the user moves on while it is
            // being created); only a still-foreground attempt binds current,
            // through its initAgent below.
            const created = await runtime.sessions.create(
              dispatchProfile.bundle.provider,
              dispatchProfile.bundle.scaffolds,
              epoch,
              navigationClientIdRef.current,
              draftProjectId,
              null,
              false,
            );
            logInteraction("chat", "send:create-session:done", {
              sessionId: created.session_id ?? null,
              provider: created.provider || null,
              scaffoldCount: created.scaffolds?.length ?? 0,
              profileId: created.profile_id ?? null,
            });
            if (created.session_id && !foreground()) {
              // T-969: the user started another conversation while this one was
              // being created. The session exists and the user did press Send, so
              // deliver into it, but never retarget the pane: no publish, no
              // mount, no pane state. Its draft (text and attachments for a
              // retry) moves to the minted session, not the current pane's draft.
              const mintedId = created.session_id;
              window.dispatchEvent(
                new CustomEvent("lens:draft-session-minted", {
                  detail: { sessionId: mintedId, detached: true, attemptId },
                }),
              );
              logInteraction("chat", "send:create-session:detached", {
                sessionId: mintedId,
                epoch,
                currentEpoch: navigationEpochRef.current,
              });
              if (draftProjectId) {
                try {
                  await runtime.projects.setSessionProject(mintedId, {
                    project_id: draftProjectId,
                  });
                } catch (error) {
                  console.error("set project for detached new chat failed", error);
                }
              }
              await deliverDetached(mintedId);
              return;
            }
            adoptSessionProfile(created);
            if (created.session_id) {
              window.dispatchEvent(
                new CustomEvent("lens:new-chat-created", {
                  detail: {
                    sessionId: created.session_id,
                    outgoingSessionId: targetSessionId,
                    attemptId,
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
              if (draftProjectId) {
                try {
                  // The backend acknowledges with `true`, not session meta:
                  // record the confirmed project on this session's meta only.
                  const projectId = draftProjectId;
                  await runtime.projects.setSessionProject(created.session_id, {
                    project_id: projectId,
                  });
                  setActiveSessionMeta((prev) =>
                    prev && prev.id === created.session_id
                      ? { ...prev, project_id: projectId }
                      : prev,
                  );
                } catch (error) {
                  console.error("set project for new chat failed", error);
                }
              }
            }
            // T-969: still this attempt's pane? If the user moved on during the
            // project write, this attempt is detached: it must not bind the
            // backend's current session.
            if (targetSessionId && !foreground()) {
              await deliverDetached(targetSessionId);
              return;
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
            // Moved on during init: deliver to this attempt's session without
            // mounting it into the pane the user is now on.
            if (targetSessionId && !foreground()) {
              await deliverDetached(targetSessionId);
              return;
            }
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
        // T-969: the attempt's own session, captured through the awaits above
        // (never whatever the live pane points at when this line runs).
        ensureStillOwned();
        sendIssued = true;
        const result = await runtime.chat.sendMessage(
          text,
          turnMode,
          targetSessionId ?? sessionIdRef.current,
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
        // T-969: the acknowledgement belongs to this attempt; another visit's
        // active turn (armed since) must not take its task or anchor.
        if (!foreground()) return;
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
        withDelivery(
          e,
          !sendIssued || isNotAdmittedRefusal(e) ? "not_admitted" : "unknown",
        );
        if (!foreground()) {
          // Any rejection of this attempt after the user moved on (create,
          // project write, init, send or an earlier await) belongs to the
          // attempt, not the pane: no error, running state, stream, task or
          // anchor change here. The composer restores the text into the draft
          // that sent it (handed to its minted session when one exists).
          console.error("send_message failed (attempt no longer foreground)", e);
          throw e;
        }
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
        // A withdrawn queue row is the user's own removal, not an error.
        if (!(e instanceof QueueRowWithdrawnError)) setBootError(String(e));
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
      sendOptions: { attemptId?: string } = {},
    ) => {
      // Composite ref check instead of closure `inFlight`: refs are updated
      // synchronously at turn-start, closure state lags a render behind.
      if (inFlightRef.current || acceptActiveTurnEventsRef.current) {
        const queueKey = currentQueueKey();
        traceWorkspace("send:queued-while-in-flight", {
          sessionId: sessionIdRef.current,
          pendingCount: queueOf(queueKey).length,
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
          queueDepth: queueOf(queueKey).length + 1,
        }, { corr: sessionIdRef.current ?? undefined });
        // Frontend queue — drains one-at-a-time when turn_complete clears
        // inFlight. Native runtime queue/steer is exposed explicitly as
        // `actions.inject` / `actions.sendNow`.
        // No session yet (a draft's first send is still creating it): there
        // is no session queue to hold this; it goes back to the sender.
        if (!sessionIdRef.current) throw new DraftQueueRefusedError();
        enqueue(queueKey, {
          id: crypto.randomUUID(),
          content: text,
          attachments,
          timestamp: Date.now(),
        });
        return;
      }
      traceWorkspace("send:accepted", {
        sessionId: sessionIdRef.current,
        mounted: mountedRef.current,
      });
      await dispatch(text, mode, attachments, sendOptions.attemptId ? { attemptId: sendOptions.attemptId } : {});
    },
    [dispatch],
  );

  const continueSession = useCallback(async () => {
    const targetSessionId = sessionIdRef.current;
    if (!targetSessionId || inFlightRef.current || acceptActiveTurnEventsRef.current) return;
    // T-969: this continue belongs to the pane visit it started in; every
    // outcome after an await writes pane state only while that visit stands.
    const continueEpoch = navigationEpochRef.current;
    const ownsPane = () =>
      navigationEpochRef.current === continueEpoch && sessionIdRef.current === targetSessionId;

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
          continueEpoch,
        );
        if (!ownsPane()) return;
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
      if (!ownsPane()) return;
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
      if (!ownsPane()) return;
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
    // T-969: the queue of the session this pane shows, captured once; every
    // outcome settles in THAT session's queue, whatever the pane shows by then.
    const queueKey = currentQueueKey();
    const queueSessionId = sessionIdRef.current;
    // A concrete session only: the backend's inject otherwise falls back to
    // ITS current session.
    if (!queueSessionId) return;
    const idSet = ids ? new Set(ids) : null;
    // In queue order, up to the first row that is not plainly queued: a held
    // (failed or delivery-unknown) or in-flight row is a barrier. Nothing
    // behind it is sent out of order, and the held row itself needs its own
    // explicit decision.
    const chosen: PendingMessage[] = [];
    let heldBarrier = false;
    for (const message of queueOf(queueKey)) {
      if (!isDrainable(message)) {
        heldBarrier = message.state === "failed";
        break;
      }
      if (idSet == null || idSet.has(message.id)) chosen.push(message);
    }
    if (chosen.length === 0) {
      if (heldBarrier) throw new QueueHeldError();
      return;
    }

    traceWorkspace("send-queued-now:inject", {
      sessionId: queueSessionId,
      count: chosen.length,
      inFlight: inFlightRef.current,
    });
    for (const message of chosen) {
      // Re-check before EVERY row's RPC, not once per batch: the user may have
      // removed or changed it while an earlier row's inject was pending. A
      // row no longer live as chosen is skipped (and never refused for).
      const live = rowOf(queueKey, message.id);
      if (
        !live ||
        !isDrainable(live) ||
        live.content !== message.content ||
        live.attachments !== message.attachments
      ) {
        continue;
      }
      // The runtime inject carries text only: a row with images is never sent
      // as its text alone. It stays queued (a barrier for this flush) and its
      // session's drain sends it whole.
      if ((live.attachments?.length ?? 0) > 0) {
        throw new QueuedAttachmentsNotInjectableError();
      }
      // The claim re-checks the same conditions at the moment it is taken.
      const token = claimRow(queueKey, message);
      if (!token) continue;
      try {
        logData("send", "inject", {
          sessionId: queueSessionId,
          priority: "now",
          messageChars: message.content.length,
          pendingId: message.id,
          inFlight: inFlightRef.current,
        }, { corr: queueSessionId });
        await runtime.chat.injectMessage(message.content, "now", queueSessionId);
        settleClaim(queueKey, message.id, token, { sent: true });
      } catch (e) {
        console.error("inject_message(now) failed", e);
        // Held, not lost and not retried on its own; the rows behind it stay
        // queued behind it, so nothing drains past the held row. Retry only
        // on the backend's proven pre-admission refusal.
        settleClaim(
          queueKey,
          message.id,
          token,
          isNotAdmittedRefusal(e) ? { refused: String(e) } : { unknown: String(e) },
        );
        return;
      }
    }
  }, [runtime, sessionQueues]);

  const removeQueued = useCallback((id: string) => {
    patchRow(currentQueueKey(), id, null);
  }, [sessionQueues]);

  /** Explicit recovery of a row proven NOT admitted: back to queued in place,
   *  so its session's drain sends it in order once the session is idle. A
   *  delivery-unknown row is never retried (it may already have run). */
  const retryQueued = useCallback((id: string) => {
    const key = currentQueueKey();
    const row = rowOf(key, id);
    if (!row || row.state !== "failed" || row.deliveryEvidence) return;
    sessionQueues.update(key, (prev: PendingMessage[]) =>
      prev.map((message) => (message.id === id ? plainRow(message) : message)),
    );
  }, [sessionQueues]);

  const clearQueued = useCallback(() => {
    sessionQueues.update(currentQueueKey(), () => []);
  }, [sessionQueues]);

  // T-969: drain the queue of the session this pane shows, by that session's
  // own drain. A row is claimed in place (never removed) while its dispatch is
  // pending and leaves the queue only on a confirmed send; a failure holds it
  // in its own session's queue as failed (the drain never retries it on its
  // own). Nothing drains until this visit has hydrated the session's running
  // state (`mountedRef`), so a reset `inFlight=false` on return to a running
  // session never reads as idle.
  useEffect(() => {
    const key = currentQueueKey();
    if (!isDrainable(pending[0])) return;
    // Drain on the synchronous refs, not closure state: `inFlight` state can
    // be stale (turn started natively, or completion settled by another hook
    // instance), so poll the authoritative refs until the turn truly ends,
    // then dispatch the head. Any change to this session's queue re-runs the
    // effect for the next row.
    const tryDrain = () => {
      // The pane moved: this queue waits, intact, for its own session.
      if (currentQueueKey() !== key) return true;
      if (sessionIdRef.current !== key || !mountedRef.current) return false;
      if (inFlightRef.current || acceptActiveTurnEventsRef.current) return false;
      const head = queueOf(key)[0];
      if (!isDrainable(head)) return true;
      const token = claimRow(key, head);
      if (!token) return true;
      logData("send", "hydrate", {
        sessionId: key,
        text: head.content,
        attachmentCount: head.attachments?.length ?? 0,
        waitedMs: Date.now() - head.timestamp,
        remainingInQueue: queueOf(key).length - 1,
      }, { corr: key });
      let outcome: Promise<unknown>;
      try {
        outcome = Promise.resolve(
          dispatch(head.content, undefined, head.attachments ?? [], {
            id: pendingUserMessageId(head.id),
            timestamp: head.timestamp,
            drainRow: true,
            // Re-checked right before the send RPC: the row is still this
            // session's, unchanged, and still claimed by this drain.
            beforeSend: () => ownsClaim(key, head.id, token),
          }),
        );
      } catch (error) {
        outcome = Promise.reject(error);
      }
      outcome.then(
        (result) => {
          settleClaim(
            key,
            head.id,
            token,
            result === DISPATCH_GATED ? { unsent: true } : { sent: true },
          );
        },
        (error) => {
          if (error instanceof QueueRowWithdrawnError) return;
          settleClaim(
            key,
            head.id,
            token,
            deliveryOf(error) === "not_admitted"
              ? { refused: String(error) }
              : { unknown: String(error) },
          );
        },
      );
      return true;
    };
    if (tryDrain()) return;
    const poll = window.setInterval(() => {
      if (tryDrain()) window.clearInterval(poll);
    }, 300);
    return () => window.clearInterval(poll);
  }, [pending, dispatch, sessionQueues]);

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
    const stopEpoch = navigationEpochRef.current;
    // T-969: the anchors the stopped attempt owns, captured at the press. A
    // later attempt in the same session (A→B→A, then send) installs its own
    // anchor under the same key; the old Stop reply must not delete it.
    const stoppedAnchors = stoppedSessionId
      ? [stoppedTaskId, null].map((taskId) => {
          const key = toolCallAnchorKey(stoppedSessionId, taskId);
          return { key, anchor: toolCallAnchorsRef.current.get(key) };
        })
      : [];
    try {
      await runtime.chat.stopSend(stoppedSessionId);
    } catch (e) {
      console.error("stop_send failed", e);
    }
    // Defensive: don't trust turn_complete alone — if the backend drops
    // the event we'd be stuck inFlight forever. Clear locally too. The
    // task_id check on incoming turn_complete events guards against any
    // late "ok" arriving for a stopped task.
    // Same visit: the anchors under these keys are still the stopped turn's
    // (its mount may have re-armed them). Another visit: only the exact
    // anchors captured at the press.
    const sameVisit =
      navigationEpochRef.current === stopEpoch &&
      sessionIdRef.current === stoppedSessionId;
    for (const { key, anchor } of stoppedAnchors) {
      const live = toolCallAnchorsRef.current.get(key);
      if (live && (sameVisit || live === anchor)) {
        toolCallAnchorsRef.current.delete(key);
      }
    }
    // T-969: the local clear is for the pane visit that pressed Stop only.
    if (
      navigationEpochRef.current !== stopEpoch ||
      sessionIdRef.current !== stoppedSessionId
    ) {
      return;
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
      // T-969: pane writes after each await only while this visit stands.
      const scaffoldEpoch = navigationEpochRef.current;
      // A draft's mount may mint the pane's session; that is still this visit.
      const ownsPane = () =>
        navigationEpochRef.current === scaffoldEpoch &&
        (targetSessionId === null || sessionIdRef.current === targetSessionId);
      const movedOn = () => new Error("The chat moved on before this action ran.");
      if (!mountedRef.current) {
        if (targetSessionId) {
          const init = await loadMountedSession(
            targetSessionId,
            scaffoldEpoch,
          );
          if (!ownsPane()) throw movedOn();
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
            scaffoldEpoch,
            navigationClientIdRef.current,
          );
          if (!ownsPane()) throw movedOn();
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
      if (result.snapshot && ownsPane()) {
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
    retryQueued,
    send,
    sendNow,
    sendQueuedNow,
    stop,
  };
}
