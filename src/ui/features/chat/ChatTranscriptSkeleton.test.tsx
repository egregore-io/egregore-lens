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

  it.each([507, 710])("waits for a cached session refresh at %i ms within the original budget", (delay) => {
    vi.useFakeTimers();
    const panel = (pending: boolean) => (
      <ChatPanel contract={makeContract("lane", makeMessages(pending ? 6 : 8))}
        transcriptPaintKey="lane" transcriptRefreshPending={pending} />
    );
    const view = render(panel(true));
    const messages = view.container.querySelector<HTMLElement>("[data-lens-copilot-messages]")!;
    Object.defineProperties(messages, { clientHeight: { value: 400 }, scrollHeight: { value: 400 } });
    act(() => vi.advanceTimersByTime(450));
    expect(messages.textContent).toContain("Msg line 6");
    expect(screen.getByTestId("chat-transcript-skeleton")).toBeTruthy();
    act(() => vi.advanceTimersByTime(delay - 450));
    if (delay > 600) expect(screen.queryByTestId("chat-transcript-skeleton")).toBeNull();
    view.rerender(panel(false));
    expect(messages.textContent).toContain("Msg line 8");
    if (delay < 600) {
      act(() => vi.advanceTimersByTime(16));
      expect(screen.getByTestId("chat-transcript-skeleton")).toBeTruthy();
    }
    act(() => vi.advanceTimersByTime(48));
    expect(screen.queryByTestId("chat-transcript-skeleton")).toBeNull();
  });

  it("holds the opening through a slow refresh and restored scroll even after the skeleton expires", () => {
    vi.useFakeTimers();
    const panel = (pending: boolean) => (
      <>
        <div data-lens-opening="later" />
        <ChatPanel contract={makeContract("lane", makeMessages(pending ? 6 : 8))}
          transcriptPaintKey="lane" transcriptRefreshPending={pending} />
      </>
    );
    const view = render(panel(true));
    const chat = view.container.querySelector<HTMLElement>(".lens-chat-shell-root")!;
    const messages = chat.querySelector<HTMLElement>("[data-lens-copilot-messages]")!;
    Object.defineProperties(messages, { clientHeight: { value: 400 }, scrollHeight: { value: 800 } });
    act(() => vi.advanceTimersByTime(600));
    act(() => vi.advanceTimersByTime(300));
    expect(screen.queryByTestId("chat-transcript-skeleton-exit")).toBeNull();
    expect(chat.hasAttribute("data-lens-opening-pending")).toBe(true);
    view.rerender(panel(false));
    act(() => vi.advanceTimersByTime(80));
    expect(chat.hasAttribute("data-lens-opening-pending")).toBe(true);
    messages.setAttribute("data-transcript-restoring", "true");
    messages.scrollTop = 400;
    act(() => vi.advanceTimersByTime(80));
    expect(chat.hasAttribute("data-lens-opening-pending")).toBe(true);
    messages.removeAttribute("data-transcript-restoring");
    act(() => vi.advanceTimersByTime(48));
    expect(chat.hasAttribute("data-lens-opening-pending")).toBe(false);
    expect(chat.dataset.lensOpeningChat).toBe("ready");
  });

  it("counts a resolved empty conversation but never its cold skeleton", () => {
    vi.useFakeTimers();
    const panel = (ready: boolean) => (
      <>
        <div data-lens-opening="later" />
        <ChatPanel contract={makeContract("empty", [])} transcriptReady={ready}
          transcriptFallback={ready ? undefined : <ChatTranscriptSkeleton />} />
      </>
    );
    const view = render(panel(false));
    expect(view.container.querySelector("[data-lens-opening-pending]")).toBeTruthy();
    view.rerender(panel(true));
    act(() => vi.advanceTimersByTime(200));
    expect(view.container.querySelector("[data-lens-opening-pending]")).toBeNull();
    expect(view.container.querySelector('[data-lens-opening-chat="ready"]')).toBeTruthy();
  });

  it("keeps a cached transcript mounted until measured and pinned, without covering live updates", () => {
    vi.useFakeTimers();
    const panel = (count: number, key = "lane") => (
      <ChatPanel contract={makeContract("lane", makeMessages(count))} transcriptPaintKey={key}
        composer={<textarea defaultValue="my draft" />} />
    );
    const view = render(panel(6));
    const input = screen.getByRole("textbox");
    input.focus();
    const messages = view.container.querySelector<HTMLElement>("[data-lens-copilot-messages]")!;
    expect(messages).toBeTruthy();
    Object.defineProperties(messages, { clientHeight: { value: 400 }, scrollHeight: { value: 800 } });
    messages.scrollTop = 100;
    act(() => vi.advanceTimersByTime(80));
    expect(screen.getByTestId("chat-transcript-skeleton")).toBeTruthy();
    messages.scrollTop = 400;
    messages.setAttribute("data-transcript-deferred", "true");
    act(() => vi.advanceTimersByTime(80));
    expect(screen.getByTestId("chat-transcript-skeleton")).toBeTruthy();
    messages.removeAttribute("data-transcript-deferred");
    act(() => vi.advanceTimersByTime(64));
    expect(screen.getByTestId("chat-transcript-skeleton-exit")).toBeTruthy();
    act(() => vi.advanceTimersByTime(180));
    view.rerender(panel(7));
    expect(screen.queryByTestId("chat-transcript-skeleton")).toBeNull();
    view.rerender(panel(8, "replacement"));
    expect(screen.getByTestId("chat-transcript-skeleton")).toBeTruthy();
    messages.setAttribute("data-transcript-restoring", "true");
    act(() => vi.advanceTimersByTime(610));
    expect(screen.queryByTestId("chat-transcript-skeleton")).toBeNull();
    expect(document.activeElement).toBe(input);
    expect((input as HTMLTextAreaElement).value).toBe("my draft");
  });

  it("shows a chat that is ready right away at once, and fades only what was waited for", () => {
    vi.useFakeTimers();
    const panel = (chat: string) => <ChatPanel contract={makeContract(chat, makeMessages(6, chat))} transcriptPaintKey={chat} />;
    const view = render(panel("first"));
    const copilot = () => view.container.querySelector("[data-lens-copilot]")!;
    const messages = () => view.container.querySelector<HTMLElement>("[data-lens-copilot-messages]")!;
    Object.defineProperties(messages(), { clientHeight: { value: 400 }, scrollHeight: { value: 400 } });
    expect(screen.getByTestId("chat-transcript-skeleton").dataset.late).toBe("true");
    act(() => vi.advanceTimersByTime(48));
    expect(screen.queryByTestId("chat-transcript-skeleton")).toBeNull();
    expect(copilot().hasAttribute("data-transcript-reveal")).toBe(false);
    // Another chat, which takes longer to stand still.
    view.rerender(panel("second"));
    messages().setAttribute("data-transcript-restoring", "true");
    act(() => vi.advanceTimersByTime(300));
    expect(screen.getByTestId("chat-transcript-skeleton")).toBeTruthy();
    messages().removeAttribute("data-transcript-restoring");
    act(() => vi.advanceTimersByTime(48));
    expect(copilot().getAttribute("data-transcript-reveal")).toBe("true");
  });

  it("keeps the already drawn Gather message visible only on handoff", () => {
    const panel = (key: string) => <ChatPanel contract={makeContract("first", makeMessages(2))}
      transcriptAlreadyVisible transcriptPaintKey={key} />;
    const view = render(panel("first"));
    expect(screen.queryByTestId("chat-transcript-skeleton")).toBeNull();
    expect(view.container.querySelector("[data-lens-copilot-messages]")).toBeTruthy();
    view.rerender(panel("replacement"));
    expect(screen.getByTestId("chat-transcript-skeleton")).toBeTruthy();
  });

  it("leaves warm panels without the Nexus paint key unchanged", () => {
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

  it("reveals and marks opening ready when subpixel DPI rounding leaves up to 4px at bottom", () => {
    vi.useFakeTimers();
    const view = render(
      <>
        <div data-lens-opening="later" />
        <ChatPanel contract={makeContract("dpi-lane", makeMessages(6))} transcriptPaintKey="dpi-lane" />
      </>,
    );
    const chat = view.container.querySelector<HTMLElement>(".lens-chat-shell-root")!;
    const messages = chat.querySelector<HTMLElement>("[data-lens-copilot-messages]")!;
    Object.defineProperties(messages, { clientHeight: { value: 400 }, scrollHeight: { value: 800 } });
    // Windows 125%/150%/175% DPI frequently settles 1.25–1.5px short of scrollHeight - clientHeight.
    messages.scrollTop = 398.5;

    act(() => vi.advanceTimersByTime(48));
    expect(screen.queryByTestId("chat-transcript-skeleton")).toBeNull();
    // Next commit starts useTranscriptOpening once phase === "shown".
    act(() => vi.advanceTimersByTime(48));
    expect(chat.hasAttribute("data-lens-opening-pending")).toBe(false);
    expect(chat.dataset.lensOpeningChat).toBe("ready");
  });
});
