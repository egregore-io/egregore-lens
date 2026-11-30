// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PendingMessage } from "@/ports";
import type { ControlRequestEntry } from "@/stores/controlRequests/controlRequests";
import {
  buildChatContract,
  createUnavailableChatAddOns,
  type ChatContract,
} from "@/ui/workbench/contracts";
import { ChatContractProvider } from "../chatContractContext";

const state = vi.hoisted(() => ({
  chat: {
    sessionId: "sess-1" as string | null,
    activeSessionMeta: null,
    inFlight: false,
    overseerStatus: null,
    pendingMessages: [] as PendingMessage[],
    removeQueuedMessage: vi.fn(),
    sendQueuedMessages: vi.fn(async () => {}),
    snapshot: null,
    stop: vi.fn(),
    toolCalls: [],
  },
  controlRequests: [] as ControlRequestEntry[],
  respondToControlRequest: vi.fn(
    async (_runtime: unknown, _entry: unknown, _action: unknown) => ({
      success: true,
    }),
  ),
  runtime: { chat: { respondControl: vi.fn() } },
}));

vi.mock("@/runtime", () => ({
  useLensRuntime: () => state.runtime,
  useLensRuntimeOptional: () => state.runtime,
}));

vi.mock("@/stores/session/sessions", () => ({
  useChatPort: () => state.chat,
}));

vi.mock("@/stores/ai/scaffolds", () => ({
  useScaffoldPort: () => ({ getScaffold: () => undefined }),
}));

vi.mock("@/stores/controlRequests/controlRequests", () => ({
  useControlRequests: () => state.controlRequests,
  respondToControlRequest: (
    runtime: unknown,
    entry: unknown,
    action: unknown,
  ) => state.respondToControlRequest(runtime, entry, action),
}));

vi.mock("./ProjectScopeBar", () => ({
  ProjectScopeBar: () => <div data-testid="project-scope-bar" />,
}));

import { AuxiliaryChatBar } from "./AuxiliaryChatBar";

function makeSessionContract(): ChatContract {
  const unavailable = createUnavailableChatAddOns("not available");
  return buildChatContract({
    core: {
      identity: {
        chatId: "session-chat-1",
        scope: "primary",
        sessionId: "sess-1",
      },
      transcript: {
        hydrationStatus: "idle",
        messages: [],
        projectionMode: "current_surface",
        rows: [],
        snapshot: null,
        toolCalls: [],
        viewport: null,
      },
      composer: {
        mode: "stream",
        readonly: false,
        submit: vi.fn(),
      },
      lifecycle: {
        activeSessionMeta: null,
        bootError: null,
        inFlight: state.chat.inFlight,
        ready: true,
        status: state.chat.inFlight ? "running" : "ready",
      },
    },
    addOns: {
      ...unavailable,
      queue: {
        available: true,
        authority: "client",
        pendingMessages: state.chat.pendingMessages,
        removeQueuedMessage: state.chat.removeQueuedMessage,
        sendQueuedMessages: state.chat.sendQueuedMessages,
      },
    },
  });
}

function makeControlEntry(
  id: string,
  command: string,
  resolution: ControlRequestEntry["resolution"] = null,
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
    sessionId: "sess-1",
    receivedAt: 1000,
    answering: false,
    resolution,
  };
}

beforeEach(() => {
  state.chat.sessionId = "sess-1";
  state.chat.inFlight = false;
  state.chat.pendingMessages = [];
  state.chat.removeQueuedMessage = vi.fn();
  state.chat.sendQueuedMessages = vi.fn(async () => {});
  state.chat.stop = vi.fn();
  state.chat.toolCalls = [];
  state.controlRequests = [];
  state.respondToControlRequest = vi.fn(
    async (_runtime: unknown, _entry: unknown, _action: unknown) => ({
      success: true,
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("SessionAuxiliaryChatBar unified control requests and queue rows", () => {
  it("pages across multiple session control requests (1/2, 2/2) and responds to the active paged request", () => {
    const req1 = makeControlEntry("r1", "npm test");
    const req2 = makeControlEntry("r2", "cargo build");
    state.controlRequests = [req1, req2];

    render(
      <ChatContractProvider contract={makeSessionContract()}>
        <AuxiliaryChatBar />
      </ChatContractProvider>,
    );

    expect(screen.getByText("Still running: npm test")).toBeTruthy();
    expect(screen.getByText("1/2")).toBeTruthy();

    const prevButton = screen.getByRole("button", {
      name: "Previous request",
    }) as HTMLButtonElement;
    const nextButton = screen.getByRole("button", {
      name: "Next request",
    }) as HTMLButtonElement;
    expect(prevButton.disabled).toBe(true);
    expect(nextButton.disabled).toBe(false);

    fireEvent.click(nextButton);
    expect(screen.getByText("Still running: cargo build")).toBeTruthy();
    expect(screen.getByText("2/2")).toBeTruthy();

    const waitButton = screen.getByRole("button", { name: "Keep waiting" });
    fireEvent.pointerDown(waitButton);
    fireEvent.click(waitButton);
    expect(state.respondToControlRequest).toHaveBeenCalledWith(
      state.runtime,
      req2,
      "wait",
    );

    fireEvent.click(screen.getByRole("button", { name: "Previous request" }));
    expect(screen.getByText("Still running: npm test")).toBeTruthy();
    expect(screen.getByText("1/2")).toBeTruthy();
  });

  it("shows SettledControlRequestRow after resolving a session control request and auto-retires after 2800ms", () => {
    vi.useFakeTimers();
    const pendingReq = makeControlEntry("r1", "npm test");
    state.controlRequests = [pendingReq];

    const view = render(
      <ChatContractProvider contract={makeSessionContract()}>
        <AuxiliaryChatBar />
      </ChatContractProvider>,
    );
    expect(screen.getByText("Still running: npm test")).toBeTruthy();

    state.controlRequests = [
      makeControlEntry("r1", "npm test", {
        action: "wait",
        source: "user",
        success: true,
        note: null,
        resolvedAt: 2000,
      }),
    ];
    view.rerender(
      <ChatContractProvider contract={makeSessionContract()}>
        <AuxiliaryChatBar />
      </ChatContractProvider>,
    );

    const settled = view.container.querySelector("[data-aux-notice-strip]");
    expect(settled).not.toBeNull();
    expect(settled?.getAttribute("data-settled-state")).toBe("lens");
    expect(settled?.getAttribute("data-tone")).toBe("good");
    expect(screen.getByText("Answered in Lens")).toBeTruthy();
    expect(screen.getByText(/Keep waiting · Still running: npm test/)).toBeTruthy();

    act(() => {
      vi.advanceTimersByTime(2800);
    });
    expect(screen.queryByText("Answered in Lens")).toBeNull();
  });

  it("renders session pendingMessages through unified DurableQueueRows with working Steer, Remove, Send all, and no Edit/Reorder buttons", async () => {
    state.chat.pendingMessages = [
      { id: "m1", content: "First queued follow-up", timestamp: 1 },
      { id: "m2", content: "Second queued follow-up", timestamp: 2 },
    ];

    render(
      <ChatContractProvider contract={makeSessionContract()}>
        <AuxiliaryChatBar />
      </ChatContractProvider>,
    );

    const queue = screen.getByTestId("durable-command-queue");
    expect(queue.textContent).toContain("First queued follow-up");
    expect(queue.textContent).toContain("Second queued follow-up");

    // Edit and Reorder controls must be omitted when session queue does not expose them.
    expect(
      screen.queryByRole("button", { name: "Edit queued message" }),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Move queued message up" }),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Move queued message down" }),
    ).toBeNull();

    const steerButtons = screen.getAllByRole("button", { name: "Steer" });
    expect(steerButtons).toHaveLength(2);
    fireEvent.click(steerButtons[0]!);
    expect(state.chat.sendQueuedMessages).toHaveBeenCalledWith(["m1"]);

    const removeButtons = screen.getAllByRole("button", {
      name: "Remove queued message",
    });
    expect(removeButtons).toHaveLength(2);
    fireEvent.click(removeButtons[1]!);
    expect(state.chat.removeQueuedMessage).toHaveBeenCalledWith("m2");

    const sendAll = screen.getByRole("button", { name: "Send all" });
    fireEvent.click(sendAll);
    expect(state.chat.sendQueuedMessages).toHaveBeenCalledWith();
  });
});
