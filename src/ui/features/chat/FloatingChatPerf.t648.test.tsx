// @vitest-environment jsdom
// T-648: Verify FloatingChatWindow GPU transform drag perf invariants and
// FloatingChatOverlay lazy transcript mounting.
import { useEffect } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SurfaceInstance } from "@/ui/workbench/protocol";
import {
  isAnySurfaceDragActive,
  setFloatingDragActive,
} from "@/ui/workbench/routing/panelDragSignals";

const mockState = vi.hoisted(() => ({
  historyMountCount: 0,
  maximized: "right" as "left" | "right" | "center" | null,
  runtime: {
    projects: {
      get: vi.fn(async () => ({ sessions: [] })),
      addResource: vi.fn(),
      linkFolder: vi.fn(),
      create: vi.fn(),
      list: vi.fn(async () => []),
    },
    sessions: {
      archive: vi.fn(),
      delete: vi.fn(),
      list: vi.fn(async () => ({ sessions: [], current_session_id: null })),
    },
    events: { subscribe: vi.fn(async () => () => {}) },
  },
  chatPort: {
    activeModel: null,
    activeProfile: null,
    activeSessionMeta: null,
    bootError: null,
    chatHydrationStatus: "ready",
    inFlight: false,
    overseerStatus: null,
    pendingMessages: [],
    ready: true,
    removeQueuedMessage: vi.fn(),
    sendQueuedMessages: vi.fn(),
    sessionId: "sess-main",
    snapshot: null,
    stop: vi.fn(),
    toolCalls: [],
  },
}));

vi.mock("@/runtime", () => ({
  useLensRuntime: () => mockState.runtime,
}));

vi.mock("@/stores/workbench/layout", () => ({
  useLayoutMax: () => ({ maximized: mockState.maximized }),
}));

vi.mock("@/stores/session/sessions", () => ({
  useChatPort: () => mockState.chatPort,
}));

vi.mock("@/stores/ai/scaffolds", () => ({
  useScaffoldPort: () => ({
    getScaffold: () => undefined,
    listScaffolds: () => [],
    acquire: vi.fn(),
    invoke: vi.fn(),
  }),
}));

vi.mock("@/stores/controlRequests/controlRequests", () => ({
  useControlRequests: () => [],
  respondToControlRequest: vi.fn(async () => ({ success: true })),
}));

vi.mock("@/stores/workbench/windows", () => ({
  useWindowPort: () => ({ openSurface: vi.fn() }),
}));

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({
    listProviders: vi.fn(async () => ({ groups: [] })),
    getSubscriptionUsage: vi.fn(async () => ({ available: false, buckets: [] })),
  }),
}));

vi.mock("@/stores/session/chatPanes/useEgregoreSessionChatPane", () => ({
  useEgregoreSessionChatPane: ({ title }: { title?: string }) => ({
    core: {
      title: title ?? "Chat",
      lifecycle: { inFlight: false },
      messages: [],
    },
  }),
}));

vi.mock("./conciergeWikiLinks", () => ({
  useConciergeWikiMarkdown: () => ({
    assistantMarkdownComponents: undefined,
    assistantMarkdownTransform: undefined,
  }),
}));

vi.mock("./ChatPanel", () => ({
  ChatPanel: ({ surfaceId }: { surfaceId: string }) => (
    <div data-testid="mock-chat-panel">{surfaceId}</div>
  ),
}));

vi.mock("./composer/ComposerInput", () => ({
  ComposerInput: () => <div data-testid="mock-composer" />,
}));

vi.mock("./lens-copilot", () => ({
  LensChatHistory: function MockLensChatHistory() {
    useEffect(() => {
      mockState.historyMountCount += 1;
    }, []);
    return <div data-testid="mock-lens-chat-history" />;
  },
  chatPortToContract: (chat: typeof mockState.chatPort) => ({
    core: {
      identity: {
        chatId: "floating-overlay",
        scope: "primary",
        sessionId: chat.sessionId,
        surfaceId: "floating-overlay",
      },
      transcript: {
        hydrationStatus: chat.chatHydrationStatus,
        messages: [],
        projectionMode: "current_surface",
        rememberViewport: vi.fn(),
        rows: [],
        snapshot: chat.snapshot,
        toolCalls: [],
        viewport: null,
      },
      composer: {
        mode: "stream",
        readonly: false,
        submit: vi.fn(),
      },
      lifecycle: {
        activeSessionMeta: chat.activeSessionMeta,
        bootError: chat.bootError,
        inFlight: chat.inFlight,
        ready: chat.ready,
        status: chat.ready ? "ready" : "booting",
      },
    },
    addOns: {
      attachments: { available: false },
      auxiliaries: {
        available: true,
        overseerStatus: chat.overseerStatus,
      },
      context: {
        available: true,
        refreshContext: vi.fn(),
        snapshot: chat.snapshot,
      },
      controlRequests: { available: false },
      custom: [],
      history: { available: false },
      profile: {
        available: true,
        activeModel: chat.activeModel,
        activeProfile: chat.activeProfile,
        apiMode: "stream",
        refreshProfiles: vi.fn(),
        setApiMode: vi.fn(),
        setModel: vi.fn(),
        switchProfile: vi.fn(),
      },
      queue: {
        available: true,
        authority: "client",
        redirectMode: "native_steer",
        pendingMessages: chat.pendingMessages,
        cancelQueuedMessage: vi.fn(),
        removeQueuedMessage: vi.fn(),
        redirectQueuedMessage: vi.fn(),
        sendQueuedMessages: vi.fn(),
      },
      reasoning: { available: false },
      scaffolds: { available: false },
      tools: { available: false },
      voice: { available: false },
    },
  }),
}));

import { FloatingChatOverlay } from "./FloatingChatOverlay";
import { FloatingChatWindow } from "./FloatingChatWindow";

beforeEach(() => {
  mockState.historyMountCount = 0;
  mockState.maximized = "right";
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  cleanup();
  setFloatingDragActive(false);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("T-648 floating chat perf invariants", () => {
  it("FloatingChatWindow caches dimensions on pointerdown, drives translate3d in rAF without reflows or re-renders mid-drag, and commits on pointerup", () => {
    Object.defineProperty(window, "innerWidth", { value: 1280, configurable: true });
    Object.defineProperty(window, "innerHeight", { value: 800, configurable: true });

    let scheduledFrame: FrameRequestCallback | null = null;
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      scheduledFrame = cb;
      return 77;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {
      scheduledFrame = null;
    });

    const surface: SurfaceInstance = {
      id: "floating-last-chat:rook",
      kind: "extension",
      extensionId: "lens.nexus",
      extensionSurfaceId: "nexus-conversation",
      presentation: "chat",
      title: "rook",
      closePolicy: "close-leaf",
      params: { mode: "session", target: "rook" },
      regionAffinity: "main",
    };

    let renderCount = 0;
    render(
      <FloatingChatWindow
        surfaceTarget={{
          key: "lens.nexus:nexus-conversation:rook",
          title: "rook",
          subtitle: "Nexus",
          surface,
        }}
        renderSurface={() => {
          renderCount += 1;
          return <div data-testid="float-body">rook</div>;
        }}
        onClose={vi.fn()}
        onDockRight={vi.fn()}
        onPromote={vi.fn()}
      />,
    );

    expect(renderCount).toBe(1);
    const card = screen.getByTestId("floating-chat-window");
    const dragBtn = screen.getByLabelText("Move floating chat") as HTMLButtonElement;
    dragBtn.setPointerCapture = vi.fn();
    dragBtn.hasPointerCapture = vi.fn(() => true);
    dragBtn.releasePointerCapture = vi.fn();

    const rectSpy = vi.spyOn(card, "getBoundingClientRect").mockReturnValue({
      left: 848,
      top: 240,
      right: 1264,
      bottom: 752,
      width: 416,
      height: 512,
      x: 848,
      y: 240,
      toJSON: () => ({}),
    });
    const computedStyleSpy = vi
      .spyOn(window, "getComputedStyle")
      .mockReturnValue({ fontSize: "16px" } as CSSStyleDeclaration);

    fireEvent.pointerDown(dragBtn, {
      button: 0,
      pointerId: 1,
      clientX: 900,
      clientY: 260,
    });

    // Dimensions are measured once on pointerdown and drag flag is activated.
    expect(rectSpy).toHaveBeenCalledTimes(1);
    expect(computedStyleSpy).toHaveBeenCalledTimes(1);
    expect(document.documentElement.dataset.lensFloatingDragActive).toBe("true");
    expect(isAnySurfaceDragActive()).toBe(true);
    expect(renderCount).toBe(1);

    rectSpy.mockClear();
    computedStyleSpy.mockClear();

    // Rapid pointermove events perform zero layout measurements and zero React renders.
    fireEvent.pointerMove(dragBtn, { pointerId: 1, clientX: 850, clientY: 230 });
    fireEvent.pointerMove(dragBtn, { pointerId: 1, clientX: 800, clientY: 200 });
    expect(rectSpy).not.toHaveBeenCalled();
    expect(computedStyleSpy).not.toHaveBeenCalled();
    expect(renderCount).toBe(1);

    // Flushing rAF writes translate3d directly on windowRef without React renders.
    act(() => {
      scheduledFrame?.(16);
    });
    expect(card.style.transform).toBe("translate3d(748px, 180px, 0)");
    expect(rectSpy).not.toHaveBeenCalled();
    expect(computedStyleSpy).not.toHaveBeenCalled();
    expect(renderCount).toBe(1);

    // Pointerup commits React position state once and clears the drag flag.
    fireEvent.pointerUp(dragBtn, { pointerId: 1, clientX: 800, clientY: 200 });
    expect(document.documentElement.dataset.lensFloatingDragActive).toBeUndefined();
    expect(isAnySurfaceDragActive()).toBe(false);
    expect(card.style.transform).toBe("translate3d(748px, 180px, 0)");
    expect(rectSpy).not.toHaveBeenCalled();
    expect(computedStyleSpy).not.toHaveBeenCalled();
    expect(renderCount).toBe(2);
  });

  it("FloatingChatOverlay does not mount LensChatHistory while closed and mounts it only after toggling transcript open", () => {
    render(<FloatingChatOverlay />);

    expect(screen.queryByTestId("mock-lens-chat-history")).toBeNull();
    expect(mockState.historyMountCount).toBe(0);

    const toggleButton = screen.getByLabelText("Toggle transcript");
    fireEvent.click(toggleButton);

    expect(screen.getByTestId("mock-lens-chat-history")).toBeTruthy();
    expect(mockState.historyMountCount).toBe(1);

    fireEvent.click(toggleButton);
    expect(screen.queryByTestId("mock-lens-chat-history")).toBeNull();
  });
});
