// @vitest-environment jsdom
//
// T-969: the main chat's draft owns its project choice for one draft visit.
// The production newChat (useSessionNavigationActions) can reset one
// sessionless draft to another without the session id changing; the picker
// must follow that reset, and the old draft's intent must not suppress a
// choice in the new draft.
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/stores/toasts", () => ({ toast: vi.fn() }));
// One stable runtime object: a new one per render would be a runtime swap.
const stableRuntime = vi.hoisted(() => ({
  projects: { list: async () => ({ projects: [] }) },
  events: { subscribe: async () => () => {} },
}));
vi.mock("@/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/runtime")>()),
  useLensRuntimeOptional: () => stableRuntime,
}));

// The main chat's port, as the real hook reads it: its newChat is the
// production one from useSessionNavigationActions (set per render below).
const portHolder = vi.hoisted(() => ({ current: null as unknown }));
vi.mock("@/stores/session/sessions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/stores/session/sessions")>()),
  useChatPort: () => portHolder.current,
}));

import { useSessionNavigationActions } from "@/stores/session/sessions/runtime/useSessionNavigationActions";
import { useChatPaneContract } from "./useChatPaneContract";

/** A sessionless main-chat port; everything but newChat is inert. */
function draftPort(newChat: (options?: { projectId?: string | null }) => void) {
  return {
    sessionId: null,
    activeSessionMeta: null,
    newChat,
    messages: [],
    rows: [],
    toolCalls: [],
    snapshot: null,
    pendingMessages: [],
    apiMode: "stream",
    status: "ready",
    ready: true,
    inFlight: false,
    bootError: null,
    chatHydrationStatus: "idle",
    chatProjectionMode: "current_surface",
    chatViewport: null,
    activeModel: null,
    activeProfile: null,
    overseerStatus: null,
    sendMessage: vi.fn(),
    stop: vi.fn(),
    sendQueuedMessages: vi.fn(),
    removeQueuedMessage: vi.fn(),
    refreshContext: vi.fn(),
    rememberViewport: vi.fn(),
  };
}

/** Minimal deps for the production newChat, as its own tests use them. */
function navigationDeps() {
  const sessionIdRef = { current: null as string | null };
  const pendingDraftProjectIdRef = { current: null as string | null };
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
    runtime: { sessions: { create: vi.fn() }, profiles: { getActive: vi.fn() } },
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
    readCachedPactChatState: vi.fn(() => ({ messages: [], toolCalls: [], auxiliaryBubbles: [], rowCount: 0 })),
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
  };
}

describe("the main chat's draft project follows a production reset to a new draft", () => {
  it("draft → draft reset: the picker follows, and the old intent does not suppress a new choice", async () => {
    const deps = navigationDeps();
    const newChatSpy = vi.fn();
    const view = renderHook(() => {
      const navigation = useSessionNavigationActions(deps);
      portHolder.current = draftPort((options) => {
        newChatSpy(options);
        navigation.newChat(options);
      });
      // The real main-chat contract hook, with its own draft-visit wiring.
      const contract = useChatPaneContract({});
      return { navigation, ownership: contract.core.composer };
    });
    const current = () => view.result.current.ownership.projectScope!.current;

    await act(async () => {
      await view.result.current.ownership.projectScope!.select({ id: "proj-lens", name: "Lens" });
    });
    expect(deps.pendingDraftProjectIdRef.current).toBe("proj-lens");
    expect(current()?.id).toBe("proj-lens");

    // Production reset: a new sessionless draft, no project. The session id
    // stays null throughout.
    act(() => {
      view.result.current.navigation.newChat();
    });
    expect(deps.pendingDraftProjectIdRef.current).toBeNull();
    expect(current()).toBeNull();

    // The new draft chooses Lens again: its own apply goes out.
    await act(async () => {
      await view.result.current.ownership.projectScope!.select({ id: "proj-lens", name: "Lens" });
    });
    expect(newChatSpy).toHaveBeenCalledTimes(2);
    expect(newChatSpy).toHaveBeenLastCalledWith({ projectId: "proj-lens" });
    expect(deps.pendingDraftProjectIdRef.current).toBe("proj-lens");
    expect(current()?.id).toBe("proj-lens");
    view.unmount();
  });
});
