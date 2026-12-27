// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "@/lib/types";
import type { LensChatViewModel } from "../adapters/chatContractAdapter";
import { LensMessageView } from "./LensMessageView";

vi.mock("@/stores/userActions", () => ({
  surfaceUserActionError: vi.fn(),
}));

class ResizeObserverStub implements ResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const assistantMessage: ChatMessage & { kind: "message" } = {
  id: "a1",
  kind: "message",
  role: "assistant",
  content: "Check T-242",
  timestamp: 1,
};

function makeViewModel(overrides: Partial<LensChatViewModel> = {}): LensChatViewModel {
  return {
    bootError: null,
    canRewind: false,
    chatId: "chat-initial-page",
    draft: "",
    inFlight: false,
    listRewindSnapshots: async () => [],
    messages: [assistantMessage],
    ready: true,
    readonly: false,
    rows: [assistantMessage],
    sessionId: "s_initial_page",
    suggestions: [],
    toolCalls: [],
    branchFromMessage: vi.fn(),
    editMessage: vi.fn(),
    inspectAuxiliary: vi.fn(),
    submit: vi.fn(),
    submitText: vi.fn(),
    undoFromMessage: vi.fn(),
    stop: vi.fn(),
    ...overrides,
  };
}

describe("LensMessageView initial pagination check", () => {
  const originalResizeObserver = globalThis.ResizeObserver;
  const originalRaf = window.requestAnimationFrame;
  const originalCancelRaf = window.cancelAnimationFrame;

  beforeEach(() => {
    globalThis.ResizeObserver = ResizeObserverStub;
  });

  afterEach(() => {
    cleanup();
    globalThis.ResizeObserver = originalResizeObserver;
    window.requestAnimationFrame = originalRaf;
    window.cancelAnimationFrame = originalCancelRaf;
  });

  it("checks pagination after mount without dispatching a synthetic DOM scroll event", () => {
    const rafCallbacks: FrameRequestCallback[] = [];
    window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    }) as typeof window.requestAnimationFrame;
    window.cancelAnimationFrame = vi.fn();

    const capturedScrollEvents: Event[] = [];
    const onWindowScroll = (event: Event) => capturedScrollEvents.push(event);
    window.addEventListener("scroll", onWindowScroll, { capture: true });

    const loadBefore = vi.fn(async () => undefined);
    try {
      render(
        <LensMessageView
          viewModel={makeViewModel({
            pagination: {
              hasBefore: true,
              loadingBefore: false,
              loadBefore,
            },
          })}
        />,
      );

      Object.defineProperty(document.querySelector("[data-lens-copilot-messages]"), "clientHeight", {
        value: 600, configurable: true,
      });
      expect(loadBefore).not.toHaveBeenCalled();

      act(() => {
        for (const cb of rafCallbacks.splice(0)) cb(16);
      });

      expect(loadBefore).toHaveBeenCalledTimes(1);
      expect(capturedScrollEvents).toEqual([]);
    } finally {
      window.removeEventListener("scroll", onWindowScroll, true);
    }
  });

  describe("a followed chat that does not fill its pane", () => {
    const row = (n: number): typeof assistantMessage => ({ ...assistantMessage, id: `a${n}`, content: `Answer ${n}`, timestamp: n });
    const reader = () => {
      const open: Array<() => void> = [];
      const loadBefore = vi.fn(() => new Promise<void>((resolve) => { open.push(resolve); }));
      const model = (rows: typeof assistantMessage[], loadingBefore: boolean) => makeViewModel({
        messages: rows, rows, pagination: { hasBefore: true, loadingBefore, loadBefore },
      });
      const heights = { scrollHeight: 300, clientHeight: 600 };
      for (const [name, value] of Object.entries(heights)) {
        vi.spyOn(HTMLElement.prototype, name as "scrollHeight", "get").mockReturnValue(value);
      }
      window.requestAnimationFrame = ((cb: FrameRequestCallback) => window.setTimeout(() => cb(performance.now()), 0)) as typeof window.requestAnimationFrame;
      window.cancelAnimationFrame = ((id: number) => window.clearTimeout(id)) as typeof window.cancelAnimationFrame;
      const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
      return { loadBefore, model, settle, answer: () => act(async () => { open.shift()?.(); }) };
    };
    afterEach(() => { vi.restoreAllMocks(); });

    it("asks once more when a read ends without older rows and nothing is drawn after it", async () => {
      const { loadBefore, model, settle, answer } = reader();
      const view = render(<LensMessageView viewModel={model([row(9)], false)} />);
      await settle();
      expect(loadBefore).toHaveBeenCalledTimes(1);
      view.rerender(<LensMessageView viewModel={model([row(9)], true)} />);
      view.rerender(<LensMessageView viewModel={model([row(9)], false)} />);
      await answer();
      await settle();
      expect(loadBefore).toHaveBeenCalledTimes(2);
      await answer();
      await settle();
      expect(loadBefore).toHaveBeenCalledTimes(2);
    });

    it("reads on when the older rows were drawn before the read was over", async () => {
      const { loadBefore, model, settle, answer } = reader();
      const view = render(<LensMessageView viewModel={model([row(9)], false)} />);
      await settle();
      for (let calls = 1; calls <= 14; calls += 1) {
        expect(loadBefore).toHaveBeenCalledTimes(calls);
        view.rerender(<LensMessageView viewModel={model([row(9)], true)} />);
        view.rerender(<LensMessageView viewModel={model(Array.from({ length: calls + 1 }, (_, n) => row(9 - calls + n)), false)} />);
        await answer();
        await settle();
      }
    });
  });
});
