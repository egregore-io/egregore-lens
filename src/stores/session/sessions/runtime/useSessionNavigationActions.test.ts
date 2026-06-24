// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest";

// Minimal deps to exercise newChat in isolation.
// useSessionNavigationActions accepts a plain `deps` record and is @ts-nocheck,
// so we can pass a minimal mock without satisfying all 50+ dep fields.

import { useSessionNavigationActions } from "./useSessionNavigationActions";
import { sessionManager } from "@/stores/session/store/sessionManager";
import { useSessionStore } from "@/stores/session/store/sessionStore";

// Since useSessionNavigationActions uses useCallback internally, we call it
// inside a React render via renderHook.
import { renderHook, act } from "@testing-library/react";

function makeDeps(overrides: Record<string, unknown> = {}) {
  const sessionIdRef = { current: "old-session-id" };
  const pendingDraftProjectIdRef = { current: null as string | null };

  // Fields that resetLocalSessionState reads for the options we pass to it.
  const localSessionResetDeps = {
    sessionIdRef,
    setSessionId: vi.fn(),
    setMessages: vi.fn(),
    setOptimisticUserMessages: vi.fn(),
    setPending: vi.fn(),
    setInFlight: vi.fn(),
    setBootError: vi.fn(),
    setSnapshot: vi.fn(),
    setChatHydrationStatus: vi.fn(),
    setChatViewport: vi.fn(),
    setSessionUiState: vi.fn(),
    setOverseerStatus: vi.fn(),
    setActiveSessionMeta: vi.fn(),
    setQueuedAgentContextPaths: vi.fn(),
    setQueuedAgentContextRemovalPaths: vi.fn(),
    updateToolCalls: vi.fn(),
    clearStreaming: vi.fn(),
    // Refs accessed by resetLocalSessionState
    acceptActiveTurnEventsRef: { current: false },
    messagesRef: { current: [] as unknown[] },
    mountedRef: { current: false },
    optimisticUserMessagesRef: { current: [] as unknown[] },
    pendingRef: { current: [] as unknown[] },
    queuedAgentContextPathsRef: { current: new Set<string>() },
    queuedAgentContextRemovalPathsRef: { current: new Set<string>() },
    snapshotRef: { current: null },
    staleTurnNotRunningCountRef: { current: 0 },
    taskIdRef: { current: null },
  };

  return {
    sessionIdRef,
    pendingDraftProjectIdRef,
    localSessionResetDeps,
    // Runtime — sessions.create must NOT be called by newChat after this change
    runtime: {
      sessions: {
        create: vi
          .fn()
          .mockRejectedValue(
            new Error("sessions.create must not be called by newChat"),
          ),
      },
      profiles: {
        getActive: vi.fn(),
      },
    },
    // Other deps stubbed as no-ops / empty refs so the hook can initialize
    activeProfile: null,
    activeProfileRef: { current: null },
    activeTurnOutputStartedRef: { current: false },
    apiModeRef: { current: "call" },
    applyMountedInit: vi.fn(),
    applySnapshotToolCalls: vi.fn(),
    clearBackgroundHydrationTimer: vi.fn(),
    clearStreaming: vi.fn(),
    coldSessionIdsRef: { current: new Set<string>() },
    draftProfileSyncRef: { current: null },
    hydrationPromiseRef: { current: null },
    inFlightRef: { current: false },
    loadMountedSession: vi.fn(),
    messagesRef: { current: [] as unknown[] },
    mountedRef: { current: false },
    navigationClientIdRef: { current: "client-1" },
    navigationEpochRef: { current: 0 },
    optimisticUserMessagesRef: { current: [] as unknown[] },
    partialChatHydrationSessionRef: { current: null },
    pendingBranchesRef: { current: new Map<string, Promise<void>>() },
    readonlyBranchViewRef: { current: null },
    refreshActiveProfile: vi.fn(),
    refreshChatFromPactStream: vi.fn(),
    setActiveProfile: vi.fn(),
    setActiveSessionMeta: vi.fn(),
    setApiMode: vi.fn(),
    setAuxiliaryBubbles: vi.fn(),
    setBootError: vi.fn(),
    setChatHydrationStatus: vi.fn(),
    setInFlight: vi.fn(),
    setMessages: vi.fn(),
    setOptimisticUserMessages: vi.fn(),
    setProfiles: vi.fn(),
    setReadonlyBranchView: vi.fn(),
    setReconciledMessages: vi.fn(),
    setSessionId: vi.fn(),
    setSnapshot: vi.fn(),
    taskIdRef: { current: null },
    toolCallAnchorsRef: { current: new Map() },
    toolCallsRef: { current: [] as unknown[] },
    updateToolCalls: vi.fn(),
    backgroundHydrationTimerRef: { current: null },
    ...overrides,
  };
}

describe("useSessionNavigationActions.newChat", () => {
  it("does NOT call runtime.sessions.create", () => {
    const deps = makeDeps();
    const { result } = renderHook(() => useSessionNavigationActions(deps));
    act(() => {
      result.current.newChat();
    });
    expect(deps.runtime.sessions.create).not.toHaveBeenCalled();
  });

  it("resets sessionId to null via localSessionResetDeps.setSessionId", () => {
    const deps = makeDeps();
    const { result } = renderHook(() => useSessionNavigationActions(deps));
    act(() => {
      result.current.newChat();
    });
    expect(deps.localSessionResetDeps.setSessionId).toHaveBeenCalledWith(null);
  });

  it("stores projectId in pendingDraftProjectIdRef", () => {
    const deps = makeDeps();
    const { result } = renderHook(() => useSessionNavigationActions(deps));
    act(() => {
      result.current.newChat({ projectId: "proj-123" });
    });
    expect(deps.pendingDraftProjectIdRef.current).toBe("proj-123");
  });

  it("stores null projectId when no options passed", () => {
    const deps = makeDeps();
    const { result } = renderHook(() => useSessionNavigationActions(deps));
    act(() => {
      result.current.newChat();
    });
    expect(deps.pendingDraftProjectIdRef.current).toBeNull();
  });

  it("clears the draft model override so a fresh chat shows the profile's model", () => {
    // Seed a draft-slot model override, as if a prior draft had deviated.
    sessionManager.patch("__draft__", {
      model: { provider: "anthropic:claude", reasoningEffort: "auto" },
    });
    const deps = makeDeps();
    const { result } = renderHook(() => useSessionNavigationActions(deps));
    act(() => {
      result.current.newChat();
    });
    // The override is gone → the resolver falls through to the profile.
    expect(useSessionStore.getState().sessions["__draft__"]?.model).toBeNull();
  });

  it("dispatches lens:new-chat-requested with outgoingSessionId", () => {
    const deps = makeDeps();
    const events: CustomEvent[] = [];
    const handler = (e: Event) => events.push(e as CustomEvent);
    window.addEventListener("lens:new-chat-requested", handler);
    const { result } = renderHook(() => useSessionNavigationActions(deps));
    act(() => {
      result.current.newChat({ projectId: "p1" });
    });
    window.removeEventListener("lens:new-chat-requested", handler);
    expect(events).toHaveLength(1);
    expect(events[0].detail.outgoingSessionId).toBe("old-session-id");
    expect(events[0].detail.projectId).toBe("p1");
  });

  it("does NOT dispatch lens:new-chat-created", () => {
    const deps = makeDeps();
    const events: CustomEvent[] = [];
    const handler = (e: Event) => events.push(e as CustomEvent);
    window.addEventListener("lens:new-chat-created", handler);
    const { result } = renderHook(() => useSessionNavigationActions(deps));
    act(() => {
      result.current.newChat();
    });
    window.removeEventListener("lens:new-chat-created", handler);
    expect(events).toHaveLength(0);
  });
});
