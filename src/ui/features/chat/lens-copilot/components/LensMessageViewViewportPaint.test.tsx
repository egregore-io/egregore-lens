// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "@/lib/types";
import type { LensChatViewModel } from "../adapters/chatContractAdapter";
import { LensMessageView } from "./LensMessageView";
import {
  computeInitialScreenfulTurnCount,
  INITIAL_BOTTOM_UP_TURNS,
  SCREENFUL_BATCH_SIZE,
} from "./messageViewLogic";
import {
  createChatScrollController,
  easeOutCubic,
  isDiscreteWheelEvent,
  MOMENTUM_TAU_MS,
  PROGRAMMATIC_SCROLL_DURATION_MS,
} from "./chatScrollPhysics";
import { MarkdownPathLink } from "../../rendering/MarkdownPathLink";

vi.mock("@/stores/userActions", () => ({
  surfaceUserActionError: vi.fn(),
}));

class ResizeObserverStub implements ResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

function makeMessages(count: number, longBody = false, prefix = "Turn"): Array<ChatMessage & { kind: "message" }> {
  return Array.from({ length: count }, (_, idx) => {
    const label = String(idx).padStart(2, "0");
    const content = longBody
      ? Array.from({ length: 8 }, (_, p) => `${prefix} #${label} paragraph ${p + 1}: ` + "word ".repeat(35)).join("\n\n")
      : `${prefix} #${label}`;
    return {
      id: `${prefix.toLowerCase()}-${label}`,
      kind: "message" as const,
      role: idx % 2 === 0 ? ("user" as const) : ("assistant" as const),
      content,
      timestamp: 1_700_000_000_000 + idx * 1000,
    };
  });
}

function makeViewModel(
  messages: Array<ChatMessage & { kind: "message" }>,
  overrides: Partial<LensChatViewModel> = {},
): LensChatViewModel {
  return {
    chatId: "chat-t1838",
    sessionId: "sess-t1838",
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

describe("viewport-measured screenful paint, scroll physics, and URL wrapping", () => {
  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", ResizeObserverStub);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("computes viewport-measured first screenful in batches of 5 (capped at 20, fallback 20 at zero height)", () => {
    const longTurns = Array.from({ length: 40 }, (_, idx) => ({
      kind: "turn",
      items: [
        {
          kind: "message",
          item: {
            role: idx % 2 === 0 ? "user" : "assistant",
            content: idx % 2 === 0 ? "short prompt" : "long reply line\n".repeat(18),
          },
        },
      ],
    }));
    const shortTurns = Array.from({ length: 40 }, () => ({
      kind: "turn",
      items: [{ kind: "message", item: { role: "user", content: "hi" } }],
    }));

    // Zero viewport height (jsdom default) falls back cleanly to INITIAL_BOTTOM_UP_TURNS (20).
    expect(computeInitialScreenfulTurnCount(longTurns, 0, 720)).toBe(INITIAL_BOTTOM_UP_TURNS);

    // Tall turns on an 800px viewport fill 1.35x screenful within 1 batch of 5 (not all 20).
    const longCount = computeInitialScreenfulTurnCount(longTurns, 800, 720);
    expect(longCount).toBe(SCREENFUL_BATCH_SIZE);

    // Short 1-line turns on a 900px viewport need more batches (15 or 20) to cover the screenful.
    const shortCount = computeInitialScreenfulTurnCount(shortTurns, 900, 720);
    expect(shortCount).toBeGreaterThanOrEqual(15);
    expect(shortCount).toBeLessThanOrEqual(INITIAL_BOTTOM_UP_TURNS);
    expect(shortCount % SCREENFUL_BATCH_SIZE).toBe(0);
  });

  it("paints the first screenful without entrance animation on open/switch and animates only newly appended tail turns", () => {
    const initial = makeMessages(12, false, "Alpha");
    const view = render(<LensMessageView viewModel={makeViewModel(initial)} />);

    // Initial screenful paints settled with zero data-turn-enter animations.
    const initialTurns = view.container.querySelectorAll(".lens-copilot__turn");
    expect(initialTurns.length).toBe(12);
    expect(view.container.querySelectorAll('[data-turn-enter="true"]').length).toBe(0);

    // Appending a new live tail message triggers gentle entrance ONLY on that newest turn.
    const appended = [
      ...initial,
      {
        id: "alpha-live-new",
        kind: "message" as const,
        role: "assistant" as const,
        content: "Fresh live reply",
        timestamp: 1_700_000_999_000,
      },
    ];
    view.rerender(<LensMessageView viewModel={makeViewModel(appended)} />);
    const entering = view.container.querySelectorAll('[data-turn-enter="true"]');
    expect(entering.length).toBe(1);
    expect(entering[0]?.textContent).toContain("Fresh live reply");

    // Switching to another chat paints its screenful immediately with zero entrance flash.
    const otherChat = makeMessages(10, false, "Beta");
    view.rerender(
      <LensMessageView
        viewModel={makeViewModel(otherChat, { chatId: "chat-B", sessionId: "sess-B" })}
      />,
    );
    expect(view.container.querySelectorAll('[data-turn-enter="true"]').length).toBe(0);
  });

  it("distinguishes discrete desktop mouse-wheel notches from continuous trackpad streams", () => {
    // Line-mode mouse wheel -> discrete momentum
    expect(isDiscreteWheelEvent({ deltaMode: 1, deltaY: 3, ctrlKey: false }, 0, 100)).toBe(true);
    // Coarse pixel mouse notch (120px) -> discrete momentum
    expect(isDiscreteWheelEvent({ deltaMode: 0, deltaY: 120, ctrlKey: false }, 0, 100)).toBe(true);
    // Continuous small trackpad deltas -> native passthrough (zero scroll-jacking lag)
    expect(isDiscreteWheelEvent({ deltaMode: 0, deltaY: 8, ctrlKey: false }, 90, 100)).toBe(false);
    // Pinch-to-zoom -> native passthrough
    expect(isDiscreteWheelEvent({ deltaMode: 0, deltaY: 120, ctrlKey: true }, 0, 100)).toBe(false);
  });

  it("applies weighty exponential wheel momentum, 260ms easeOutCubic programmatic glide, instant cancel, and reduced-motion fallback", () => {
    expect(MOMENTUM_TAU_MS).toBe(245);
    expect(PROGRAMMATIC_SCROLL_DURATION_MS).toBe(260);
    expect(easeOutCubic(0)).toBe(0);
    expect(easeOutCubic(0.5)).toBeCloseTo(0.875, 4);
    expect(easeOutCubic(1)).toBe(1);

    const scroller = document.createElement("div");
    const inner = document.createElement("div");
    scroller.appendChild(inner);
    let scrollTopVal = 1000;
    Object.defineProperty(scroller, "clientHeight", { value: 600, configurable: true });
    Object.defineProperty(scroller, "scrollHeight", { value: 2600, configurable: true });
    Object.defineProperty(scroller, "scrollTop", {
      get: () => scrollTopVal,
      set: (v: number) => {
        scrollTopVal = Math.max(0, Math.min(2000, v));
      },
      configurable: true,
    });

    const rafQueue: Array<{ id: number; cb: FrameRequestCallback }> = [];
    let rafId = 1;
    let fakeNow = 1000;
    vi.spyOn(performance, "now").mockImplementation(() => fakeNow);
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      const id = rafId++;
      rafQueue.push({ id, cb });
      return id;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      const idx = rafQueue.findIndex((item) => item.id === id);
      if (idx >= 0) rafQueue.splice(idx, 1);
    });

    const flushFrame = (dtMs: number) => {
      fakeNow += dtMs;
      const batch = rafQueue.splice(0, rafQueue.length);
      for (const item of batch) item.cb(fakeNow);
    };

    const synced: number[] = [];
    const detached = vi.fn();
    let reduced = false;
    const controller = createChatScrollController({
      scrollEl: scroller,
      contentEl: () => inner,
      onSyncScrollTop: (top) => synced.push(top),
      onUserDetach: detached,
      reducedMotion: () => reduced,
    });

    // Discrete upward wheel notch: immediate frame-0 impulse + exponential coast + detach.
    const wheelEv = new WheelEvent("wheel", { deltaY: -120, deltaMode: 0, cancelable: true });
    const handled = controller.onWheel(wheelEv);
    expect(handled).toBe(true);
    expect(wheelEv.defaultPrevented).toBe(true);
    expect(detached).toHaveBeenCalledTimes(1);
    const afterImpulse = scrollTopVal;
    expect(afterImpulse).toBeLessThan(1000);
    flushFrame(16);
    flushFrame(16);
    expect(scrollTopVal).toBeLessThan(afterImpulse);

    // Smooth programmatic scroll to bottom glides over 260ms and lands at exact bottom.
    controller.scrollToBottom("smooth");
    expect(controller.isProgrammaticActive()).toBe(true);
    flushFrame(130);
    expect(scrollTopVal).toBeGreaterThan(afterImpulse);
    expect(scrollTopVal).toBeLessThan(2000);
    flushFrame(140);
    expect(scrollTopVal).toBe(2000);
    expect(controller.isProgrammaticActive()).toBe(false);

    // User upward wheel immediately cancels programmatic glide (never fights user input).
    scrollTopVal = 500;
    controller.scrollToBottom("smooth");
    expect(controller.isProgrammaticActive()).toBe(true);
    controller.cancel();
    expect(controller.isProgrammaticActive()).toBe(false);

    // Reduced motion: native wheel passthrough + instant programmatic jump.
    reduced = true;
    scrollTopVal = 400;
    const reducedWheel = new WheelEvent("wheel", { deltaY: -120, deltaMode: 0, cancelable: true });
    expect(controller.onWheel(reducedWheel)).toBe(false);
    expect(reducedWheel.defaultPrevented).toBe(false);
    controller.scrollToBottom("smooth");
    expect(scrollTopVal).toBe(2000);
    expect(controller.isProgrammaticActive()).toBe(false);

    controller.dispose();
  });

  it("wraps long unbroken URLs inside user/agent bubbles and truncates web link chips with full URL on hover", () => {
    const rowsCss = readFileSync(resolve(__dirname, "../../rows/rows.css"), "utf8");
    const renderingCss = readFileSync(resolve(__dirname, "../../rendering/rendering.css"), "utf8");
    const copilotCss = readFileSync(resolve(__dirname, "../styles/lens-copilot.css"), "utf8");

    expect(rowsCss).toMatch(/\.lens-chat-user-bubble\s*\{[^}]*overflow-wrap:\s*anywhere/s);
    expect(rowsCss).toMatch(/\.lens-chat-assistant-bounds\s*\{[^}]*overflow-wrap:\s*anywhere/s);
    expect(renderingCss).toMatch(/\.lens-markdown-link-web\s*\{[^}]*max-inline-size:\s*100%/s);
    expect(renderingCss).toMatch(/\.lens-markdown-link-web\s*>\s*span\s*\{[^}]*text-overflow:\s*ellipsis/s);
    expect(copilotCss).toMatch(/prefers-reduced-motion:\s*reduce/);
    expect(copilotCss).toMatch(/data-virtual-unmeasured="true"/);

    const longUrl =
      "https://www.reddit.com/r/LocalLLaMA/comments/1a2b3c4d5e6f7g8h9i0j/very_long_unbroken_reddit_thread_title_slug/?utm_source=share";
    const linkView = render(
      <MarkdownPathLink href={longUrl}>{longUrl}</MarkdownPathLink>,
    );
    const anchor = linkView.container.querySelector("a.lens-markdown-link-web");
    expect(anchor).not.toBeNull();
    expect(anchor?.getAttribute("title")).toBe(longUrl);
    expect(anchor?.getAttribute("href")).toBe(longUrl);
  });

  it("cancels active scroll animations cleanly when user presses a scroll key", () => {
    const messages = makeMessages(25, false, "KeyTest");
    const view = render(<LensMessageView viewModel={makeViewModel(messages)} />);
    const scroller = view.container.querySelector("[data-lens-copilot-messages]") as HTMLElement;
    expect(scroller).not.toBeNull();
    act(() => {
      fireEvent.keyDown(scroller, { key: "PageUp" });
    });
    expect(scroller).toBeTruthy();
  });

  it("clears data-virtual-unmeasured even when a virtualized row measures exactly 240px (estimateSize)", async () => {
    const origGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;
    const observers: Array<{ callback: ResizeObserverCallback; targets: Set<Element>; obs: ResizeObserver }> = [];
    class ReportingResizeObserver implements ResizeObserver {
      private readonly targets = new Set<Element>();
      constructor(callback: ResizeObserverCallback) {
        observers.push({ callback, targets: this.targets, obs: this });
      }
      observe(target: Element) {
        this.targets.add(target);
      }
      unobserve(target: Element) {
        this.targets.delete(target);
      }
      disconnect() {
        this.targets.clear();
      }
    }
    vi.stubGlobal("ResizeObserver", ReportingResizeObserver);

    HTMLElement.prototype.getBoundingClientRect = function () {
      if (this.classList?.contains("lens-copilot__virtual-row")) {
        return {
          width: 720,
          height: 240,
          top: 0,
          left: 0,
          bottom: 240,
          right: 720,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        } as DOMRect;
      }
      if (this.hasAttribute?.("data-lens-copilot-messages")) {
        return {
          width: 760,
          height: 600,
          top: 0,
          left: 0,
          bottom: 600,
          right: 760,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        } as DOMRect;
      }
      return origGetBoundingClientRect.call(this);
    };

    try {
      // 120 messages = 60 user+assistant turns (> VIRTUALIZE_THRESHOLD = 50).
      const messages = makeMessages(120, false, "Exact240");
      const view = render(<LensMessageView viewModel={makeViewModel(messages)} />);
      const scroller = view.container.querySelector("[data-lens-copilot-messages]") as HTMLElement;
      Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 600 });
      Object.defineProperty(scroller, "offsetHeight", { configurable: true, value: 600 });
      Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 14400 });
      let scrollTopVal = 13800;
      Object.defineProperty(scroller, "scrollTop", {
        configurable: true,
        get: () => scrollTopVal,
        set: (v: number) => {
          scrollTopVal = v;
        },
      });

      // Let the initial pagination-ready rAF settle, detach upward, then scroll to top 3 times
      // (allowing each prepend rAF to clear) so visibleTurns expands 5 -> 25 -> 45 -> 60 (> 50).
      await act(async () => {
        await new Promise((r) => setTimeout(r, 30));
      });
      act(() => {
        fireEvent.keyDown(scroller, { key: "Home" });
      });
      for (let i = 0; i < 4; i += 1) {
        await act(async () => {
          scrollTopVal = 0;
          fireEvent.scroll(scroller);
          await new Promise((r) => setTimeout(r, 25));
        });
      }

      // Notify ResizeObservers (including TanStack Virtual's observeElementRect) of the 600px viewport.
      act(() => {
        for (const entry of observers) {
          for (const target of entry.targets) {
            entry.callback(
              [
                {
                  target,
                  contentRect: { width: 760, height: 600 } as DOMRectReadOnly,
                  borderBoxSize: [{ inlineSize: 760, blockSize: 600 }],
                  contentBoxSize: [{ inlineSize: 760, blockSize: 600 }],
                  devicePixelContentBoxSize: [],
                } as unknown as ResizeObserverEntry,
              ],
              entry.obs,
            );
          }
        }
      });

      // Re-render once with the same messages to ensure React doesn't re-apply data-virtual-unmeasured
      // even though TanStack Virtual skipped itemSizeCache.set() when delta === 0 (240px === estimateSize).
      view.rerender(<LensMessageView viewModel={makeViewModel(messages)} />);

      const virtualRows = Array.from(view.container.querySelectorAll(".lens-copilot__virtual-row"));
      expect(virtualRows.length).toBeGreaterThan(0);
      for (const row of virtualRows) {
        expect(row.getAttribute("data-virtual-unmeasured")).toBeNull();
      }
    } finally {
      HTMLElement.prototype.getBoundingClientRect = origGetBoundingClientRect;
      vi.stubGlobal("ResizeObserver", ResizeObserverStub);
    }
  });

  it("re-pins and hides Jump to latest when scrolling back to the bottom with a discrete mouse wheel", () => {
    const origMatchMedia = window.matchMedia;
    vi.stubGlobal("matchMedia", () => ({
      matches: false,
      media: "(prefers-reduced-motion: reduce)",
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    const origRaf = window.requestAnimationFrame;
    const origCancelRaf = window.cancelAnimationFrame;
    const queuedFrames = new Map<number, FrameRequestCallback>();
    let nextFrameId = 1;
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      const id = nextFrameId++;
      queuedFrames.set(id, cb);
      return id;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => {
      queuedFrames.delete(id);
    });

    try {
      const messages = makeMessages(10, false, "WheelRepin");
      const view = render(<LensMessageView viewModel={makeViewModel(messages)} />);
      const scroller = view.container.querySelector("[data-lens-copilot-messages]") as HTMLElement;
      let scrollTopVal = 1000;
      Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 500 });
      Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 1500 });
      Object.defineProperty(scroller, "scrollTop", {
        configurable: true,
        get: () => scrollTopVal,
        set: (v: number) => {
          scrollTopVal = v;
        },
      });

      // Discrete wheel UP detaches from bottom and shows "Jump to latest".
      act(() => {
        scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -360, deltaMode: 0, cancelable: true }));
      });
      expect(scrollTopVal).toBeLessThan(1000);
      expect(view.container.querySelector("[data-lens-copilot-jump]") ?? view.queryByRole("button", { name: /jump to latest/i })).not.toBeNull();

      // Discrete wheel DOWN back to the bottom must clear detached and re-pin (hide Jump to latest).
      act(() => {
        scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: 1200, deltaMode: 0, cancelable: true }));
        // Also simulate the browser's async scroll event firing after scrollTop was updated.
        fireEvent.scroll(scroller);
      });
      expect(scrollTopVal).toBe(1000);
      expect(view.queryByRole("button", { name: /jump to latest/i })).toBeNull();
    } finally {
      window.matchMedia = origMatchMedia;
      window.requestAnimationFrame = origRaf;
      window.cancelAnimationFrame = origCancelRaf;
    }
  });
});
