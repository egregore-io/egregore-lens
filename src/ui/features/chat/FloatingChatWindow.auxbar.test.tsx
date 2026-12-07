// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ControlRequestEntry } from "@/stores/controlRequests/controlRequests";
import type { SessionMeta } from "@/ports";

type SessionsChangedHandler = (payload: {
  id?: string | null;
  running?: boolean;
  task_id?: string | null;
}) => void;

const mockState = vi.hoisted(() => ({
  controlRequests: [] as ControlRequestEntry[],
  respondToControlRequest: vi.fn(
    async (_runtime: unknown, _entry: unknown, _action: unknown) => ({
      success: true,
    }),
  ),
  surfaceUserActionError: vi.fn(),
  sessionsChangedHandlers: new Set<SessionsChangedHandler>(),
  runtime: {
    projects: { get: vi.fn(async () => ({ sessions: [] })) },
    events: {
      subscribe: vi.fn(
        async (event: string, handler: SessionsChangedHandler) => {
          if (event === "sessions_changed") {
            mockState.sessionsChangedHandlers.add(handler);
          }
          return () => {
            mockState.sessionsChangedHandlers.delete(handler);
          };
        },
      ),
    },
    chat: {
      sendMessage: vi.fn(async () => ({ task_id: "task-1" })),
      stopSend: vi.fn(async () => ({ stopped: true })),
      respondControl: vi.fn(async () => ({ success: true })),
    },
    sessions: {
      list: vi.fn(async () => ({
        sessions: [] as SessionMeta[],
        current_session_id: null as string | null,
      })),
      getPactStream: vi.fn(async () => ({
        schema: "pact.stream.v1",
        session_id: "sess-float",
        branch_id: null,
        surface: "chat",
        direction: "before",
        anchor: {},
        cursors: {},
        rows: [],
        has_before: false,
        has_after: false,
      })),
    },
    providers: { list: vi.fn(async () => ({ groups: [] })) },
  },
}));

vi.mock("@/runtime", () => ({
  useLensRuntime: () => mockState.runtime,
  useLensRuntimeOptional: () => mockState.runtime,
}));

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({
    listProviders: vi.fn().mockResolvedValue({ groups: [] }),
    getSubscriptionUsage: vi
      .fn()
      .mockResolvedValue({ available: false, buckets: [] }),
  }),
}));

vi.mock("@/stores/session/sessions", () => ({
  useChatPort: () => ({
    sessionId: "sess-main",
    activeSessionMeta: null,
    inFlight: false,
    overseerStatus: null,
    pendingMessages: [
      { id: "main-q1", content: "Main chat queued message", timestamp: 1 },
    ],
    removeQueuedMessage: vi.fn(),
    sendQueuedMessages: vi.fn(),
    snapshot: null,
    stop: vi.fn(),
    toolCalls: [],
  }),
}));

vi.mock("@/stores/session/sessions/runtime/aguiChannelReader", () => ({
  subscribeAguiChannelReader: vi.fn(async () => () => {}),
}));

vi.mock("@/stores/controlRequests/controlRequests", () => ({
  useControlRequests: () => mockState.controlRequests,
  respondToControlRequest: (
    runtime: unknown,
    entry: unknown,
    action: unknown,
  ) => mockState.respondToControlRequest(runtime, entry, action),
}));

vi.mock("@/stores/userActions", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/stores/userActions")>();
  return {
    ...actual,
    surfaceUserActionError: (...args: unknown[]) =>
      mockState.surfaceUserActionError(...args),
  };
});

vi.mock("@/stores/workbench/windows", () => ({
  useWindowPort: () => ({ openSurface: vi.fn() }),
}));

vi.mock("./conciergeWikiLinks", () => ({
  useConciergeWikiMarkdown: () => ({
    assistantMarkdownComponents: undefined,
    assistantMarkdownTransform: undefined,
  }),
}));

vi.mock("./lens-copilot", () => ({
  LensChatHistory: () => <div data-testid="mock-history" />,
}));

import { FloatingChatWindow } from "./FloatingChatWindow";

const TARGET = {
  id: "sess-float",
  kind: "last-chat" as const,
  profileName: "Default",
  projectId: null,
  projectName: null,
  provider: "openai",
  running: false,
  title: "Floating session",
};

function makeControlEntry(
  id: string,
  sessionId: string,
  command: string,
): ControlRequestEntry {
  return {
    key: `task_wait:${id}`,
    requestId: id,
    purpose: "task_wait",
    targetId: id,
    audience: "user",
    instructions: "",
    allowedActions: ["wait", "cancel"],
    metadata: { command },
    sessionId,
    receivedAt: Date.now(),
    answering: false,
    resolution: null,
  };
}

beforeEach(() => {
  mockState.controlRequests = [];
  mockState.sessionsChangedHandlers.clear();
  mockState.respondToControlRequest.mockClear();
  mockState.respondToControlRequest.mockResolvedValue({ success: true });
  mockState.surfaceUserActionError.mockClear();
  mockState.runtime.chat.stopSend.mockReset();
  mockState.runtime.chat.stopSend.mockResolvedValue({ stopped: true });
  mockState.runtime.sessions.list.mockReset();
  mockState.runtime.sessions.list.mockResolvedValue({
    sessions: [],
    current_session_id: null,
  });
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
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("FloatingChatWindow with real useEgregoreSessionChatPane", () => {
  it("immediately renders Working row and Stop when opened for an already-running target without borrowing main queue/profile", () => {
    const { container } = render(
      <FloatingChatWindow
        target={{ ...TARGET, running: true }}
        onClose={vi.fn()}
        onDockRight={vi.fn()}
        onPromote={vi.fn()}
      />,
    );

    const auxbar = container.querySelector(
      ".lens-composer-auxbar.lens-floating-chat-auxbar",
    );
    expect(auxbar).not.toBeNull();
    expect(auxbar?.querySelector("textarea")).not.toBeNull();
    expect(screen.getByText(/Working for /)).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Stop" }).length).toBe(2);

    // Secondary session pane must not fake or borrow main chat's queue or profile add-ons.
    expect(screen.queryByTestId("durable-command-queue")).toBeNull();
    expect(screen.queryByText("Main chat queued message")).toBeNull();
    expect(screen.queryByTestId("composer-plan-bar")).toBeNull();
  });

  it("hydrates already-running turn state from runtime.sessions.list on open and reconciles exact-session sessions_changed", async () => {
    mockState.runtime.sessions.list.mockResolvedValueOnce({
      sessions: [
        {
          id: TARGET.id,
          title: TARGET.title,
          provider: "openai",
          scaffolds: [],
          created_at: 1,
          updated_at: 2,
          is_current: false,
          is_running: true,
        },
      ],
      current_session_id: "sess-main",
    });

    render(
      <FloatingChatWindow
        target={{ ...TARGET, running: false }}
        onClose={vi.fn()}
        onDockRight={vi.fn()}
        onPromote={vi.fn()}
      />,
    );

    expect(await screen.findByText(/Working for /)).toBeTruthy();

    // Unrelated session becoming idle must not affect the floating session.
    act(() => {
      mockState.sessionsChangedHandlers.forEach((handler) =>
        handler({ id: "sess-main", running: false }),
      );
    });
    expect(screen.getByText(/Working for /)).toBeTruthy();

    // Exact bound session finishing clears the Working row.
    act(() => {
      mockState.sessionsChangedHandlers.forEach((handler) =>
        handler({ id: TARGET.id, running: false }),
      );
    });
    await waitFor(() => {
      expect(screen.queryByText(/Working for /)).toBeNull();
    });
  });

  it("shows and resolves only exact-session control requests without leaking foreign session requests", async () => {
    const foreignReq = makeControlEntry("req-main", "sess-main", "rm -rf /tmp/main");
    const ownReq = makeControlEntry("req-float", TARGET.id, "git status");
    mockState.controlRequests = [foreignReq, ownReq];

    render(
      <FloatingChatWindow
        target={TARGET}
        onClose={vi.fn()}
        onDockRight={vi.fn()}
        onPromote={vi.fn()}
      />,
    );

    expect(screen.getByText("Still running: git status")).toBeTruthy();
    expect(screen.queryByText(/rm -rf \/tmp\/main/)).toBeNull();

    const waitButton = screen.getByRole("button", { name: "Keep waiting" });
    fireEvent.pointerDown(waitButton);
    fireEvent.click(waitButton);

    expect(mockState.respondToControlRequest).toHaveBeenCalledTimes(1);
    expect(mockState.respondToControlRequest).toHaveBeenCalledWith(
      mockState.runtime,
      ownReq,
      "wait",
    );
  });

  it("guards Stop across AuxiliaryChatBar and ComposerInput so concurrent clicks dispatch once, stays usable with a draft, and reports rejection", async () => {
    let resolveStop: (() => void) | null = null;
    mockState.runtime.chat.stopSend.mockImplementationOnce(
      () =>
        new Promise<{ stopped: boolean }>((resolve) => {
          resolveStop = () => resolve({ stopped: true });
        }),
    );

    render(
      <FloatingChatWindow
        target={{ ...TARGET, running: true }}
        onClose={vi.fn()}
        onDockRight={vi.fn()}
        onPromote={vi.fn()}
      />,
    );

    const stopButtons = screen.getAllByRole("button", {
      name: "Stop",
    }) as HTMLButtonElement[];
    expect(stopButtons).toHaveLength(2);

    // Click both Stop buttons synchronously while the first stop is still pending.
    fireEvent.click(stopButtons[0]!);
    fireEvent.click(stopButtons[1]!);

    expect(mockState.runtime.chat.stopSend).toHaveBeenCalledTimes(1);
    expect(mockState.runtime.chat.stopSend).toHaveBeenCalledWith(TARGET.id);
    for (const button of stopButtons) {
      expect(button.disabled).toBe(true);
    }

    await act(async () => {
      resolveStop?.();
    });
    await waitFor(() => {
      for (const button of screen.getAllByRole("button", {
        name: "Stop",
      }) as HTMLButtonElement[]) {
        expect(button.disabled).toBe(false);
      }
    });

    // Typing a draft keeps Stop beside the disabled busy Send in ComposerInput as well as in AuxiliaryChatBar.
    const textarea = screen.getByPlaceholderText("Send to this session");
    fireEvent.change(textarea, { target: { value: "follow up note" } });
    const remainingStopButtons = screen.getAllByRole("button", { name: "Stop" });
    expect(remainingStopButtons).toHaveLength(2);

    // A rejected stop from AuxiliaryChatBar must report the error rather than failing silently.
    const stopError = new Error("stop transport down");
    mockState.runtime.chat.stopSend.mockRejectedValueOnce(stopError);
    fireEvent.click(remainingStopButtons[0]!);

    await waitFor(() => {
      expect(mockState.surfaceUserActionError).toHaveBeenCalledWith(
        stopError,
        expect.objectContaining({
          action: "message.stop",
          area: "composer",
        }),
      );
    });
  });

  it("never implies queuing or fires sendMessage on a busy floating pane with a draft, while keeping Working and Stop functional", async () => {
    mockState.runtime.chat.sendMessage.mockRejectedValue(
      new Error("session already has an active task"),
    );

    render(
      <FloatingChatWindow
        target={{ ...TARGET, running: true }}
        onClose={vi.fn()}
        onDockRight={vi.fn()}
        onPromote={vi.fn()}
      />,
    );

    const textarea = screen.getByPlaceholderText(
      "Send to this session",
    ) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "draft while busy" } });

    // Must never offer a Queue-labelled send on a secondary pane without queue support.
    expect(screen.queryByRole("button", { name: /queue/i })).toBeNull();
    const busySendButton = screen.getByRole("button", {
      name: "Wait for current turn to finish",
    }) as HTMLButtonElement;
    expect(busySendButton.disabled).toBe(true);
    expect(busySendButton.title).toBe("Wait for current turn to finish");

    // Neither clicking Send nor pressing Enter may invoke sendMessage or clear the draft.
    fireEvent.click(busySendButton);
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(mockState.runtime.chat.sendMessage).not.toHaveBeenCalled();
    expect(textarea.value).toBe("draft while busy");

    // Working row and Stop remain intact and functional (both AuxiliaryChatBar and ComposerInput keep Stop).
    expect(screen.getByText(/Working for /)).toBeTruthy();
    const stopButtons = screen.getAllByRole("button", { name: "Stop" });
    expect(stopButtons).toHaveLength(2);
    fireEvent.click(stopButtons[0]!);
    expect(mockState.runtime.chat.stopSend).toHaveBeenCalledTimes(1);
    expect(mockState.runtime.chat.stopSend).toHaveBeenCalledWith(TARGET.id);
  });
});
