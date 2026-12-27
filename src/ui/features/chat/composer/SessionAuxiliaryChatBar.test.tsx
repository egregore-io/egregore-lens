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
  surfaceUserActionError: vi.fn(),
  runtime: { chat: { respondControl: vi.fn() } },
}));

vi.mock("@/stores/userActions", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/stores/userActions")>();
  return {
    ...actual,
    surfaceUserActionError: (...args: unknown[]) =>
      state.surfaceUserActionError(...args),
  };
});

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({
    listProviders: vi.fn().mockResolvedValue({ groups: [] }),
    getSubscriptionUsage: vi
      .fn()
      .mockResolvedValue({ available: false, buckets: [] }),
  }),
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
import { ComposerInput } from "./ComposerInput";
import { describeDesigns, showWaiting } from "@/testing/composerDesigns";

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
        stop: state.chat.stop,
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
  state.surfaceUserActionError.mockClear();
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

describeDesigns("SessionAuxiliaryChatBar unified control requests and queue rows", (design) => {
  it("pages across multiple session control requests (1/2, 2/2) and responds to the active paged request", () => {
    const req1 = makeControlEntry("r1", "npm test");
    const req2 = makeControlEntry("r2", "cargo build");
    state.controlRequests = [req1, req2];

    render(
      <ChatContractProvider contract={makeSessionContract()}>
        <AuxiliaryChatBar><ComposerInput /></AuxiliaryChatBar>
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
        <AuxiliaryChatBar><ComposerInput /></AuxiliaryChatBar>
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
        <AuxiliaryChatBar><ComposerInput /></AuxiliaryChatBar>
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
        <AuxiliaryChatBar><ComposerInput /></AuxiliaryChatBar>
      </ChatContractProvider>,
    );

    showWaiting();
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

    const steerButtons = screen.getAllByRole("button", { name: design === "framed" ? "Send now" : "Steer" });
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

  it("keeps pager buttons mounted and retains keyboard focus across boundary and middle paging", () => {
    const req1 = makeControlEntry("r1", "npm test");
    const req2 = makeControlEntry("r2", "cargo build");
    const req3 = makeControlEntry("r3", "pnpm lint");
    state.controlRequests = [req1, req2, req3];

    render(
      <ChatContractProvider contract={makeSessionContract()}>
        <AuxiliaryChatBar><ComposerInput /></AuxiliaryChatBar>
      </ChatContractProvider>,
    );

    const prevButton = screen.getByRole("button", {
      name: "Previous request",
    }) as HTMLButtonElement;
    const nextButton = screen.getByRole("button", {
      name: "Next request",
    }) as HTMLButtonElement;

    // 1/3 -> 2/3: Next button stays mounted and keeps keyboard focus.
    nextButton.focus();
    expect(document.activeElement).toBe(nextButton);
    fireEvent.click(nextButton);
    expect(screen.getByText("2/3")).toBeTruthy();
    expect(nextButton.isConnected).toBe(true);
    expect(prevButton.isConnected).toBe(true);
    expect(document.activeElement).toBe(nextButton);

    // 2/3 -> 3/3: Next becomes disabled at the boundary, focus shifts cleanly to enabled Previous button.
    fireEvent.click(nextButton);
    expect(screen.getByText("3/3")).toBeTruthy();
    expect(nextButton.disabled).toBe(true);
    expect(prevButton.disabled).toBe(false);
    expect(document.activeElement).toBe(prevButton);

    // 3/3 -> 2/3 -> 1/3: Previous becomes disabled at start boundary, focus shifts cleanly to enabled Next button.
    fireEvent.click(prevButton);
    expect(screen.getByText("2/3")).toBeTruthy();
    expect(document.activeElement).toBe(prevButton);
    fireEvent.click(prevButton);
    expect(screen.getByText("1/3")).toBeTruthy();
    expect(prevButton.disabled).toBe(true);
    expect(nextButton.disabled).toBe(false);
    expect(document.activeElement).toBe(nextButton);
  });

  it("tracks exact requestId in the held-press guard when a successor reuses the same logical key", () => {
    const req1: ControlRequestEntry = {
      ...makeControlEntry("req-1", "long task"),
      key: "task_wait:shared-task",
    };
    const req2: ControlRequestEntry = {
      ...makeControlEntry("req-2", "long task"),
      key: "task_wait:shared-task",
    };
    state.controlRequests = [req1];

    const view = render(
      <ChatContractProvider contract={makeSessionContract()}>
        <AuxiliaryChatBar><ComposerInput /></AuxiliaryChatBar>
      </ChatContractProvider>,
    );

    const btn1 = screen.getByRole("button", { name: "Keep waiting" });
    btn1.focus();
    fireEvent.pointerDown(btn1);
    fireEvent.mouseDown(btn1);

    // Successor arrives with the same logical key (`task_wait:shared-task`) but a new `requestId`.
    state.controlRequests = [req2];
    view.rerender(
      <ChatContractProvider contract={makeSessionContract()}>
        <AuxiliaryChatBar><ComposerInput /></AuxiliaryChatBar>
      </ChatContractProvider>,
    );

    const btn2 = screen.getByRole("button", { name: "Keep waiting" });
    expect(btn1.isConnected).toBe(false);
    expect(btn2).not.toBe(btn1);

    fireEvent.pointerUp(btn2);
    fireEvent.mouseUp(btn2);
    fireEvent.click(btn2);
    expect(state.respondToControlRequest).not.toHaveBeenCalled();

    // A fresh press/click on the successor request succeeds.
    fireEvent.pointerDown(btn2);
    fireEvent.mouseDown(btn2);
    fireEvent.pointerUp(btn2);
    fireEvent.mouseUp(btn2);
    fireEvent.click(btn2);
    expect(state.respondToControlRequest).toHaveBeenCalledTimes(1);
    expect(state.respondToControlRequest).toHaveBeenCalledWith(
      state.runtime,
      req2,
      "wait",
    );
  });

  // one Stop, beside Send; the working strip has none.
  it("guards the one Stop beside Send so repeated clicks interrupt once, and reports stop rejections", async () => {
    let resolveStop: (() => void) | null = null;
    state.chat.inFlight = true;
    state.chat.stop = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveStop = resolve;
        }),
    );

    render(
      <ChatContractProvider contract={makeSessionContract()}>
        <AuxiliaryChatBar showWorkingState>
          <ComposerInput placeholder="Message" />
        </AuxiliaryChatBar>
      </ChatContractProvider>,
    );

    const stopButtons = screen.getAllByRole("button", {
      name: "Stop",
    }) as HTMLButtonElement[];
    expect(stopButtons).toHaveLength(1);
    expect(stopButtons[0]!.closest(".lens-composer-send-slot")).not.toBeNull();

    vi.useFakeTimers();
    try {
      fireEvent.click(stopButtons[0]!);
      fireEvent.click(stopButtons[0]!);

      expect(state.chat.stop).toHaveBeenCalledTimes(1);
      expect(stopButtons[0]!.disabled).toBe(true);

      await act(async () => {
        resolveStop?.();
        await Promise.resolve();
      });
      // Let the first stop's confirmation window finish before issuing the rejected retry.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6_050);
      });

      const stopError = new Error("session stop failed");
      state.chat.stop.mockRejectedValueOnce(stopError);
      fireEvent.click(stopButtons[0]!);
      await act(async () => {
        await Promise.resolve();
      });
      expect(state.surfaceUserActionError).not.toHaveBeenCalled();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6_050);
      });
      expect(state.surfaceUserActionError).toHaveBeenCalledWith(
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

  it("renders queued-in-agent tray count, Nexus overflow, Send now sending states, and clears when drained", () => {
    const sendQueuedNow = vi.fn(async () => {});
    const makeNativeQueueContract = (
      pendingMessages: PendingMessage[],
      nativeQueueSummary?: {
        trayCount: number;
        trayMessageCount: number;
        trayCapacity: number;
        overflowCount: number;
        sending: boolean;
        sendNowAvailable: boolean;
        lastSendNowTrigger?: "manual" | "auto_threshold";
      },
    ): ChatContract =>
      buildChatContract({
        ...makeSessionContract(),
        addOns: {
          ...createUnavailableChatAddOns(),
          queue: {
            available: true,
            authority: "runtime",
            redirectMode: "none",
            pendingMessages,
            sendQueuedNow,
            ...(nativeQueueSummary ? { nativeQueueSummary } : {}),
          },
        },
      });

    const waitingMessages: PendingMessage[] = [
      {
        id: "cmd_1",
        commandId: "cmd_1",
        content: "check the build log",
        timestamp: 1000,
        state: "completed",
        deliveryEvidence: "native_queued",
        queueOrigin: "operator",
        queueLocation: "agent_tray",
        queueMessageCount: 1,
        readOnly: true,
      },
      {
        id: "native-tray:bus:m_2",
        content: "triage ping",
        timestamp: 0,
        state: "completed",
        deliveryEvidence: "native_queued",
        queueOrigin: "bus",
        queueLocation: "agent_tray",
        queueMessageCount: 2,
        readOnly: true,
      },
      {
        id: "native-overflow:bus:m_17",
        content: "overflow from pilot",
        timestamp: 1700,
        state: "queued",
        deliveryEvidence: "nexus_overflow",
        queueOrigin: "bus",
        queueLocation: "nexus_overflow",
        queueFrom: "pilot",
        queueMessageCount: 1,
        readOnly: true,
      },
    ];

    const view = render(
      <ChatContractProvider
        contract={makeNativeQueueContract(waitingMessages, {
          trayCount: 2,
          trayMessageCount: 3,
          trayCapacity: 16,
          overflowCount: 1,
          sending: false,
          sendNowAvailable: true,
        })}
      >
        <AuxiliaryChatBar><ComposerInput /></AuxiliaryChatBar>
      </ChatContractProvider>,
    );

    // (Operator): bus deliveries are not counted or shown in the queue bar;
    // only the operator's own tray row remains.
    expect(screen.getByText("1 queued in agent")).toBeTruthy();
    // D-91 (a): read-only terminal queue rows show "In terminal queue" with an edit-in-terminal note.
    expect(screen.getAllByText("In terminal queue")).toHaveLength(1);
    expect(screen.getAllByText("Edit in terminal")).toHaveLength(1);
    expect(screen.queryByText("Waiting in Nexus")).toBeNull();
    expect(screen.queryByText(/Bus/)).toBeNull();
    expect(screen.queryByText(/pilot/)).toBeNull();
    expect(screen.queryByText("triage ping")).toBeNull();
    expect(screen.queryByText("overflow from pilot")).toBeNull();
    // Read-only tray and bus overflow rows must not expose edit/cancel buttons.
    expect(screen.queryByRole("button", { name: "Edit queued message" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Cancel queued message" })).toBeNull();

    showWaiting();
    const sendNowBtn = screen.getByRole("button", {
      name: "Send queued now",
    }) as HTMLButtonElement;
    expect(sendNowBtn.disabled).toBe(false);
    fireEvent.click(sendNowBtn);
    expect(sendQueuedNow).toHaveBeenCalledTimes(1);

    // Auto-10 Send now transitions summary and rows visibly to sending.
    view.rerender(
      <ChatContractProvider
        contract={makeNativeQueueContract(
          waitingMessages.slice(0, 2).map((m) => ({
            ...m,
            state: "started",
            deliveryEvidence: "dispatching",
          })),
          {
            trayCount: 2,
            trayMessageCount: 10,
            trayCapacity: 16,
            overflowCount: 0,
            sending: true,
            sendNowAvailable: false,
            lastSendNowTrigger: "auto_threshold",
          },
        )}
      >
        <AuxiliaryChatBar><ComposerInput /></AuxiliaryChatBar>
      </ChatContractProvider>,
    );
    // 10 tray messages minus the 2-message bus batch: only the operator's 8.
    expect(screen.getByText("Auto-sending 8 to agent…")).toBeTruthy();
    expect(screen.getAllByText("Sending")).toHaveLength(1);
    showWaiting();
    const sendingBtn = screen.getByRole("button", {
      name: "Sending…",
    }) as HTMLButtonElement;
    expect(sendingBtn.disabled).toBe(true);

    // While sending is still true even after trayCount reaches 0, the bar and
    // disabled Sending… button remain steady without flickering.
    view.rerender(
      <ChatContractProvider
        contract={makeNativeQueueContract([], {
          trayCount: 0,
          trayMessageCount: 0,
          trayCapacity: 16,
          overflowCount: 0,
          sending: true,
          sendNowAvailable: false,
          lastSendNowTrigger: "manual",
        })}
      >
        <AuxiliaryChatBar><ComposerInput /></AuxiliaryChatBar>
      </ChatContractProvider>,
    );
    expect(screen.getByText("Sending queued messages to agent…")).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: "Sending…" }) as HTMLButtonElement).disabled,
    ).toBe(true);

    // Once agy drains the tray and clears sending, the queue bar disappears completely.
    view.rerender(
      <ChatContractProvider contract={makeNativeQueueContract([])}>
        <AuxiliaryChatBar><ComposerInput /></AuxiliaryChatBar>
      </ChatContractProvider>,
    );
    expect(screen.queryByTestId("durable-command-queue")).toBeNull();
  });

  it("(Finding 4): keeps reported TUI counts independent of unmatched durable commands and gates Dismiss off synthetic tray/overflow rows", () => {
    const removeQueuedMessage = vi.fn();
    const contract = buildChatContract({
      ...makeSessionContract(),
      addOns: {
        ...createUnavailableChatAddOns(),
        queue: {
          available: true,
          authority: "runtime",
          redirectMode: "none",
          removeQueuedMessage,
          sendQueuedNow: vi.fn(async () => {}),
          nativeQueueSummary: {
            trayCount: 1,
            trayMessageCount: 1,
            trayCapacity: 16,
            overflowCount: 1,
            sending: false,
            sendNowAvailable: true,
          },
          pendingMessages: [
            {
              id: "native-tray:bus:m_2",
              content: "synthetic bus tray row",
              timestamp: 0,
              state: "completed",
              deliveryEvidence: "native_queued",
              queueOrigin: "bus",
              queueLocation: "agent_tray",
              queueMessageCount: 1,
              readOnly: true,
              dismissible: false,
            },
            {
              id: "native-overflow:bus:m_17",
              content: "synthetic bus overflow row",
              timestamp: 1700,
              state: "queued",
              deliveryEvidence: "nexus_overflow",
              queueOrigin: "bus",
              queueLocation: "nexus_overflow",
              queueFrom: "pilot",
              queueMessageCount: 1,
              readOnly: true,
              dismissible: false,
            },
            {
              id: "cmd_durable_unmatched",
              commandId: "cmd_durable_unmatched",
              content: "unmatched durable queued command",
              timestamp: 1800,
              state: "queued",
            },
            {
              id: "cmd_unconfirmed",
              commandId: "cmd_unconfirmed",
              content: "unconfirmed awaiting native input",
              timestamp: 1900,
              state: "completed",
              deliveryEvidence: "terminal_uncertain",
              readOnly: true,
            },
          ],
        },
      },
    });

    render(
      <ChatContractProvider contract={contract}>
        <AuxiliaryChatBar><ComposerInput /></AuxiliaryChatBar>
      </ChatContractProvider>,
    );

    // Reported TUI count is NOT inflated by cmd_durable_unmatched, and
    // the bus tray/overflow rows are subtracted from the tray/Nexus counts.
    expect(
      screen.getByText("1 queued · 1 need attention"),
    ).toBeTruthy();
    expect(screen.queryByText("synthetic bus tray row")).toBeNull();
    expect(screen.queryByText("synthetic bus overflow row")).toBeNull();

    // Only the command-backed read-only row (cmd_unconfirmed) offers Dismiss — NOT synthetic tray/overflow rows.
    const dismissButtons = screen.getAllByRole("button", {
      name: "Dismiss queue message",
    });
    expect(dismissButtons).toHaveLength(1);
    fireEvent.click(dismissButtons[0]!);
    expect(removeQueuedMessage).toHaveBeenCalledTimes(1);
    expect(removeQueuedMessage).toHaveBeenCalledWith("cmd_unconfirmed");
  });

  describe("bus deliveries never appear in the queue bar", () => {
    const sendQueuedNow = vi.fn(async () => {});
    // The exact raw shape Operator saw: a bus batch the TUI tray holds, whose
    // preview is the injected <nexus-batch> envelope.
    const busTrayRow: PendingMessage = {
      id: "native-tray:bus:m_a1,m_a2",
      content:
        '<nexus-batch count="2"> <nexus id="m_a1" from="triage" thread="t_1">ping</nexus>…',
      timestamp: 0,
      state: "completed",
      deliveryEvidence: "native_queued",
      queueOrigin: "bus",
      queueLocation: "agent_tray",
      queueMessageCount: 2,
      readOnly: true,
      dismissible: false,
    };
    const busOverflowRow: PendingMessage = {
      id: "native-overflow:bus:m_b9",
      content: '<nexus id="m_b9" from="navigator">review done</nexus>',
      timestamp: 1700,
      state: "queued",
      deliveryEvidence: "nexus_overflow",
      queueOrigin: "bus",
      queueLocation: "nexus_overflow",
      queueFrom: "navigator",
      queueMessageCount: 1,
      readOnly: true,
      dismissible: false,
    };
    const ownTrayRow: PendingMessage = {
      id: "cmd_own",
      commandId: "cmd_own",
      content: "also check the release notes",
      timestamp: 1000,
      state: "completed",
      deliveryEvidence: "native_queued",
      queueOrigin: "operator",
      queueLocation: "agent_tray",
      queueMessageCount: 1,
      readOnly: true,
    };
    const tuiTrayRow: PendingMessage = {
      id: "native-tray:terminal:2:typed in tui",
      content: "typed in tui",
      timestamp: 0,
      state: "completed",
      deliveryEvidence: "native_queued",
      queueOrigin: "terminal",
      queueLocation: "agent_tray",
      queueMessageCount: 1,
      readOnly: true,
      dismissible: false,
    };
    const ownDurableRow: PendingMessage = {
      id: "cmd_durable",
      commandId: "cmd_durable",
      content: "queued while the agent works",
      timestamp: 1100,
      state: "queued",
      mode: "queue",
    };
    const contractWith = (
      pendingMessages: PendingMessage[],
      nativeQueueSummary?: {
        trayCount: number;
        trayMessageCount: number;
        trayCapacity: number;
        overflowCount: number;
        sending: boolean;
        sendNowAvailable: boolean;
      },
    ): ChatContract =>
      buildChatContract({
        ...makeSessionContract(),
        addOns: {
          ...createUnavailableChatAddOns(),
          queue: {
            available: true,
            authority: "runtime",
            redirectMode: "native_steer",
            pendingMessages,
            sendQueuedNow,
            ...(nativeQueueSummary ? { nativeQueueSummary } : {}),
          },
        },
      });

    it("renders no queue bar at all when only bus deliveries are pending", () => {
      render(
        <ChatContractProvider
          contract={contractWith([busTrayRow, busOverflowRow], {
            trayCount: 1,
            trayMessageCount: 2,
            trayCapacity: 16,
            overflowCount: 1,
            sending: false,
            sendNowAvailable: true,
          })}
        >
          <AuxiliaryChatBar><ComposerInput /></AuxiliaryChatBar>
        </ChatContractProvider>,
      );
      expect(screen.queryByTestId("durable-command-queue")).toBeNull();
      expect(screen.queryByText(/Bus/)).toBeNull();
      expect(screen.queryByText(/nexus/)).toBeNull();
      expect(screen.queryByText(/waiting in Nexus/)).toBeNull();
      expect(screen.queryByRole("button", { name: "Send queued now" })).toBeNull();
    });

    it("does not show Sending N to agent for a tray flush that only carries bus deliveries", () => {
      render(
        <ChatContractProvider
          contract={contractWith(
            [{ ...busTrayRow, state: "started", deliveryEvidence: "dispatching" }],
            {
              trayCount: 1,
              trayMessageCount: 2,
              trayCapacity: 16,
              overflowCount: 0,
              sending: true,
              sendNowAvailable: false,
            },
          )}
        >
          <AuxiliaryChatBar><ComposerInput /></AuxiliaryChatBar>
        </ChatContractProvider>,
      );
      expect(screen.queryByTestId("durable-command-queue")).toBeNull();
      expect(screen.queryByText(/Sending/)).toBeNull();
    });

    it("keeps the operator's own, TUI-typed and durable rows and excludes bus rows from every count", () => {
      render(
        <ChatContractProvider
          contract={contractWith(
            [ownTrayRow, busTrayRow, tuiTrayRow, busOverflowRow, ownDurableRow],
            {
              trayCount: 3,
              trayMessageCount: 4,
              trayCapacity: 16,
              overflowCount: 1,
              sending: false,
              sendNowAvailable: true,
            },
          )}
        >
          <AuxiliaryChatBar><ComposerInput /></AuxiliaryChatBar>
        </ChatContractProvider>,
      );
      showWaiting();
      const bar = screen.getByTestId("durable-command-queue");
      // 4 tray messages minus the 2-message bus batch; the bus overflow row is
      // not "waiting in Nexus" for the operator.
      expect(screen.getByText("2 queued in agent · 1 queued")).toBeTruthy();
      expect(screen.getByText("also check the release notes")).toBeTruthy();
      expect(screen.getByText("typed in tui")).toBeTruthy();
      expect(screen.getByText("TUI ·")).toBeTruthy();
      expect(screen.getByText("queued while the agent works")).toBeTruthy();
      expect(bar.textContent).not.toMatch(/Bus|nexus|triage|navigator|Waiting in Nexus/);
      // Send now still targets the operator's own tray rows.
      expect(screen.getByRole("button", { name: "Send queued now" })).toBeTruthy();
    });

    it("leaves a bus-free queue (own rows, steering) untouched", () => {
      const steering: PendingMessage = {
        ...ownDurableRow,
        id: "cmd_steer",
        commandId: "cmd_steer",
        content: "steer: stop and fix the test first",
        mode: "redirect",
      };
      render(
        <ChatContractProvider
          contract={contractWith([ownDurableRow, steering])}
        >
          <AuxiliaryChatBar><ComposerInput /></AuxiliaryChatBar>
        </ChatContractProvider>,
      );
      expect(screen.getByTestId("durable-command-queue")).toBeTruthy();
      expect(screen.getByText("queued while the agent works")).toBeTruthy();
      expect(screen.getByText("steer: stop and fix the test first")).toBeTruthy();
    });
  });
});
