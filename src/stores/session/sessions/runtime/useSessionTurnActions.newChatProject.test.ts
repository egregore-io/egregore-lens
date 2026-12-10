// @vitest-environment jsdom
//
// T-969: a new chat started with a project chosen records that project on
// the new session. projects.set_session_project answers `true` (the real
// wire result, not session meta); only the new session's own meta takes the
// confirmed project_id, no other session's meta changes, and a refusal leaves
// the meta as it was.
import { renderHook, act } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("./lifecycle", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./lifecycle")>()),
  armActiveTurn: (deps: { acceptActiveTurnEventsRef: { current: boolean } }) => {
    deps.acceptActiveTurnEventsRef.current = true;
  },
}));

import { useSessionTurnActions } from "./useSessionTurnActions";
import { createSessionQueueStore } from "./sessionQueueStore";

type Meta = { id: string; project_id: string | null; title?: string };

function harness(options: {
  initialMeta: Meta | null;
  /** What the provider adopts as active meta once the session exists. */
  adoptedMeta?: (sessionId: string) => Meta | null;
  setSessionProject: (sessionId: string, options: { project_id: string | null }) => Promise<unknown>;
}) {
  let activeMeta: Meta | null = options.initialMeta;
  const setActiveSessionMeta = vi.fn((next: Meta | null | ((prev: Meta | null) => Meta | null)) => {
    activeMeta = typeof next === "function" ? next(activeMeta) : next;
  });
  const runtime = {
    sessions: {
      create: vi.fn(async () => ({
        session_id: "sess-new",
        provider: "anthropic",
        scaffolds: [],
        profile_id: "p1",
      })),
    },
    projects: { setSessionProject: vi.fn(options.setSessionProject) },
    chat: {
      initAgent: vi.fn(async () => ({
        session_id: "sess-new",
        provider: "anthropic",
        running: false,
        snapshot: { messages: [] },
      })),
      sendMessage: vi.fn(async () => ({ task_id: "task-1" })),
    },
  };
  const deps = {
    acceptActiveTurnEventsRef: { current: false },
    activeProfile: { profile_id: "p1" },
    activeProfileRef: {
      current: { profile_id: "p1", bundle: { provider: "anthropic", scaffolds: [] } },
    },
    activeTurnOutputStartedRef: { current: false },
    activeTurnModeRef: { current: null },
    activeTurnStateDeps: {
      acceptActiveTurnEventsRef: { current: false },
      staleTurnNotRunningCountRef: { current: 0 },
      taskIdRef: { current: null },
    },
    adoptSessionProfile: vi.fn((created: { session_id: string }) => {
      if (options.adoptedMeta) activeMeta = options.adoptedMeta(created.session_id);
    }),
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
    loadMountedSession: vi.fn(),
    messagesRef: { current: [] },
    mountedRef: { current: false },
    navigationClientIdRef: { current: "client-1" },
    navigationEpochRef: { current: 1 },
    optimisticUserMessagesRef: { current: [] },
    partialChatHydrationSessionRef: { current: null },
    pendingDraftProjectIdRef: { current: "proj-lens" as string | null },
    pendingBranchesRef: { current: new Map() },
    pending: [],
    sessionQueues: createSessionQueueStore(() => {}),
    runtime,
    sessionIdRef: { current: null as string | null },
    setActiveSessionMeta,
    setBootError: vi.fn(),
    setInFlight: vi.fn(),
    setReconciledMessages: vi.fn(),
    setSessionId: vi.fn(),
    setSnapshot: vi.fn(),
    setOptimisticUserMessages: vi.fn(),
    taskIdRef: { current: null },
    toolCallAnchorsRef: { current: new Map() },
  };
  // The hook reads the same refs the turn state arms.
  deps.activeTurnStateDeps.acceptActiveTurnEventsRef = deps.acceptActiveTurnEventsRef;
  const { result } = renderHook(() => useSessionTurnActions(deps));
  return {
    runtime,
    setActiveSessionMeta,
    meta: () => activeMeta,
    send: (text: string) => result.current.send(text),
  };
}

describe("a new chat started with a project chosen (real wire ack: `true`)", () => {
  it("records the confirmed project on the new session's own meta", async () => {
    const h = harness({
      initialMeta: null,
      adoptedMeta: (sessionId) => ({ id: sessionId, project_id: null, title: "New" }),
      setSessionProject: async () => true,
    });
    await act(async () => {
      await h.send("hello");
    });
    expect(h.runtime.projects.setSessionProject).toHaveBeenCalledWith("sess-new", {
      project_id: "proj-lens",
    });
    expect(h.meta()).toEqual({ id: "sess-new", project_id: "proj-lens", title: "New" });
    // The ack itself is never stored as meta.
    expect(h.setActiveSessionMeta).not.toHaveBeenCalledWith(true);
  });

  it("changes no other session's meta", async () => {
    const other: Meta = { id: "sess-other", project_id: "proj-old", title: "Other" };
    const h = harness({
      initialMeta: other,
      setSessionProject: async () => true,
    });
    await act(async () => {
      await h.send("hello");
    });
    expect(h.runtime.projects.setSessionProject).toHaveBeenCalledWith("sess-new", {
      project_id: "proj-lens",
    });
    expect(h.meta()).toBe(other);
    expect(h.meta()).toEqual({ id: "sess-other", project_id: "proj-old", title: "Other" });
  });

  it("leaves the meta unchanged when the backend refuses", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const h = harness({
      initialMeta: null,
      adoptedMeta: (sessionId) => ({ id: sessionId, project_id: null, title: "New" }),
      setSessionProject: async () => {
        throw new Error("project not found: proj-lens");
      },
    });
    await act(async () => {
      await h.send("hello");
    });
    expect(h.meta()).toEqual({ id: "sess-new", project_id: null, title: "New" });
    expect(h.setActiveSessionMeta).not.toHaveBeenCalled();
    // The turn itself still goes out.
    expect(h.runtime.chat.sendMessage).toHaveBeenCalled();
    errors.mockRestore();
  });
});
