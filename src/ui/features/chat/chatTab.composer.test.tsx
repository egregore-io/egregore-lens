// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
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
  layout: { openSurface: vi.fn(() => "brief-surface") },
  runtime: {
    projects: {
      get: vi.fn(async () => ({ sessions: [] })),
      list: vi.fn(async () => ({
        projects: [
          { id: "proj-egregore", name: "Egregore" },
          { id: "proj-lens", name: "Lens" },
        ],
      })),
      // The real wire acknowledgement (projects.set_session_project).
      setSessionProject: vi.fn(async () => true),
    },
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
        session_id: "sess-tab",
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

vi.mock("@/stores/workbench/layout/layoutStore", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/stores/workbench/layout/layoutStore")>()),
  useLayoutPortOptional: () => mockState.layout,
}));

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

import { ChatSurface } from "./ChatSurface";
import { describeDesigns, openComposerMenu, press } from "@/testing/composerDesigns";
import type { WorkbenchPane } from "@/ui/workbench/protocol";

// story 2: a chat tab bound to a native session (the scaffold "chat"
// surface in a pane, as story 1 opens it) wears the full composer and owns
// its session. (Before these ran against FloatingChatWindow.)
function ChatTab({ sessionId }: { sessionId: string }) {
  const pane: WorkbenchPane = {
    id: "chat-tab",
    slot: "main" as WorkbenchPane["slot"],
    chrome: {} as WorkbenchPane["chrome"],
    kind: "chat" as WorkbenchPane["kind"],
    title: "Tab session",
    active: true,
    sessionId,
    chatBinding: { resolverId: "egregore.session", target: { sessionId } },
  };
  return <ChatSurface pane={pane} paneId="chat-tab" />;
}

/** The session roster reports this tab's session as running. */
function rosterRunning() {
  mockState.runtime.sessions.list.mockResolvedValue({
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
      } as unknown as SessionMeta,
    ],
    current_session_id: "sess-main",
  });
}

const TARGET = { id: "sess-tab", title: "Tab session" };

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
      constructor(private readonly report: ResizeObserverCallback) {}
      // A browser tells the size once, right after it was asked to watch.
      observe(target: Element) {
        queueMicrotask(() => act(() => this.report(
          [{ target, contentRect: target.getBoundingClientRect() } as ResizeObserverEntry], this as unknown as ResizeObserver)));
      }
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

describeDesigns("a native chat tab with the real useEgregoreSessionChatPane", (design) => {
  const working = design === "framed" ? /^Working, / : /Working for /;
  it("renders the Working row and Stop for a running session without borrowing main queue/profile", async () => {
    rosterRunning();
    const { container } = render(<ChatTab sessionId={TARGET.id} />);

    const auxbar = container.querySelector(".lens-composer-auxbar");
    expect(auxbar).not.toBeNull();
    expect(auxbar?.querySelector("textarea")).not.toBeNull();
    expect(await screen.findByText(working)).toBeTruthy();
    // the one Stop sits beside Send.
    expect(screen.getAllByRole("button", { name: "Stop" }).length).toBe(1);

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

    render(<ChatTab sessionId={TARGET.id} />);

    expect(await screen.findByText(working)).toBeTruthy();

    // Unrelated session becoming idle must not affect this tab's session.
    act(() => {
      mockState.sessionsChangedHandlers.forEach((handler) =>
        handler({ id: "sess-main", running: false }),
      );
    });
    expect(screen.getByText(working)).toBeTruthy();

    // Exact bound session finishing clears the Working row.
    act(() => {
      mockState.sessionsChangedHandlers.forEach((handler) =>
        handler({ id: TARGET.id, running: false }),
      );
    });
    await waitFor(() => {
      expect(screen.queryByText(working)).toBeNull();
    });
  });

  it("shows and resolves only exact-session control requests without leaking foreign session requests", async () => {
    const foreignReq = makeControlEntry("req-main", "sess-main", "rm -rf /tmp/main");
    const ownReq = makeControlEntry("req-tab", TARGET.id, "git status");
    mockState.controlRequests = [foreignReq, ownReq];

    render(<ChatTab sessionId={TARGET.id} />);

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

  // single Stop/Send button in the send slot (Stop when empty, Send with a draft);
  // the working strip has no second Stop.
  it("guards the one Stop button so repeated clicks dispatch once, switches with a draft, and reports rejection", async () => {
    let resolveStop: (() => void) | null = null;
    mockState.runtime.chat.stopSend.mockImplementationOnce(
      () =>
        new Promise<{ stopped: boolean }>((resolve) => {
          resolveStop = () => resolve({ stopped: true });
        }),
    );

    rosterRunning();
    render(<ChatTab sessionId={TARGET.id} />);

    expect(await screen.findByText(working)).toBeTruthy();
    const stopButtons = screen.getAllByRole("button", {
      name: "Stop",
    }) as HTMLButtonElement[];
    expect(stopButtons).toHaveLength(1);
    const stopButton = stopButtons[0]!;
    expect(stopButton.closest(".lens-composer-send-slot")).not.toBeNull();

    // Click Stop twice synchronously while the first stop is still pending.
    vi.useFakeTimers();
    try {
      fireEvent.click(stopButton);
      fireEvent.click(stopButton);

      expect(mockState.runtime.chat.stopSend).toHaveBeenCalledTimes(1);
      expect(mockState.runtime.chat.stopSend).toHaveBeenCalledWith(TARGET.id);
      expect(stopButton.disabled).toBe(true);

      await act(async () => {
        resolveStop?.();
        await Promise.resolve();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6_050);
      });
      expect(
        (screen.getByRole("button", { name: "Stop" }) as HTMLButtonElement).disabled,
      ).toBe(false);

      // A typed draft keeps the draft and switches the single slot from Stop to busy Send.
      const textarea = document.querySelector("textarea") as HTMLTextAreaElement;
      fireEvent.change(textarea, { target: { value: "follow up note" } });
      expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
      expect(screen.getByRole("button", { name: "Wait for current turn to finish" })).toBeTruthy();
      expect(textarea.value).toBe("follow up note");

      // Clearing the draft restores Stop; a rejected stop reports the error after the confirmation window rather than failing silently.
      fireEvent.change(textarea, { target: { value: "" } });
      const restoredStopButtons = screen.getAllByRole("button", { name: "Stop" });
      expect(restoredStopButtons).toHaveLength(1);
      const stopError = new Error("stop transport down");
      mockState.runtime.chat.stopSend.mockRejectedValueOnce(stopError);
      fireEvent.click(restoredStopButtons[0]!);
      await act(async () => {
        await Promise.resolve();
      });
      expect(mockState.surfaceUserActionError).not.toHaveBeenCalled();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6_050);
      });
      expect(mockState.surfaceUserActionError).toHaveBeenCalledWith(
        stopError,
        expect.objectContaining({
          action: "message.stop",
          area: "composer",
        }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("never implies queuing or fires sendMessage on a busy chat tab with a draft, while keeping Working and Stop functional", async () => {
    mockState.runtime.chat.sendMessage.mockRejectedValue(
      new Error("session already has an active task"),
    );

    rosterRunning();
    render(<ChatTab sessionId={TARGET.id} />);
    expect(await screen.findByText(working)).toBeTruthy();

    const textarea = document.querySelector("textarea") as HTMLTextAreaElement;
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

    // Working row stays intact with no second Stop while draft text occupies the slot;
    // clearing the draft restores the single Stop in the send slot and dispatches stopSend.
    expect(screen.getByText(working)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
    fireEvent.change(textarea, { target: { value: "" } });
    const stopButtons = screen.getAllByRole("button", { name: "Stop" });
    expect(stopButtons).toHaveLength(1);
    fireEvent.click(stopButtons[0]!);
    expect(mockState.runtime.chat.stopSend).toHaveBeenCalledTimes(1);
    expect(mockState.runtime.chat.stopSend).toHaveBeenCalledWith(TARGET.id);
  });

  // story 2: a chat tab bound to a session owns it and wears
  // the full composer; its Brief and project act on that session only.
  it("gives a bound chat tab the full composer, with its own Brief and project", async () => {
    mockState.layout.openSurface.mockClear();
    mockState.runtime.projects.setSessionProject.mockClear();
    render(<ChatTab sessionId={TARGET.id} />);

    expect(document.querySelector(design === "framed" ? ".lens-composer-frame" : ".lens-composer-chrome")).not.toBeNull();

    await press(design, "brief");
    expect(mockState.layout.openSurface).toHaveBeenCalledWith(
      expect.objectContaining({
        presentation: "inspector",
        regionAffinity: "right",
        params: { contributionId: "session_brief", sessionId: TARGET.id },
      }),
    );

    const picker = screen.getByTestId("composer-project-picker");
    fireEvent.pointerDown(picker, { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Lens" }));
    await waitFor(() =>
      expect(mockState.runtime.projects.setSessionProject).toHaveBeenCalledWith(TARGET.id, {
        project_id: "proj-lens",
      }),
    );
  });

  // project writes, visit fencing and render-time meta fencing:
  // chatTabSessionOwnership.test.tsx.

  // P2 / story 2: the bound session's own Brief and context ring
  // stay on the bar wide and narrow (only the door and project fold).
  // story 3: the Lens session's terminal door is its Shell tab's door, on the
  // bar when wide and folded into More with the project when narrow (it was
  // on the pane's Shell button until terminal tabs landed). The ring reports
  // what this session proves.
  it.each([
    ["wide", 900],
    ["narrow", 360],
  ] as const)("keeps the bound session's Brief and context ring when %s", async (_label, width) => {
    const rect = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(
        () =>
          ({ width, height: 40, top: 0, left: 0, right: width, bottom: 40, x: 0, y: 0, toJSON() {} }) as DOMRect,
      );
    try {
      render(<ChatTab sessionId={TARGET.id} />);
      await act(async () => undefined);
      if (design === "framed") {
        // The project stays in view at every width; the rest is in the plus menu.
        expect(screen.getByTestId("composer-project-picker")).toBeTruthy();
        const menu = await openComposerMenu();
        expect(menu.getByTestId("composer-brief-button")).toBeTruthy();
        expect(menu.getByTestId("composer-terminal-door").textContent).toMatch(/Shell/);
        fireEvent.keyDown(document.activeElement!, { key: "Escape" });
        await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
        await press(design, "limits");
        expect(await screen.findByRole("dialog", { name: "Usage limits and context" })).toBeTruthy();
        return;
      }
      expect(screen.queryByRole("button", { name: "Open terminal" })).toBeNull();
      expect(screen.getByRole("button", { name: "Session brief" })).toBeTruthy();
      const ring = screen.getByRole("button", { name: "Context remaining · Not reported" });
      fireEvent.click(ring);
      expect(screen.getByRole("dialog", { name: "Usage limits and context" })).toBeTruthy();
      if (width === 360) {
        // The project folded into More, with the same picker.
        expect(screen.queryByTestId("composer-project-picker")).toBeNull();
        // The project and the Shell door folded into More.
        expect(screen.queryByTestId("composer-terminal-door")).toBeNull();
        expect(screen.getByTestId("composer-overflow-count").textContent).toBe("2");
      } else {
        expect(screen.getByTestId("composer-project-picker")).toBeTruthy();
        expect(screen.getByTestId("composer-terminal-door").getAttribute("aria-label")).toMatch(/Shell$/);
        expect(screen.queryByTestId("composer-overflow")).toBeNull();
      }
    } finally {
      rect.mockRestore();
    }
  });
});
