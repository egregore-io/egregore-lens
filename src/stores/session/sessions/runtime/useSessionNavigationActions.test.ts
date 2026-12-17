// @vitest-environment jsdom
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";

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
import {
  readRememberedActiveSessionId,
  rememberActiveSessionId,
} from "./session";
import { useSessionStore } from "@/stores/session/store/sessionStore";

// Since useSessionNavigationActions uses useCallback internally, we call it
// inside a React render via renderHook.
import { renderHook, act, cleanup, waitFor } from "@testing-library/react";

beforeEach(() => {
  toastSpy.mockClear();
});

afterEach(() => {
  cleanup();
});

function makeDeps(overrides: Record<string, unknown> = {}) {
  const sessionIdRef = { current: "old-session-id" as string | null };
  const pendingDraftProjectIdRef = { current: null as string | null };

  // Fields that resetLocalSessionState reads for the options we pass to it.
  const localSessionResetDeps = {
    sessionIdRef,
    setSessionId: vi.fn(),
    setMessages: vi.fn(),
    setOptimisticUserMessages: vi.fn(),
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
    taskIdRef: { current: null as string | null },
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

  it("evicts a missing session on session-not-found and skips repeated background load_session attempts", async () => {
    vi.useFakeTimers();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const missingId = "0c66f968c33b4a1e87606b1f5371ebd4";
      rememberActiveSessionId(missingId);
      const loadMountedSession = vi.fn(async () => {
        throw new Error(`session not found: ${missingId}`);
      });
      const refreshChatFromPactStream = vi.fn(async () => false);
      const deps = makeDeps({
        loadMountedSession,
        refreshChatFromPactStream,
        runtime: {
          sessions: {
            list: vi.fn(async () => ({
              sessions: [
                {
                  id: "valid-session",
                  title: "Valid",
                  provider: "test",
                  scaffolds: [],
                  created_at: 1,
                  updated_at: 1,
                },
              ],
            })),
          },
        },
      });
      deps.sessionIdRef.current = null;
      const { result } = renderHook(() => useSessionNavigationActions(deps));

      await act(async () => {
        await result.current.loadSessionAction(missingId);
        await vi.runAllTimersAsync();
      });

      expect(loadMountedSession).toHaveBeenCalledTimes(1);
      expect(errorSpy).not.toHaveBeenCalled();
      expect(readRememberedActiveSessionId()).toBeNull();
      expect(deps.localSessionResetDeps.setSessionId).toHaveBeenLastCalledWith(null);
      expect(deps.setActiveSessionMeta).toHaveBeenLastCalledWith(null);

      // A second restore attempt for the same missing ID skips background load_session completely.
      await act(async () => {
        await result.current.loadSessionAction(missingId);
        await vi.runAllTimersAsync();
      });

      expect(loadMountedSession).toHaveBeenCalledTimes(1);
      expect(refreshChatFromPactStream).toHaveBeenCalledTimes(1);
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
      vi.useRealTimers();
      window.localStorage.clear();
    }
  });

  it("forgets a missing session without console.error if background load_session rejects with session not found", async () => {
    vi.useFakeTimers();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const missingId = "0c66f968c33b4a1e87606b1f5371ebd4";
      rememberActiveSessionId(missingId);
      const loadMountedSession = vi.fn(async () => {
        throw new Error(`session not found: ${missingId}`);
      });
      const deps = makeDeps({
        loadMountedSession,
        refreshChatFromPactStream: vi.fn(async () => false),
        runtime: {
          sessions: {
            list: vi.fn(async () => {
              throw new Error("transient list error");
            }),
          },
        },
      });
      deps.sessionIdRef.current = null;
      const { result } = renderHook(() => useSessionNavigationActions(deps));

      await act(async () => {
        await result.current.loadSessionAction(missingId);
        await vi.runAllTimersAsync();
      });

      expect(loadMountedSession).toHaveBeenCalledWith(missingId, expect.any(Number));
      expect(errorSpy).not.toHaveBeenCalled();
      expect(readRememberedActiveSessionId()).toBeNull();
      expect(deps.localSessionResetDeps.setSessionId).toHaveBeenLastCalledWith(null);
    } finally {
      errorSpy.mockRestore();
      vi.useRealTimers();
      window.localStorage.clear();
    }
  });

  it("preserves a valid remembered session when background load_session fails transiently", async () => {
    vi.useFakeTimers();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const validId = "valid-session";
      rememberActiveSessionId(validId);
      const loadMountedSession = vi.fn(async () => {
        throw new Error("provider temporarily unavailable");
      });
      const deps = makeDeps({
        loadMountedSession,
        refreshChatFromPactStream: vi.fn(async () => true),
        runtime: {
          sessions: {
            list: vi.fn(async () => ({
              sessions: [
                {
                  id: validId,
                  title: "Valid",
                  provider: "test",
                  scaffolds: [],
                  created_at: 1,
                  updated_at: 1,
                },
              ],
            })),
          },
        },
      });
      deps.sessionIdRef.current = null;
      const { result } = renderHook(() => useSessionNavigationActions(deps));

      await act(async () => {
        await result.current.loadSessionAction(validId);
        await vi.runAllTimersAsync();
      });

      expect(loadMountedSession).toHaveBeenCalledWith(validId, expect.any(Number));
      expect(errorSpy).toHaveBeenCalledWith(
        "background load_session failed",
        expect.any(Error),
      );
      expect(readRememberedActiveSessionId()).toBe(validId);
    } finally {
      errorSpy.mockRestore();
      vi.useRealTimers();
      window.localStorage.clear();
    }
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

  it("skips and forgets a remembered session missing from the saved session list", async () => {
    const loadSession = vi.fn().mockResolvedValue(undefined);
    const forgetRememberedSession = vi.fn();
    const clearLocalSessionCaches = vi.fn();
    const missingId = "0c66f968c33b4a1e87606b1f5371ebd4";

    await expect(
      restoreRememberedActiveSessionOnBoot({
        currentSessionId: () => null,
        loadSession,
        locationSearch: "",
        readRememberedActiveSessionId: () => missingId,
        listSessions: async () => ({ sessions: [{ id: "valid-session" }] }),
        forgetRememberedSession,
        clearLocalSessionCaches,
      }),
    ).resolves.toBe(false);

    expect(loadSession).not.toHaveBeenCalled();
    expect(forgetRememberedSession).toHaveBeenCalledWith(missingId);
    expect(clearLocalSessionCaches).toHaveBeenCalledWith(missingId);
  });

  it("restores a remembered session when present in the saved session list", async () => {
    const loadSession = vi.fn().mockResolvedValue(undefined);
    const forgetRememberedSession = vi.fn();

    await expect(
      restoreRememberedActiveSessionOnBoot({
        currentSessionId: () => null,
        loadSession,
        locationSearch: "",
        readRememberedActiveSessionId: () => "valid-session",
        listSessions: async () => ({ sessions: [{ id: "valid-session" }] }),
        forgetRememberedSession,
      }),
    ).resolves.toBe(true);

    expect(forgetRememberedSession).not.toHaveBeenCalled();
    expect(loadSession).toHaveBeenCalledWith("valid-session");
  });

  it("preserves a remembered session and still attempts restore if listSessions fails transiently", async () => {
    const loadSession = vi.fn().mockResolvedValue(undefined);
    const forgetRememberedSession = vi.fn();

    await expect(
      restoreRememberedActiveSessionOnBoot({
        currentSessionId: () => null,
        loadSession,
        locationSearch: "",
        readRememberedActiveSessionId: () => "valid-session",
        listSessions: async () => {
          throw new Error("backend starting");
        },
        forgetRememberedSession,
      }),
    ).resolves.toBe(true);

    expect(forgetRememberedSession).not.toHaveBeenCalled();
    expect(loadSession).toHaveBeenCalledWith("valid-session");
  });
});

describe("useSessionNavigationActions.editMessageAction async revalidation and exact targeting", () => {
  it("aborts cleanly if user switches to session B while stopSend(A) is in flight", async () => {
    let resolveStopSend!: () => void;
    const stopSend = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveStopSend = resolve;
        }),
    );
    const msgA = {
      id: "msg-a1",
      role: "user",
      content: "Edit from session A",
      timestamp: 100,
    };
    const msgB = {
      id: "msg-b1",
      role: "user",
      content: "Live prompt in session B",
      timestamp: 200,
    };
    const deps = makeDeps({
      sessionIdRef: { current: "session-A" },
      navigationEpochRef: { current: 1 },
      inFlightRef: { current: true },
      activeTurnOutputStartedRef: { current: false },
      taskIdRef: { current: "task-A" },
      messagesRef: { current: [msgA] },
      runtime: {
        chat: { stopSend },
        sessions: { create: vi.fn() },
        profiles: { getActive: vi.fn() },
      },
    });

    const draftEvents: CustomEvent[] = [];
    const onDraft = (event: Event) => draftEvents.push(event as CustomEvent);
    window.addEventListener("lens:composer-set-draft", onDraft);

    try {
      const { result } = renderHook(() => useSessionNavigationActions(deps));
      const editPromise = result.current.editMessageAction(
        1,
        "msg-a1",
        "Edit from session A",
        { composerInstanceId: "composer-main" },
      );

      expect(stopSend).toHaveBeenCalledWith("session-A", {
        discard_started_turn: true,
      });

      // Switch to session B with its own active live task before stopSend(A) settles.
      deps.sessionIdRef.current = "session-B";
      deps.navigationEpochRef.current = 2;
      deps.taskIdRef.current = "task-B";
      deps.inFlightRef.current = true;
      deps.messagesRef.current = [msgB];

      await act(async () => {
        resolveStopSend();
        await editPromise;
      });

      expect(deps.taskIdRef.current).toBe("task-B");
      expect(deps.setInFlight).not.toHaveBeenCalled();
      expect(deps.clearStreaming).not.toHaveBeenCalled();
      expect(deps.setMessages).not.toHaveBeenCalled();
      expect(deps.messagesRef.current).toEqual([msgB]);
      expect(draftEvents).toHaveLength(0);
    } finally {
      window.removeEventListener("lens:composer-set-draft", onDraft);
    }
  });

  it("never emits an unscoped broadcast if user clicks New chat while stopSend(A) is in flight", async () => {
    let resolveStopSend!: () => void;
    const stopSend = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveStopSend = resolve;
        }),
    );
    const msgA = {
      id: "msg-a1",
      role: "user",
      content: "Edit from session A",
      timestamp: 100,
    };
    const deps = makeDeps({
      sessionIdRef: { current: "session-A" },
      navigationEpochRef: { current: 1 },
      inFlightRef: { current: true },
      activeTurnOutputStartedRef: { current: false },
      taskIdRef: { current: "task-A" },
      messagesRef: { current: [msgA] },
      runtime: {
        chat: { stopSend },
        sessions: { create: vi.fn() },
        profiles: { getActive: vi.fn() },
      },
    });
    deps.localSessionResetDeps.sessionIdRef = deps.sessionIdRef;

    const draftEvents: CustomEvent[] = [];
    const onDraft = (event: Event) => draftEvents.push(event as CustomEvent);
    window.addEventListener("lens:composer-set-draft", onDraft);

    try {
      const { result } = renderHook(() => useSessionNavigationActions(deps));
      const editPromise = result.current.editMessageAction(
        1,
        "msg-a1",
        "Edit from session A",
      );

      act(() => {
        result.current.newChat();
      });
      expect(deps.sessionIdRef.current).toBeNull();
      expect(deps.navigationEpochRef.current).toBe(2);

      await act(async () => {
        resolveStopSend();
        await editPromise;
      });

      expect(draftEvents).toHaveLength(0);
    } finally {
      window.removeEventListener("lens:composer-set-draft", onDraft);
    }
  });

  it("aborts cleanly if the target turn is superseded on the same session while stopSend is in flight", async () => {
    let resolveStopSend!: () => void;
    const stopSend = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveStopSend = resolve;
        }),
    );
    const msgA1 = {
      id: "msg-a1",
      role: "user",
      content: "First prompt",
      timestamp: 100,
    };
    const msgA2 = {
      id: "msg-a2",
      role: "assistant",
      content: "Reply already arrived",
      timestamp: 150,
    };
    const deps = makeDeps({
      sessionIdRef: { current: "session-A" },
      navigationEpochRef: { current: 1 },
      inFlightRef: { current: true },
      activeTurnOutputStartedRef: { current: false },
      taskIdRef: { current: "task-A1" },
      messagesRef: { current: [msgA1] },
      runtime: {
        chat: { stopSend },
        sessions: { create: vi.fn() },
        profiles: { getActive: vi.fn() },
      },
    });

    const draftEvents: CustomEvent[] = [];
    const onDraft = (event: Event) => draftEvents.push(event as CustomEvent);
    window.addEventListener("lens:composer-set-draft", onDraft);

    try {
      const { result } = renderHook(() => useSessionNavigationActions(deps));
      const editPromise = result.current.editMessageAction(
        1,
        "msg-a1",
        "First prompt",
      );

      // Same session and epoch, but the turn progressed and a newer task started.
      deps.taskIdRef.current = "task-A2";
      deps.messagesRef.current = [msgA1, msgA2];

      await act(async () => {
        resolveStopSend();
        await editPromise;
      });

      expect(deps.taskIdRef.current).toBe("task-A2");
      expect(deps.setInFlight).not.toHaveBeenCalled();
      expect(deps.setMessages).not.toHaveBeenCalled();
      expect(draftEvents).toHaveLength(0);
    } finally {
      window.removeEventListener("lens:composer-set-draft", onDraft);
    }
  });

  it("targets the exact returned branchSessionId and composerInstanceId on the edit_rerun branch path, and aborts if navigation moves away before rAF", async () => {
    const queuedFrames: FrameRequestCallback[] = [];
    const origRaf = window.requestAnimationFrame;
    window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      queuedFrames.push(cb);
      return queuedFrames.length;
    }) as typeof window.requestAnimationFrame;

    const draftEvents: CustomEvent[] = [];
    const focusEvents: CustomEvent[] = [];
    const onDraft = (event: Event) => draftEvents.push(event as CustomEvent);
    const onFocus = (event: Event) => focusEvents.push(event as CustomEvent);
    window.addEventListener("lens:composer-set-draft", onDraft);
    window.addEventListener("lens:composer-focus", onFocus);

    try {
      const messages = [
        { id: "u1", role: "user", content: "Original prompt", timestamp: 10 },
        { id: "a1", role: "assistant", content: "Reply", timestamp: 20 },
      ];
      const deps = makeDeps({
        sessionIdRef: { current: "session-parent" },
        navigationEpochRef: { current: 1 },
        inFlightRef: { current: false },
        messagesRef: { current: messages },
        runtime: {
          sessions: {
            create: vi.fn(),
            reserveBranch: vi.fn().mockResolvedValue({}),
            resolveRewindTargetForMessage: vi.fn().mockResolvedValue({ target: null }),
            listRewindSnapshots: vi.fn().mockResolvedValue({ snapshots: [] }),
          },
          profiles: { getActive: vi.fn() },
        },
      });
      deps.localSessionResetDeps.sessionIdRef = deps.sessionIdRef;

      const { result } = renderHook(() => useSessionNavigationActions(deps));
      await act(async () => {
        await result.current.editMessageAction(1, "u1", "Original prompt", {
          composerInstanceId: "composer-pane-main",
        });
      });

      const branchSessionId = deps.sessionIdRef.current;
      expect(branchSessionId).toBeTruthy();
      expect(branchSessionId).not.toBe("session-parent");

      // Flush deferred rAF while still on the branch session.
      act(() => {
        while (queuedFrames.length > 0) {
          queuedFrames.shift()!(0);
        }
      });

      expect(draftEvents).toHaveLength(1);
      expect(draftEvents[0]!.detail).toEqual({
        text: "Original prompt",
        sessionId: branchSessionId,
        composerInstanceId: "composer-pane-main",
        targetRequired: true,
      });
      expect(focusEvents).toHaveLength(1);
      expect(focusEvents[0]!.detail).toEqual({
        sessionId: branchSessionId,
        composerInstanceId: "composer-pane-main",
        targetRequired: true,
      });

      // Now verify navigation away BEFORE deferred rAF aborts both draft and focus events.
      draftEvents.length = 0;
      focusEvents.length = 0;
      deps.sessionIdRef.current = "session-parent-2";
      deps.messagesRef.current = messages;

      await act(async () => {
        await result.current.editMessageAction(1, "u1", "Second edit", {
          composerInstanceId: "composer-pane-main",
        });
      });

      const abandonedBranchId = deps.sessionIdRef.current;
      expect(abandonedBranchId).not.toBe("session-parent-2");
      expect(queuedFrames.length).toBeGreaterThanOrEqual(2);

      // Navigate away before the abandoned branch's deferred callbacks run.
      act(() => {
        result.current.newChat();
      });
      expect(deps.sessionIdRef.current).toBeNull();
      act(() => {
        while (queuedFrames.length > 0) {
          queuedFrames.shift()!(0);
        }
      });

      expect(draftEvents).toHaveLength(0);
      expect(
        focusEvents.filter((event) => event.detail?.sessionId === abandonedBranchId),
      ).toHaveLength(0);
    } finally {
      window.requestAnimationFrame = origRaf;
      window.removeEventListener("lens:composer-set-draft", onDraft);
      window.removeEventListener("lens:composer-focus", onFocus);
    }
  });

  it("cancels pending branch focus and draft rAF callbacks on unmount so earlier renders cannot leak focus events", async () => {
    const cancelledIds: number[] = [];
    const queuedFrames = new Map<number, FrameRequestCallback>();
    let nextId = 1;
    const origRaf = window.requestAnimationFrame;
    const origCancelRaf = window.cancelAnimationFrame;
    window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      const id = nextId++;
      queuedFrames.set(id, cb);
      return id;
    }) as typeof window.requestAnimationFrame;
    window.cancelAnimationFrame = ((id: number) => {
      cancelledIds.push(id);
      queuedFrames.delete(id);
    }) as typeof window.cancelAnimationFrame;

    const draftEvents: CustomEvent[] = [];
    const focusEvents: CustomEvent[] = [];
    const onDraft = (event: Event) => draftEvents.push(event as CustomEvent);
    const onFocus = (event: Event) => focusEvents.push(event as CustomEvent);
    window.addEventListener("lens:composer-set-draft", onDraft);
    window.addEventListener("lens:composer-focus", onFocus);

    try {
      const deps = makeDeps({
        sessionIdRef: { current: "session-parent" },
        navigationEpochRef: { current: 1 },
        inFlightRef: { current: false },
        messagesRef: {
          current: [
            { id: "u1", role: "user", content: "Original prompt", timestamp: 10 },
            { id: "a1", role: "assistant", content: "Reply", timestamp: 20 },
          ],
        },
        runtime: {
          sessions: {
            create: vi.fn(),
            reserveBranch: vi.fn().mockResolvedValue({}),
            resolveRewindTargetForMessage: vi.fn().mockResolvedValue({ target: null }),
            listRewindSnapshots: vi.fn().mockResolvedValue({ snapshots: [] }),
          },
          profiles: { getActive: vi.fn() },
        },
      });
      deps.localSessionResetDeps.sessionIdRef = deps.sessionIdRef;

      const { result, unmount } = renderHook(() => useSessionNavigationActions(deps));
      await act(async () => {
        await result.current.editMessageAction(1, "u1", "Original prompt", {
          composerInstanceId: "composer-pane-main",
        });
      });
      expect(queuedFrames.size).toBe(2);

      // Simulate unmount before queued frames fire (e.g. test teardown or pane close).
      const pendingBeforeUnmount = [...queuedFrames.values()];
      unmount();
      expect(cancelledIds).toHaveLength(2);
      expect(queuedFrames.size).toBe(0);

      // Even if a frame callback had already been dequeued by the host, unmount suppresses dispatch.
      for (const cb of pendingBeforeUnmount) {
        cb(0);
      }
      expect(draftEvents).toHaveLength(0);
      expect(focusEvents).toHaveLength(0);
    } finally {
      window.requestAnimationFrame = origRaf;
      window.cancelAnimationFrame = origCancelRaf;
      window.removeEventListener("lens:composer-set-draft", onDraft);
      window.removeEventListener("lens:composer-focus", onFocus);
    }
  });
});
