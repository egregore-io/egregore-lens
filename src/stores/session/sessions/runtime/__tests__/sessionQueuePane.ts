// T-969 test harness: one session host wired as SessionRuntimeProvider wires
// it (production turn actions, production navigation with its real local
// reset and background hydration, one session queue store), over a backend
// fake that behaves like the real one: a session runs one turn at a time and
// refuses a second send while running; hydration reports the session's
// running state at the moment it resolves.
import { createRequire } from "node:module";
import { act, renderHook } from "@testing-library/react";
import { useCallback, useEffect, useRef, useState } from "react";
import { vi } from "vitest";

import { applyInitResult } from "../lifecycle/applyInitResult";
import { clearActiveTurnState } from "../lifecycle/turnState";
import {
  createSessionQueueStore,
  sessionQueueKey,
  type SessionQueueStore,
} from "../sessionQueueStore";
import type { PendingMessage } from "../types";
import { useSessionNavigationActions } from "../useSessionNavigationActions";
import { useSessionTurnActions } from "../useSessionTurnActions";
import {
  injectMessage as wireInjectMessage,
  sendMessage as wireSendMessage,
} from "@/runtime/implementations/tauriCommands";

// Electron main's own typed-error mapping (the module main.cjs requires).
const invokeErrors = createRequire(import.meta.url)("../../../../../../electron/invokeErrors.cjs") as {
  errorFromBridgeResponse(message: Record<string, unknown>): Error;
  invokeErrorEnvelope(error: unknown, command: string, defaultTimeoutMs: number): unknown;
};

/** An ordinary backend error (after admission) whose text reads like every
 *  refusal spelling; it carries no typed code. */
export const ORDINARY_ERROR_WITH_MARKER_TEXT =
  "lens.not_admitted: not_admitted NOT_ADMITTED SendNotAdmittedError (raised after the turn started)";

export type Deferred<T> = { promise: Promise<T>; resolve(value: T): void; reject(error: Error): void };
export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const PROFILE = { profile_id: "p1", bundle: { provider: "anthropic", scaffolds: [] } };

/** A backend with real one-turn-per-session semantics. */
export function backend() {
  const running = new Set<string>();
  const sends: { sessionId: string; text: string; attachments: unknown[] }[] = [];
  const hydrateGates = new Map<string, Deferred<void>>();
  const sendGates: Deferred<void>[] = [];
  const createGates: Deferred<void>[] = [];
  // The backend's proven pre-admission refusal (SendNotAdmittedError).
  const refuseNext = { count: 0 };
  // Admitted (the turn runs) but the reply never arrives: a bridge timeout.
  const loseReplyNext = { count: 0 };
  // Admitted, then an ordinary error whose TEXT reads like a refusal.
  const ordinaryErrorAfterAdmitNext = { count: 0 };
  // inject_message outcomes, in order: a typed refusal, admitted with a lost
  // reply, or admitted then an ordinary error; default admitted.
  const injectNext: Array<"refuse" | "lose" | "ordinary"> = [];
  const injects: { sessionId: string; text: string }[] = [];
  let tasks = 0;
  let minted = 0;
  const initFor = (id: string) => ({
    session_id: id,
    agent_id: `agent-${id}`,
    provider: "anthropic",
    running: running.has(id),
    active_task_id: running.has(id) ? `task-${id}` : null,
    snapshot: { messages: [] },
  });
  // What the Python side answers for each request: its result, its error
  // (with the code the bridge derives from the exception TYPE only), or no
  // reply at all (lost: main's pending-invoke timeout answers instead).
  type PyOutcome =
    | { ok: true; result: unknown }
    | { ok: false; error: string; code?: "not_admitted" }
    | { lost: true };
  const notAdmitted = (error: string): PyOutcome => ({ ok: false, error, code: "not_admitted" });
  const python: Record<string, (args: Record<string, unknown>) => Promise<PyOutcome>> = {
    "sessions.send_message": async (args) => {
      const sessionId = String(args.session_id);
      const gate = sendGates.shift();
      if (gate) await gate.promise;
      // SendNotAdmittedError: refused before the turn exists.
      if (refuseNext.count > 0) {
        refuseNext.count -= 1;
        return notAdmitted("profile has no provider");
      }
      if (running.has(sessionId)) {
        return notAdmitted("a turn is already in flight for this session — stop it or wait");
      }
      // Admitted: the turn exists before any reply.
      running.add(sessionId);
      sends.push({ sessionId, text: String(args.content), attachments: (args.attachments as unknown[]) ?? [] });
      tasks += 1;
      if (loseReplyNext.count > 0) {
        loseReplyNext.count -= 1;
        return { lost: true };
      }
      if (ordinaryErrorAfterAdmitNext.count > 0) {
        ordinaryErrorAfterAdmitNext.count -= 1;
        return { ok: false, error: ORDINARY_ERROR_WITH_MARKER_TEXT };
      }
      return { ok: true, result: { task_id: `task-${tasks}` } };
    },
    "sessions.inject_message": async (args) => {
      const mode = injectNext.shift();
      if (mode === "refuse") return notAdmitted("no live session to inject into");
      injects.push({ sessionId: String(args.session_id), text: String(args.text) });
      if (mode === "lose") return { lost: true };
      if (mode === "ordinary") return { ok: false, error: ORDINARY_ERROR_WITH_MARKER_TEXT };
      return { ok: true, result: { queued: true, in_flight: false, priority: args.priority } };
    },
  };
  let requestId = 0;
  window.lensElectron = {
    invokeEnvelope: async (command: string, args: Record<string, unknown> = {}) => {
      requestId += 1;
      const outcome = await python[command]!(args);
      if ("lost" in outcome) {
        const timeout = Object.assign(new Error(`${command} timed out after 35000ms`), {
          code: "BACKEND_TIMEOUT",
          label: command,
          timeoutMs: 35_000,
        });
        return invokeErrors.invokeErrorEnvelope(timeout, command, 35_000);
      }
      if (outcome.ok) return { __lensInvokeResult: true, value: outcome.result };
      const error = invokeErrors.errorFromBridgeResponse({
        type: "response",
        id: requestId,
        ok: false,
        error: `${command}: ${outcome.error}`,
        ...(outcome.code ? { code: outcome.code } : {}),
      });
      const envelope = invokeErrors.invokeErrorEnvelope(error, command, 35_000);
      if (envelope) return envelope;
      // An untyped failure: ipcMain rethrows it and ipcRenderer rejects.
      throw new Error(`Error invoking remote method 'lens:invoke': ${String(error)}`);
    },
  } as unknown as NonNullable<Window["lensElectron"]>;
  const runtime = {
    sessions: {
      list: vi.fn(async () => ({ sessions: [] as unknown[] })),
      create: vi.fn(async () => {
        const gate = createGates.shift();
        if (gate) await gate.promise;
        minted += 1;
        return { session_id: `sess-new-${minted}`, provider: "anthropic", scaffolds: [], profile_id: "p1" };
      }),
    },
    projects: { setSessionProject: vi.fn(async () => true) },
    profiles: { getActive: vi.fn(async () => null) },
    chat: {
      initAgent: vi.fn(async (_provider: string, _scaffolds: unknown, sessionId: string) => initFor(sessionId)),
      // The production transport: tauriCommands → the native invoke → the
      // Electron invoke envelope (installed below) → main's typed error
      // mapping → the Python bridge's response for this exact request.
      sendMessage: vi.fn((...args: Parameters<typeof wireSendMessage>) => wireSendMessage(...args)),
      injectMessage: vi.fn((...args: Parameters<typeof wireInjectMessage>) => wireInjectMessage(...args)),
      stopSend: vi.fn(async () => ({ stopped: true })),
    },
  };
  const loadMountedSession = vi.fn(async (id: string) => {
    const gate = hydrateGates.get(id);
    if (gate) await gate.promise;
    return initFor(id);
  });
  return {
    runtime,
    running,
    sends,
    hydrateGates,
    sendGates,
    createGates,
    refuseNext,
    loseReplyNext,
    ordinaryErrorAfterAdmitNext,
    injectNext,
    injects,
    loadMountedSession,
  };
}

export type Backend = ReturnType<typeof backend>;

/** One session host wired as SessionRuntimeProvider wires it. */
export function usePane(api: Backend) {
  const [sessionId, setSessionIdState] = useState<string | null>(null);
  const [inFlight, setInFlightState] = useState(false);
  const [, setQueueVersion] = useState(0);
  const refs = useRef<null | {
    store: SessionQueueStore;
    sessionIdRef: { current: string | null };
    inFlightRef: { current: boolean };
    mountedRef: { current: boolean };
    navigationEpochRef: { current: number };
    acceptActiveTurnEventsRef: { current: boolean };
    taskIdRef: { current: string | null };
    lastTurnActivityAtRef: { current: number };
    staleTurnNotRunningCountRef: { current: number };
    toolCallAnchorsRef: { current: Map<string, unknown> };
    backgroundHydrationTimerRef: { current: number | null };
    setBootError: ReturnType<typeof vi.fn>;
    shared: Record<string, unknown>;
  }>(null);
  if (!refs.current) {
    const store = createSessionQueueStore(() => setQueueVersion((v) => v + 1));
    const sessionIdRef = { current: null as string | null };
    const backgroundHydrationTimerRef = { current: null as number | null };
    const shared = {
      acceptActiveTurnEventsRef: { current: false },
      activeProfile: PROFILE,
      activeProfileRef: { current: PROFILE },
      activeTurnOutputStartedRef: { current: false },
      activeTurnModeRef: { current: null },
      adoptSessionProfile: vi.fn(),
      apiMode: "stream",
      apiModeRef: { current: "stream" },
      applySnapshotToolCalls: vi.fn(),
      backgroundHydrationTimerRef,
      clearBackgroundHydrationTimer: () => {
        if (backgroundHydrationTimerRef.current !== null) {
          window.clearTimeout(backgroundHydrationTimerRef.current);
          backgroundHydrationTimerRef.current = null;
        }
      },
      clearStreaming: vi.fn(),
      coldSessionIdsRef: { current: new Set<string>() },
      draftProfileSyncRef: { current: null },
      hydrationPromiseRef: { current: null },
      inFlightRef: { current: false },
      lastTurnActivityAtRef: { current: 0 },
      loadMountedSession: api.loadMountedSession,
      messagesRef: { current: [] as unknown[] },
      mountedRef: { current: false },
      navigationClientIdRef: { current: "client-1" },
      navigationEpochRef: { current: 0 },
      optimisticUserMessagesRef: { current: [] as unknown[] },
      partialChatHydrationSessionRef: { current: null },
      pendingBranchesRef: { current: new Map() },
      pendingDraftProjectIdRef: { current: null as string | null },
      readCachedPactChatState: vi.fn(() => ({ messages: [], toolCalls: [], auxiliaryBubbles: [], rowCount: 0 })),
      refreshActiveProfile: vi.fn(),
      refreshChatFromPactStream: vi.fn(async () => true),
      runtime: api.runtime,
      sessionIdRef,
      sessionQueues: store,
      setActiveProfile: vi.fn(),
      setActiveSessionMeta: vi.fn(),
      setApiMode: vi.fn(),
      setAuxiliaryBubbles: vi.fn(),
      setBootError: vi.fn(),
      setChatHydrationStatus: vi.fn(),
      setChatViewport: vi.fn(),
      setOverseerStatus: vi.fn(),
      setSessionUiState: vi.fn(),
      setInFlight: (next: boolean) => setInFlightState(next),
      setMessages: vi.fn(),
      setOptimisticUserMessages: vi.fn(),
      setProfiles: vi.fn(),
      setReconciledMessages: vi.fn(),
      setSessionId: (id: string | null) => setSessionIdState(id),
      setSnapshot: vi.fn(),
      snapshotRef: { current: null },
      staleTurnNotRunningCountRef: { current: 0 },
      taskIdRef: { current: null as string | null },
      toolCallAnchorsRef: { current: new Map() },
      toolCallsRef: { current: [] as unknown[] },
      updateToolCalls: vi.fn(),
    };
    refs.current = {
      store,
      sessionIdRef,
      inFlightRef: shared.inFlightRef,
      mountedRef: shared.mountedRef,
      navigationEpochRef: shared.navigationEpochRef,
      acceptActiveTurnEventsRef: shared.acceptActiveTurnEventsRef,
      taskIdRef: shared.taskIdRef,
      lastTurnActivityAtRef: shared.lastTurnActivityAtRef,
      staleTurnNotRunningCountRef: shared.staleTurnNotRunningCountRef,
      toolCallAnchorsRef: shared.toolCallAnchorsRef,
      backgroundHydrationTimerRef,
      setBootError: shared.setBootError,
      shared,
    };
  }
  const r = refs.current;
  // As the provider: inFlightRef follows the committed inFlight state.
  useEffect(() => {
    r.inFlightRef.current = inFlight;
  }, [inFlight, r]);
  const activeTurnStateDeps = useRef({
    acceptActiveTurnEventsRef: r.acceptActiveTurnEventsRef,
    lastTurnActivityAtRef: r.lastTurnActivityAtRef,
    staleTurnNotRunningCountRef: r.staleTurnNotRunningCountRef,
    taskIdRef: r.taskIdRef,
    toolCallAnchorsRef: r.toolCallAnchorsRef,
    setInFlight: (next: boolean) => setInFlightState(next),
    clearStreaming: () => {},
  }).current;
  const applyMountedInit = useCallback(
    (init: Parameters<typeof applyInitResult>[0], options: Parameters<typeof applyInitResult>[2] = {}) =>
      applyInitResult(
        init,
        {
          mountedRef: r.mountedRef,
          sessionIdRef: r.sessionIdRef,
          setSessionId: (id: string) => setSessionIdState(id),
          rememberActiveSessionId: () => {},
          setSnapshot: vi.fn(),
          setReconciledMessages: vi.fn(),
          applySnapshotToolCalls: vi.fn(),
          taskIdRef: r.taskIdRef,
          acceptActiveTurnEventsRef: r.acceptActiveTurnEventsRef,
          setInFlight: (next: boolean) => setInFlightState(next),
        },
        options,
      ),
    [r],
  );
  const localSessionResetDeps = useRef({
    ...r.shared,
    setInFlight: (next: boolean) => setInFlightState(next),
  }).current;
  // The pane shows (and edits) only the queue of the session it shows.
  const pending = r.store.get(sessionQueueKey(sessionId, r.navigationEpochRef.current));
  const turn = useSessionTurnActions({
    ...r.shared,
    activeTurnStateDeps,
    applyMountedInit,
    inFlight,
    pending,
  });
  const nav = useSessionNavigationActions({
    ...r.shared,
    activeTurnStateDeps,
    applyMountedInit,
    localSessionResetDeps,
  });
  return { sessionId, pending, turn, nav, r };
}

export type Pane = ReturnType<typeof usePane>;

/** Test helpers over one pane: production navigation, turn completion and
 *  composer submits, with timers and promises let run. */
export function driver(api: Backend, pane: () => Pane) {
  /** Let timers (background hydration, drain poll) and promises run. */
  const settle = async (ms = 50) => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  };
  /** Production session selection (rail / tab click). */
  const open = async (id: string) => {
    await act(async () => {
      await pane().nav.loadSessionAction(id);
    });
    await settle();
  };
  /** The turn of `id` ends in the backend; the pane hears turn_complete only
   *  when it shows `id` (as the event subscription filters by session). */
  const finish = async (id: string) => {
    api.running.delete(id);
    if (pane().r.sessionIdRef.current === id) {
      act(() => {
        clearActiveTurnState(
          {
            acceptActiveTurnEventsRef: pane().r.acceptActiveTurnEventsRef,
            lastTurnActivityAtRef: pane().r.lastTurnActivityAtRef,
            staleTurnNotRunningCountRef: pane().r.staleTurnNotRunningCountRef,
            taskIdRef: pane().r.taskIdRef,
            setInFlight: pane().r.shared.setInFlight as (next: boolean) => void,
          },
          { sessionId: id },
        );
      });
    }
    await settle(400);
  };
  /** A composer submit; the send runs on while the test goes on. */
  const send = async (text: string) => {
    await act(async () => {
      void pane().turn.send(text).catch(() => undefined);
    });
    await settle();
  };
  /** A submit whose outcome the test reads (resolved or the rejection). */
  const submit = async (text: string) => {
    let outcome: unknown = "pending";
    await act(async () => {
      void pane().turn.send(text).then(
        () => (outcome = "sent"),
        (error: unknown) => (outcome = error),
      );
    });
    await settle();
    return outcome;
  };
  const queueOf = (key: string) => pane().r.store.get(key) as PendingMessage[];
  const ids = (rows: PendingMessage[]) => rows.map((row) => row.content);
  const sentTo = (id: string) => api.sends.filter((s) => s.sessionId === id).map((s) => s.text);
  return { pane, settle, open, finish, send, submit, queueOf, ids, sentTo };
}

export function mount(api: Backend) {
  const view = renderHook(() => usePane(api));
  return { view, ...driver(api, () => view.result.current) };
}
