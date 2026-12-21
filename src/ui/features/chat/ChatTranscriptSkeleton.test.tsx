// @vitest-environment jsdom

import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatContract } from "@/ui/workbench/contracts";
import type { ChatMessage } from "@/lib/types";
import { ChatPanel } from "./ChatPanel";
import { ChatTranscriptSkeleton } from "./ChatTranscriptSkeleton";
import { LensMessageView } from "./lens-copilot/components/LensMessageView";
import type { LensChatViewModel } from "./lens-copilot/adapters/chatContractAdapter";

vi.mock("@/stores/userActions", () => ({
  surfaceUserActionError: vi.fn(),
}));

let resizeCallbacks: Array<ResizeObserverCallback> = [];
class CapturingResizeObserver implements ResizeObserver {
  private cb: ResizeObserverCallback;
  constructor(cb: ResizeObserverCallback) {
    this.cb = cb;
    resizeCallbacks.push(cb);
  }
  observe() {}
  unobserve() {}
  disconnect() {
    resizeCallbacks = resizeCallbacks.filter((c) => c !== this.cb);
  }
}

function makeMessages(count: number, prefix = "Msg"): Array<ChatMessage & { kind: "message" }> {
  return Array.from({ length: count }, (_, idx) => ({
    id: `${prefix.toLowerCase()}-${idx}`,
    kind: "message" as const,
    role: idx % 2 === 0 ? ("user" as const) : ("assistant" as const),
    content: `${prefix} line ${idx + 1} with enough prose to measure a real turn height.`,
    timestamp: 1_700_000_000_000 + idx * 1000,
  }));
}

function makeContract(chatId: string, messages: Array<ChatMessage & { kind: "message" }>): ChatContract {
  return {
    core: {
      identity: {
        chatId,
        sessionId: `sess-${chatId}`,
        presentation: "session",
        scope: "operator",
      },
      lifecycle: {
        ready: true,
        inFlight: false,
        bootError: null,
      },
      transcript: {
        rows: messages,
        messages,
        toolCalls: [],
        suggestions: [],
      },
      composer: {
        readonly: false,
        draft: "",
        submit: async () => {},
        stop: async () => {},
      },
    },
    addOns: {
      tools: { available: false, toolCalls: [] },
      history: { available: false, reason: "test" },
      profile: { available: false },
      custom: {},
    },
  } as unknown as ChatContract;
}

function makeViewModel(
  messages: Array<ChatMessage & { kind: "message" }>,
  overrides: Partial<LensChatViewModel> = {},
): LensChatViewModel {
  return {
    chatId: "chat-phone-monotonic",
    sessionId: "sess-phone-monotonic",
    ready: true,
    readonly: false,
    inFlight: false,
    bootError: null,
    rows: messages,
    messages,
    suggestions: [],
    toolCalls: [],
    draft: "",
    submit: () => {},
    submitText: async () => {},
    stop: async () => {},
    canRewind: false,
    listRewindSnapshots: async () => [],
    branchFromMessage: async () => {},
    editMessage: async () => {},
    undoFromMessage: async () => {},
    inspectAuxiliary: async () => {},
    ...overrides,
  };
}

describe("ChatTranscriptSkeleton & ChatPanel reveal polish", () => {
  beforeEach(() => {
    resizeCallbacks = [];
    vi.stubGlobal("ResizeObserver", CapturingResizeObserver);
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    vi.unstubAllGlobals();
    document.documentElement.removeAttribute("data-lens-phone");
  });

  it("shows Obsidian Void skeleton while transcriptReady=false, then crossfades softly into real rows once ready", () => {
    vi.useFakeTimers();
    const emptyContract = makeContract("chat-cold", []);
    const readyContract = makeContract("chat-cold", makeMessages(6, "Ready"));

    const view = render(
      <ChatPanel
        contract={emptyContract}
        transcriptReady={false}
        transcriptFallback={<ChatTranscriptSkeleton className="lens-chat-shell-history" />}
      />,
    );

    expect(screen.getByTestId("chat-transcript-skeleton")).toBeTruthy();
    expect(view.container.textContent).not.toContain("Start with an instruction.");
    expect(view.container.querySelector("[data-lens-copilot]")).toBeNull();

    // Hydration settles -> single paint into real rows with soft reveal crossfade.
    view.rerender(
      <ChatPanel
        contract={readyContract}
        transcriptReady={true}
        transcriptFallback={undefined}
      />,
    );

    const copilot = view.container.querySelector("[data-lens-copilot]");
    expect(copilot?.getAttribute("data-transcript-reveal")).toBe("true");
    expect(screen.getByTestId("chat-transcript-skeleton-exit")).toBeTruthy();
    expect(view.container.textContent).toContain("Ready line 6");

    // Exiting skeleton clears automatically once the ~150ms crossfade finishes.
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(screen.queryByTestId("chat-transcript-skeleton-exit")).toBeNull();
    expect(copilot?.getAttribute("data-transcript-reveal")).toBeNull();
  });

  it("paints warm cached chats immediately with zero skeleton and zero reveal animation", () => {
    const warmContract = makeContract("chat-warm", makeMessages(4, "Warm"));
    const view = render(<ChatPanel contract={warmContract} transcriptReady={true} />);

    expect(screen.queryByTestId("chat-transcript-skeleton")).toBeNull();
    expect(screen.queryByTestId("chat-transcript-skeleton-exit")).toBeNull();
    const copilot = view.container.querySelector("[data-lens-copilot]");
    expect(copilot?.getAttribute("data-transcript-reveal")).toBeNull();
    expect(view.container.textContent).toContain("Warm line 4");
  });

  it("keeps LensMessageView visibleTurnLimit monotonic on phone viewport shrinks (no 10 -> 5 -> 10 thrash)", () => {
    document.documentElement.setAttribute("data-lens-phone", "true");
    Object.defineProperty(window, "innerHeight", { value: 844, configurable: true });
    Object.defineProperty(window, "innerWidth", { value: 390, configurable: true });

    const messages = makeMessages(24, "PhoneTurn");
    const view = render(<LensMessageView viewModel={makeViewModel(messages)} />);

    const initialCount = view.container.querySelectorAll(".lens-copilot__turn").length;
    expect(initialCount).toBeGreaterThanOrEqual(5);

    const scroller = view.container.querySelector("[data-lens-copilot-messages]") as HTMLElement;
    expect(scroller).toBeTruthy();

    // Simulate ResizeObserver reporting a smaller phone scroll viewport (639px vs 844px)
    // as chrome/drawer/keyboard adjusts: rendered turn count must NEVER shrink.
    act(() => {
      for (const cb of resizeCallbacks) {
        cb(
          [
            {
              target: scroller,
              contentRect: { width: 342, height: 480 } as DOMRectReadOnly,
            } as unknown as ResizeObserverEntry,
          ],
          {} as ResizeObserver,
        );
      }
    });

    const afterShrinkCount = view.container.querySelectorAll(".lens-copilot__turn").length;
    expect(afterShrinkCount).toBeGreaterThanOrEqual(initialCount);
  });
});
