// @vitest-environment jsdom
import { beforeEach, describe, it, expect, vi } from "vitest";

const { toastSpy } = vi.hoisted(() => ({
  toastSpy: vi.fn(),
}));

vi.mock("@/stores/toasts", () => ({
  toast: toastSpy,
}));

// Minimal deps to exercise newChat in isolation.
// useSessionNavigationActions accepts a plain `deps` record and is @ts-nocheck,
// so we can pass a minimal mock without satisfying all 50+ dep fields.

import { useSessionNavigationActions } from "./useSessionNavigationActions";
import { restoreRememberedActiveSessionOnBoot } from "./restoreRememberedSession";
import { useSessionStore } from "@/stores/session/store/sessionStore";

// Since useSessionNavigationActions uses useCallback internally, we call it
// inside a React render via renderHook.
import { renderHook, act, waitFor } from "@testing-library/react";

beforeEach(() => {
  toastSpy.mockClear();
});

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
    updateToolCalls: vi.fn(),
    clearStreaming: vi.fn(),
    // Refs accessed by resetLocalSessionState
    acceptActiveTurnEventsRef: { current: false },
    messagesRef: { current: [] as unknown[] },
    mountedRef: { current: false },
    optimisticUserMessagesRef: { current: [] as unknown[] },
    pendingRef: { current: [] as unknown[] },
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
    loadMountedSession: vi.fn(async () => ({})),
    messagesRef: { current: [] as unknown[] },
    mountedRef: { current: false },
    navigationClientIdRef: { current: "client-1" },
    navigationEpochRef: { current: 0 },
    optimisticUserMessagesRef: { current: [] as unknown[] },
    partialChatHydrationSessionRef: { current: null },
    pendingBranchesRef: { current: new Map<string, Promise<void>>() },
    refreshActiveProfile: vi.fn(),
    refreshChatFromPactStream: vi.fn(),
    readCachedPactChatState: vi.fn(() => ({
      messages: [],
      toolCalls: [],
      auxiliaryBubbles: [],
      rowCount: 0,
    })),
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
    setReconciledMessages: vi.fn(),
    setSessionId: vi.fn(),
    setSnapshot: vi.fn(),
    snapshotRef: { current: null },
    taskIdRef: { current: null },
    toolCallAnchorsRef: { current: new Map() },
    toolCallsRef: { current: [] as unknown[] },
    updateToolCalls: vi.fn(),
    backgroundHydrationTimerRef: { current: null },
    ...overrides,
  };
}

describe("useSessionNavigationActions.loadSessionAction", () => {
  it("paints a warm PACT viewport before requesting its after-cursor repair", async () => {
    const cachedMessage = {
      id: "cached-1",
      role: "assistant",
      content: "cached row",
      timestamp: 1,
    };
    const refreshChatFromPactStream = vi.fn(async () => true);
    const readCachedPactChatState = vi.fn(() => ({
      messages: [cachedMessage],
      toolCalls: [],
      auxiliaryBubbles: [],
      rowCount: 1,
    }));
    const deps = makeDeps({
      runtime: {
        sessions: {
          list: vi.fn(async () => ({
            sessions: [
              {
                id: "warm-session",
                title: "Warm",
                provider: "test",
                scaffolds: [],
                created_at: 1,
                updated_at: 1,
              },
            ],
          })),
        },
      },
      readCachedPactChatState,
      refreshChatFromPactStream,
    });
    const { result } = renderHook(() => useSessionNavigationActions(deps));

    await act(async () => {
      await result.current.loadSessionAction("warm-session");
    });

    expect(readCachedPactChatState).toHaveBeenCalledWith("warm-session");
    expect(deps.setMessages).toHaveBeenCalledWith([cachedMessage]);
    expect(deps.setMessages).not.toHaveBeenCalledWith([]);
    expect(deps.setChatHydrationStatus).toHaveBeenCalledWith("idle");
    expect(refreshChatFromPactStream).toHaveBeenCalledWith(
      "warm-session",
      "load-session",
    );
  });
});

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

  it("seeds the draft profile from the active profile (the model follows the profile)", () => {
    const profile = {
      profile_id: "p1",
      bundle: { provider: "deepseek-v4-flash", name: "DS Flash" },
    } as unknown as import("@/runtime/types/profiles").ActiveProfileResult;
    const deps = makeDeps({ activeProfileRef: { current: profile } });
    const { result } = renderHook(() => useSessionNavigationActions(deps));
    act(() => {
      result.current.newChat();
    });
    // No model override exists anymore — the draft carries the active profile, so the
    // model is ALWAYS that profile's provider (single source of truth).
    expect(
      useSessionStore.getState().sessions["__draft__"]?.profile?.bundle.provider,
    ).toBe("deepseek-v4-flash");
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

describe("useSessionNavigationActions.switchProfile", () => {
  it("surfaces apply failures before rejecting", async () => {
    const deps = makeDeps({
      runtime: {
        profiles: {
          apply: vi.fn().mockRejectedValue(new Error("apply exploded")),
          getActive: vi.fn(),
        },
      },
    });
    const { result } = renderHook(() => useSessionNavigationActions(deps));

    await expect(result.current.switchProfile("bad-profile")).rejects.toThrow(
      "apply exploded",
    );

    expect(deps.setBootError).toHaveBeenCalledWith(
      "Profile switch failed: apply exploded",
    );
    expect(toastSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "error",
        message: "Profile switch failed: apply exploded",
      }),
    );
  });

  it("surfaces getActive failures after apply before rejecting", async () => {
    const deps = makeDeps({
      runtime: {
        profiles: {
          apply: vi.fn().mockResolvedValue({ session_id: "session-1" }),
          getActive: vi.fn().mockRejectedValue(new Error("active exploded")),
        },
      },
    });
    const { result } = renderHook(() => useSessionNavigationActions(deps));

    await expect(result.current.switchProfile("bad-profile")).rejects.toThrow(
      "active exploded",
    );

    expect(deps.applyMountedInit).toHaveBeenCalledWith(
      { session_id: "session-1" },
      expect.objectContaining({
        toolCalls: { source: "switch-profile" },
      }),
    );
    expect(deps.setBootError).toHaveBeenCalledWith(
      "Profile switch failed: active exploded",
    );
    expect(toastSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "error",
        message: "Profile switch failed: active exploded",
      }),
    );
  });
});

describe("useSessionNavigationActions lifecycle guards", () => {
  it("does not reserve a branch while a turn is in flight", async () => {
    const reserveBranch = vi.fn().mockResolvedValue({});
    const deps = makeDeps({
      inFlightRef: { current: true },
      runtime: {
        sessions: {
          create: vi.fn(),
          reserveBranch,
        },
        profiles: {
          getActive: vi.fn(),
        },
      },
    });
    const { result } = renderHook(() => useSessionNavigationActions(deps));

    await expect(result.current.branchFromMessageAction(1)).rejects.toThrow(
      "Stop the running turn before branching this session.",
    );

    expect(reserveBranch).not.toHaveBeenCalled();
  });

  it("does not fall back to snapshots when a message row has no resolver target", async () => {
    const rewind = vi.fn().mockResolvedValue({
      session_id: "fork-1",
      snapshot: { messages: [] },
    });
    const resolveRewindTargetForMessage = vi.fn().mockResolvedValue({
      target: null,
      mode: "at",
      message_id: "msg-1",
      reason: "message_turn_has_no_rewind_revision",
      message_turn_ids: ["msg-1"],
      snapshot_count: 1,
    });
    const listRewindSnapshots = vi.fn().mockResolvedValue({
      snapshots: [
        {
          id: "snapshot-1",
          index: 0,
          message_cycle: 1,
          trigger: "turn",
          turn_id: "turn-1",
        },
      ],
    });
    const deps = makeDeps({
      messagesRef: {
        current: [
          {
            id: "msg-1",
            kind: "message",
            role: "assistant",
            content: "done",
            timestamp: 1,
          },
        ],
      },
      runtime: {
        sessions: {
          create: vi.fn(),
          reserveBranch: vi.fn().mockResolvedValue({}),
          resolveRewindTargetForMessage,
          listRewindSnapshots,
          rewind,
        },
        profiles: {
          getActive: vi.fn(),
        },
      },
    });
    const { result } = renderHook(() => useSessionNavigationActions(deps));

    await act(async () => {
      await result.current.branchFromMessageAction(1, {
        messageId: "msg-1",
        mode: "at",
      });
    });

    await waitFor(() => {
      expect(resolveRewindTargetForMessage).toHaveBeenCalledWith(
        "msg-1",
        "at",
        "old-session-id",
      );
      expect(listRewindSnapshots).not.toHaveBeenCalled();
      expect(rewind).not.toHaveBeenCalled();
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "error",
          message: expect.stringContaining("message_turn_has_no_rewind_revision"),
        }),
      );
    });
  });

  it("uses a resolver target directly without listing snapshots", async () => {
    const rewind = vi.fn().mockResolvedValue({
      session_id: "fork-1",
      snapshot: { messages: [] },
    });
    const resolveRewindTargetForMessage = vi.fn().mockResolvedValue({
      target: 7,
      mode: "at",
      message_id: "msg-1",
      reason: "message_turn_revision_found",
      message_turn_ids: ["msg-1"],
      snapshot_count: 1,
    });
    const listRewindSnapshots = vi.fn().mockResolvedValue({
      snapshots: [
        {
          id: "snapshot-1",
          index: 0,
          message_cycle: 1,
          trigger: "turn",
          turn_id: "turn-1",
        },
      ],
    });
    const deps = makeDeps({
      messagesRef: {
        current: [
          {
            id: "msg-1",
            kind: "message",
            role: "assistant",
            content: "done",
            timestamp: 1,
          },
        ],
      },
      runtime: {
        sessions: {
          create: vi.fn(),
          reserveBranch: vi.fn().mockResolvedValue({}),
          resolveRewindTargetForMessage,
          listRewindSnapshots,
          rewind,
        },
        profiles: {
          getActive: vi.fn(),
        },
      },
    });
    const { result } = renderHook(() => useSessionNavigationActions(deps));

    await act(async () => {
      await result.current.branchFromMessageAction(1, {
        messageId: "msg-1",
        mode: "at",
      });
    });

    await waitFor(() => {
      expect(resolveRewindTargetForMessage).toHaveBeenCalledWith(
        "msg-1",
        "at",
        "old-session-id",
      );
      expect(listRewindSnapshots).not.toHaveBeenCalled();
      expect(rewind).toHaveBeenCalledWith(
        7,
        expect.objectContaining({
          context_only: true,
          session_id: "old-session-id",
        }),
      );
    });
  });

  it("does not rewind while a turn is in flight", async () => {
    const rewind = vi.fn().mockResolvedValue({ session_id: "fork-1", snapshot: {} });
    const deps = makeDeps({
      inFlightRef: { current: true },
      runtime: {
        sessions: {
          create: vi.fn(),
          rewind,
        },
        profiles: {
          getActive: vi.fn(),
        },
      },
    });
    const { result } = renderHook(() => useSessionNavigationActions(deps));

    await expect(result.current.rewindToAction(3)).rejects.toThrow(
      "Stop the running turn before rewinding this session.",
    );

    expect(rewind).not.toHaveBeenCalled();
  });
});

describe("restoreRememberedActiveSessionOnBoot", () => {
  it("loads the remembered active session on a normal app boot", async () => {
    const loadSession = vi.fn().mockResolvedValue(undefined);

    await expect(
      restoreRememberedActiveSessionOnBoot({
        currentSessionId: () => null,
        loadSession,
        locationSearch: "",
        readRememberedActiveSessionId: () => "remembered-session",
      }),
    ).resolves.toBe(true);

    expect(loadSession).toHaveBeenCalledWith("remembered-session");
  });

  it("does not override an already-selected session", async () => {
    const loadSession = vi.fn().mockResolvedValue(undefined);

    await expect(
      restoreRememberedActiveSessionOnBoot({
        currentSessionId: () => "current-session",
        loadSession,
        locationSearch: "",
        readRememberedActiveSessionId: () => "remembered-session",
      }),
    ).resolves.toBe(false);

    expect(loadSession).not.toHaveBeenCalled();
  });

  it("does not run in native pane windows", async () => {
    const loadSession = vi.fn().mockResolvedValue(undefined);

    await expect(
      restoreRememberedActiveSessionOnBoot({
        currentSessionId: () => null,
        loadSession,
        locationSearch: "?window=pane&session=target-session",
        readRememberedActiveSessionId: () => "remembered-session",
      }),
    ).resolves.toBe(false);

    expect(loadSession).not.toHaveBeenCalled();
  });
});
