// @vitest-environment jsdom
//
// T-969: every session action writes pane state only in the pane visit it
// started in. Each case starts an action on session A, moves the pane to B
// while the action's await is held (the navigation epoch advances and the
// pane's session changes, as production navigation does), settles the await,
// and checks that B's pane state is untouched while A's work still goes to A.
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("./lifecycle", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./lifecycle")>()),
  armActiveTurn: (deps: { acceptActiveTurnEventsRef: { current: boolean } }) => {
    deps.acceptActiveTurnEventsRef.current = true;
  },
}));

import { useSessionTurnActions } from "./useSessionTurnActions";
import { createSessionQueueStore } from "./sessionQueueStore";
import { toolCallAnchorKey } from "./tools";
import type { PendingMessage } from "./types";

type Deferred<T> = { promise: Promise<T>; resolve(value: T): void; reject(error: Error): void };
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const INIT = { session_id: "sess-a", provider: "anthropic", running: false, snapshot: { messages: [] }, agent_id: "agent" };

function harness(options: { sessionId: string; mounted: boolean }) {
  // The host's session queue store, as SessionRuntimeProvider holds it.
  const queues = createSessionQueueStore(() => {});
  const runtime = {
    sessions: { create: vi.fn() },
    projects: { setSessionProject: vi.fn(async () => true) },
    chat: {
      initAgent: vi.fn(async () => INIT),
      sendMessage: vi.fn(async (): Promise<{ task_id: string }> => ({ task_id: "task-a" })),
      continueSession: vi.fn(async (): Promise<{ task_id: string }> => ({ task_id: "task-a" })),
      injectMessage: vi.fn(async () => ({ queued: true })),
      stopSend: vi.fn(async () => ({ stopped: true })),
    },
    scaffolds: { invoke: vi.fn(async () => ({ result: "ok", snapshot: null as unknown })) },
  };
  const deps = {
    acceptActiveTurnEventsRef: { current: false },
    activeProfile: { profile_id: "p1", bundle: { provider: "anthropic", scaffolds: [] } },
    activeProfileRef: { current: { profile_id: "p1", bundle: { provider: "anthropic", scaffolds: [] } } },
    activeTurnOutputStartedRef: { current: false },
    activeTurnModeRef: { current: null },
    activeTurnStateDeps: { acceptActiveTurnEventsRef: { current: false }, staleTurnNotRunningCountRef: { current: 0 }, taskIdRef: { current: null } },
    adoptSessionProfile: vi.fn(),
    apiMode: "stream",
    applyMountedInit: vi.fn(),
    applySnapshotToolCalls: vi.fn(),
    clearBackgroundHydrationTimer: vi.fn(),
    clearStreaming: vi.fn(),
    coldSessionIdsRef: { current: new Set<string>() },
    draftProfileSyncRef: { current: null },
    inFlight: false,
    inFlightRef: { current: false },
    lastTurnActivityAtRef: { current: 0 },
    loadMountedSession: vi.fn(async () => INIT),
    messagesRef: { current: [] },
    mountedRef: { current: options.mounted },
    navigationClientIdRef: { current: "client-1" },
    navigationEpochRef: { current: 1 },
    optimisticUserMessagesRef: { current: [] },
    partialChatHydrationSessionRef: { current: null },
    pendingDraftProjectIdRef: { current: null },
    pendingBranchesRef: { current: new Map<string, Promise<void>>() },
    pending: [],
    runtime,
    sessionIdRef: { current: options.sessionId as string | null },
    sessionQueues: queues,
    setActiveSessionMeta: vi.fn(),
    setBootError: vi.fn(),
    setInFlight: vi.fn(),
    setReconciledMessages: vi.fn(),
    setSessionId: vi.fn(),
    setSnapshot: vi.fn(),
    setOptimisticUserMessages: vi.fn(),
    taskIdRef: { current: null as string | null },
    toolCallAnchorsRef: { current: new Map() },
  };
  deps.activeTurnStateDeps.acceptActiveTurnEventsRef = deps.acceptActiveTurnEventsRef;
  const view = renderHook(
    // The pane's shown session drives a re-render, as the provider's does.
    (_props: { sessionId: string | null }) => useSessionTurnActions({ ...deps }),
    { initialProps: { sessionId: options.sessionId as string | null } },
  );
  /** Production navigation: a new epoch, the pane on another session (no
   *  queue is cleared or moved); B's own turn may be running. */
  const navigateTo = (sessionId: string, bRunning = true) => {
    deps.navigationEpochRef.current += 1;
    deps.sessionIdRef.current = sessionId;
    deps.mountedRef.current = true;
    deps.taskIdRef.current = bRunning ? "task-b" : null;
    deps.acceptActiveTurnEventsRef.current = bRunning;
    view.rerender({ sessionId });
    for (const spy of [deps.setBootError, deps.setInFlight, deps.clearStreaming, deps.applyMountedInit, deps.setSnapshot]) {
      spy.mockClear();
    }
  };
  /** B's pane state must be exactly as navigation left it. */
  const expectBUntouched = () => {
    expect(deps.setBootError).not.toHaveBeenCalled();
    expect(deps.setInFlight).not.toHaveBeenCalled();
    expect(deps.clearStreaming).not.toHaveBeenCalled();
    expect(deps.applyMountedInit).not.toHaveBeenCalled();
    expect(deps.taskIdRef.current).toBe("task-b");
    expect(deps.acceptActiveTurnEventsRef.current).toBe(true);
  };
  return { deps, runtime, queues, view, navigateTo, expectBUntouched, actions: () => view.result.current };
}

describe("session actions settle into the pane visit they started in, never into B", () => {
  it("pending branch: a send waiting on A's branch is abandoned once the pane moved to B (nothing sent to B)", async () => {
    const h = harness({ sessionId: "sess-a", mounted: true });
    const branch = deferred<void>();
    h.deps.pendingBranchesRef.current.set("sess-a", branch.promise);
    let sent!: Promise<unknown>;
    await act(async () => {
      sent = h.actions().send("text A").catch((error: unknown) => error);
    });
    h.navigateTo("sess-b");
    await act(async () => {
      branch.resolve();
      await sent;
    });
    expect(h.runtime.chat.sendMessage).not.toHaveBeenCalled();
    expect(await sent).toBeInstanceOf(Error);
    h.expectBUntouched();
  });

  it("existing-session load: A's send still goes to A by id, without mounting A into B", async () => {
    const h = harness({ sessionId: "sess-a", mounted: false });
    const load = deferred<typeof INIT>();
    h.deps.loadMountedSession.mockImplementationOnce(() => load.promise);
    let sent!: Promise<unknown>;
    await act(async () => {
      sent = h.actions().send("text A");
    });
    h.navigateTo("sess-b");
    await act(async () => {
      load.resolve(INIT);
      await sent;
    });
    expect(h.runtime.chat.sendMessage).toHaveBeenCalledTimes(1);
    expect((h.runtime.chat.sendMessage.mock.calls as unknown as unknown[][])[0]!.slice(0, 3)).toEqual([
      "text A",
      "stream",
      "sess-a",
    ]);
    h.expectBUntouched();
  });

  it("continueSession, mount await: A is not mounted into B and A's continue is not sent", async () => {
    const h = harness({ sessionId: "sess-a", mounted: false });
    const load = deferred<typeof INIT>();
    h.deps.loadMountedSession.mockImplementationOnce(() => load.promise);
    let continued!: Promise<unknown>;
    await act(async () => {
      continued = h.actions().continueSession();
    });
    h.navigateTo("sess-b");
    await act(async () => {
      load.resolve(INIT);
      await continued;
    });
    expect(h.runtime.chat.continueSession).not.toHaveBeenCalled();
    h.expectBUntouched();
  });

  it("continueSession, backend await: A's continue ack takes no task or anchor in B", async () => {
    const h = harness({ sessionId: "sess-a", mounted: true });
    const ack = deferred<{ task_id: string }>();
    h.runtime.chat.continueSession.mockImplementationOnce(() => ack.promise);
    let continued!: Promise<unknown>;
    await act(async () => {
      continued = h.actions().continueSession();
    });
    h.navigateTo("sess-b");
    await act(async () => {
      ack.resolve({ task_id: "task-a" });
      await continued;
    });
    expect(h.deps.toolCallAnchorsRef.current.has(toolCallAnchorKey("sess-a", "task-a"))).toBe(false);
    h.expectBUntouched();
  });

  it("continueSession, backend refusal: A's error and running state never reach B", async () => {
    const h = harness({ sessionId: "sess-a", mounted: true });
    const ack = deferred<{ task_id: string }>();
    h.runtime.chat.continueSession.mockImplementationOnce(() => ack.promise);
    let continued!: Promise<unknown>;
    await act(async () => {
      continued = h.actions().continueSession();
    });
    h.navigateTo("sess-b");
    await act(async () => {
      ack.reject(new Error("continue refused"));
      await continued;
    });
    h.expectBUntouched();
  });

  it("sendQueuedNow: A's unsent queued messages stay in A's queue (held, in order), never in B's", async () => {
    const h = harness({ sessionId: "sess-a", mounted: true });
    const m1: PendingMessage = { id: "q1", content: "queued one", timestamp: 1 } as PendingMessage;
    const m2: PendingMessage = { id: "q2", content: "queued two", timestamp: 2 } as PendingMessage;
    h.queues.update("sess-a", () => [m1, m2]);
    const inject = deferred<{ queued: boolean }>();
    h.runtime.chat.injectMessage.mockImplementationOnce(() => inject.promise);
    let flushed!: Promise<unknown>;
    await act(async () => {
      flushed = h.actions().sendQueuedNow();
    });
    expect(h.runtime.chat.injectMessage).toHaveBeenCalledWith("queued one", "now", "sess-a");
    // Rows stay in A's queue until the runtime confirms them.
    expect(h.queues.get("sess-a").map((m) => m.id)).toEqual(["q1", "q2"]);
    h.navigateTo("sess-b");
    await act(async () => {
      inject.reject(new Error("inject refused"));
      await flushed;
    });
    // B's queue is B's own (empty).
    expect(h.queues.get("sess-b")).toEqual([]);
    // A's queue holds the failed row and the unsent one behind it.
    expect(h.queues.get("sess-a").map((m) => [m.id, m.state ?? "queued"])).toEqual([
      ["q1", "failed"],
      ["q2", "queued"],
    ]);
    expect(h.runtime.chat.injectMessage).toHaveBeenCalledTimes(1);
  });

  it("sendQueuedNow: confirmed rows leave A's queue even when the pane moved to B meanwhile", async () => {
    const h = harness({ sessionId: "sess-a", mounted: true });
    const m1: PendingMessage = { id: "q1", content: "queued one", timestamp: 1 } as PendingMessage;
    h.queues.update("sess-a", () => [m1]);
    h.queues.update("sess-b", () => [{ id: "b1", content: "b queued", timestamp: 3 } as PendingMessage]);
    const inject = deferred<{ queued: boolean }>();
    h.runtime.chat.injectMessage.mockImplementationOnce(() => inject.promise);
    let flushed!: Promise<unknown>;
    await act(async () => {
      flushed = h.actions().sendQueuedNow();
    });
    h.navigateTo("sess-b");
    await act(async () => {
      inject.resolve({ queued: true });
      await flushed;
    });
    expect(h.queues.get("sess-a")).toEqual([]);
    expect(h.queues.get("sess-b").map((m) => m.id)).toEqual(["b1"]);
  });

  it("stop: aimed at the captured session A; the local clear happens only in A's visit, never in B", async () => {
    const h = harness({ sessionId: "sess-a", mounted: true });
    h.deps.taskIdRef.current = "task-a";
    const stopped = deferred<{ stopped: boolean }>();
    h.runtime.chat.stopSend.mockImplementationOnce(() => stopped.promise);
    let stopping!: Promise<unknown>;
    await act(async () => {
      stopping = h.actions().stop();
    });
    expect(h.runtime.chat.stopSend).toHaveBeenCalledWith("sess-a");
    h.navigateTo("sess-b");
    await act(async () => {
      stopped.resolve({ stopped: true });
      await stopping;
    });
    h.expectBUntouched();
  });

  it("stop: A→B→A then a new send; the old Stop reply removes only the stopped turn's anchors, not the new one", async () => {
    const h = harness({ sessionId: "sess-a", mounted: true });
    h.deps.taskIdRef.current = "task-a";
    const stoppedPending = { messageId: "old", messageCount: 1 };
    const stoppedTask = { messageId: "old", messageCount: 1 };
    h.deps.toolCallAnchorsRef.current.set(toolCallAnchorKey("sess-a", null), stoppedPending);
    h.deps.toolCallAnchorsRef.current.set(toolCallAnchorKey("sess-a", "task-a"), stoppedTask);
    const stopped = deferred<{ stopped: boolean }>();
    h.runtime.chat.stopSend.mockImplementationOnce(() => stopped.promise);
    let stopping!: Promise<unknown>;
    await act(async () => {
      stopping = h.actions().stop();
    });
    h.navigateTo("sess-b");
    h.navigateTo("sess-a", false);
    // A new send in the new A visit installs its own pending anchor.
    const nextSend = deferred<{ task_id: string }>();
    h.runtime.chat.sendMessage.mockImplementationOnce(() => nextSend.promise);
    let sending!: Promise<unknown>;
    await act(async () => {
      sending = h.actions().send("next A");
    });
    const fresh = h.deps.toolCallAnchorsRef.current.get(toolCallAnchorKey("sess-a", null));
    expect(fresh).toBeDefined();
    expect(fresh).not.toBe(stoppedPending);
    await act(async () => {
      stopped.resolve({ stopped: true });
      await stopping;
    });
    expect(h.deps.toolCallAnchorsRef.current.get(toolCallAnchorKey("sess-a", null))).toBe(fresh);
    expect(h.deps.toolCallAnchorsRef.current.has(toolCallAnchorKey("sess-a", "task-a"))).toBe(false);
    await act(async () => {
      nextSend.resolve({ task_id: "task-a2" });
      await sending;
    });
  });

  it("invokeScaffoldAction, mount await: throws instead of mounting A into B, and does not invoke", async () => {
    const h = harness({ sessionId: "sess-a", mounted: false });
    const load = deferred<typeof INIT>();
    h.deps.loadMountedSession.mockImplementationOnce(() => load.promise);
    let invoked!: Promise<unknown>;
    await act(async () => {
      invoked = h.actions().invokeScaffoldAction("todo", "list").catch((error: unknown) => error);
    });
    h.navigateTo("sess-b");
    await act(async () => {
      load.resolve(INIT);
      await invoked;
    });
    expect(await invoked).toBeInstanceOf(Error);
    expect(h.runtime.scaffolds.invoke).not.toHaveBeenCalled();
    h.expectBUntouched();
  });

  it("invokeScaffoldAction, invoke await: A's snapshot is not written into B", async () => {
    const h = harness({ sessionId: "sess-a", mounted: true });
    const result = deferred<{ result: string; snapshot: unknown }>();
    h.runtime.scaffolds.invoke.mockImplementationOnce(() => result.promise);
    let invoked!: Promise<unknown>;
    await act(async () => {
      invoked = h.actions().invokeScaffoldAction("todo", "list");
    });
    h.navigateTo("sess-b");
    await act(async () => {
      result.resolve({ result: "ok", snapshot: { messages: [{ id: "a-1" }] } });
      await invoked;
    });
    expect(h.deps.setSnapshot).not.toHaveBeenCalled();
    expect(h.deps.setReconciledMessages).not.toHaveBeenCalled();
    h.expectBUntouched();
  });
});
