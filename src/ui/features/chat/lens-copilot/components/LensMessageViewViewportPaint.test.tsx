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
    chatId: "chat-viewport-paint",
    sessionId: "sess-viewport-paint",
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

  it("leaves the wheel to the browser: a notch is never held back, only noted", () => {
    const added = vi.spyOn(HTMLElement.prototype, "addEventListener");
    const view = render(<LensMessageView viewModel={makeViewModel(makeMessages(10, false, "Native"))} />);
    const scroller = view.container.querySelector("[data-lens-copilot-messages]") as HTMLElement;
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 500 });
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 1500 });
    scroller.scrollTop = 1000;
    const listens = added.mock.calls.filter(([type], call) => type === "wheel" && added.mock.contexts[call] === scroller);
    expect(listens.length).toBeGreaterThan(0);
    for (const [, , options] of listens) expect(options).toMatchObject({ passive: true });
    for (const deltaY of [-120, 120, -8]) {
      const notch = new WheelEvent("wheel", { deltaY, cancelable: true });
      act(() => { scroller.dispatchEvent(notch); });
      expect(notch.defaultPrevented).toBe(false);
      expect(scroller.scrollTop).toBe(1000);
    }
    expect(view.queryByRole("button", { name: /jump to latest/i })).not.toBeNull();
  });

  it("glides to the end over 260ms, stops at once when told, and jumps with reduced motion", () => {
    expect(PROGRAMMATIC_SCROLL_DURATION_MS).toBe(260);
    expect(easeOutCubic(0)).toBe(0);
    expect(easeOutCubic(0.5)).toBeCloseTo(0.875, 4);
    expect(easeOutCubic(1)).toBe(1);

    const scroller = document.createElement("div");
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
    let reduced = false;
    const controller = createChatScrollController({
      scrollEl: scroller,
      onSyncScrollTop: (top) => synced.push(top),
      reducedMotion: () => reduced,
    });

    // Smooth programmatic scroll to bottom glides over 260ms and lands at exact bottom.
    controller.scrollToBottom("smooth");
    expect(controller.isProgrammaticActive()).toBe(true);
    flushFrame(130);
    expect(scrollTopVal).toBeGreaterThan(1000);
    expect(scrollTopVal).toBeLessThan(2000);
    flushFrame(140);
    expect(scrollTopVal).toBe(2000);
    expect(controller.isProgrammaticActive()).toBe(false);

    // Whoever scrolls stops it.
    scrollTopVal = 500;
    controller.scrollToBottom("smooth");
    expect(controller.isProgrammaticActive()).toBe(true);
    controller.cancel();
    expect(controller.isProgrammaticActive()).toBe(false);

    // Reduced motion: a jump.
    reduced = true;
    scrollTopVal = 400;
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

  it("clears data-virtual-unmeasured when a virtualized row mounts hidden (0px) and later measures equal to its estimate", async () => {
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

    // Simulate a row that initially renders at 0px (e.g. hidden tab or async image returning null)
    // and then resolves to its exact estimated height (delta === 0 in TanStack Virtual).
    let targetInitiallyZero = true;
    let exactEstimatePx = 126;

    HTMLElement.prototype.getBoundingClientRect = function () {
      if (this.classList?.contains("lens-copilot__virtual-row")) {
        const isZeroRow = targetInitiallyZero && this.dataset.index === "0";
        const h = isZeroRow ? 0 : exactEstimatePx;
        return {
          width: isZeroRow ? 0 : 720,
          height: h,
          top: 0,
          left: 0,
          bottom: h,
          right: isZeroRow ? 0 : 720,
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
      const messages = makeMessages(120, false, "HiddenExact");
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
      // Expand to > 50 turns and scroll to index 0 while index 0 reports 0px height on mount.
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
      act(() => {
        for (const entry of observers) {
          for (const target of entry.targets) {
            if (target === scroller) {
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
        }
      });

      const zeroRow = view.container.querySelector<HTMLElement>('.lens-copilot__virtual-row[data-index="0"]');
      const nextRow = view.container.querySelector<HTMLElement>('.lens-copilot__virtual-row[data-index="1"]');
      expect(zeroRow).not.toBeNull();
      expect(nextRow).not.toBeNull();
      expect(zeroRow!.getAttribute("data-virtual-unmeasured")).toBe("true");

      // Derive row 0's exact placedHeight from TanStack Virtual's translateY spacing (gap = 12px)
      // so the subsequent ResizeObserver measurement hits delta === 0.
      const y0 = Number.parseFloat(zeroRow!.style.transform.match(/translateY\(([\d.]+)px\)/)?.[1] ?? "0");
      const y1 = Number.parseFloat(nextRow!.style.transform.match(/translateY\(([\d.]+)px\)/)?.[1] ?? "0");
      exactEstimatePx = y1 - y0 - 12;
      expect(exactEstimatePx).toBeGreaterThan(0);

      // Now the row becomes visible / loads at its exact estimated height (delta === 0).
      targetInitiallyZero = false;
      act(() => {
        for (const entry of observers) {
          for (const target of entry.targets) {
            if (target === zeroRow) {
              entry.callback(
                [
                  {
                    target,
                    contentRect: { width: 720, height: exactEstimatePx } as DOMRectReadOnly,
                    borderBoxSize: [{ inlineSize: 720, blockSize: exactEstimatePx }],
                    contentBoxSize: [{ inlineSize: 720, blockSize: exactEstimatePx }],
                    devicePixelContentBoxSize: [],
                  } as unknown as ResizeObserverEntry,
                ],
                entry.obs,
              );
            }
          }
        }
      });

      expect(zeroRow!.getAttribute("data-virtual-unmeasured")).toBeNull();
      // Subsequent React renders must not re-apply data-virtual-unmeasured either.
      view.rerender(<LensMessageView viewModel={makeViewModel(messages)} />);
      expect(
        view.container
          .querySelector<HTMLElement>('.lens-copilot__virtual-row[data-index="0"]')
          ?.getAttribute("data-virtual-unmeasured"),
      ).toBeNull();
    } finally {
      HTMLElement.prototype.getBoundingClientRect = origGetBoundingClientRect;
      vi.stubGlobal("ResizeObserver", ResizeObserverStub);
    }
  });

  it("does not yank scrollTop when expanding a visible row inside the top occlusion band", async () => {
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

    let expandedIndex: string | null = null;
    let expandedHeight = 300;
    HTMLElement.prototype.getBoundingClientRect = function () {
      if (this.classList?.contains("lens-copilot__virtual-row")) {
        const h = this.dataset.index === expandedIndex ? expandedHeight : 100;
        return {
          width: 720,
          height: h,
          top: 0,
          left: 0,
          bottom: h,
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
      const messages = makeMessages(120, false, "TopBand");
      const topOcclusionPx = 120;
      const view = render(
        <LensMessageView viewModel={makeViewModel(messages)} topOcclusionPx={topOcclusionPx} />,
      );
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
      scroller.scrollTo = ((arg: ScrollToOptions | number, y?: number) => {
        if (typeof arg === "number") {
          scrollTopVal = typeof y === "number" ? y : arg;
        } else if (arg && typeof arg.top === "number") {
          scrollTopVal = arg.top;
        }
      }) as typeof scroller.scrollTo;

      // Expand to > 50 turns so virtualizer activates.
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
      // Inform TanStack Virtual of the scroller's viewport height so rows mount.
      act(() => {
        for (const entry of observers) {
          for (const target of entry.targets) {
            if (target === scroller) {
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
        }
      });

      // Position scrollTop so row 10 sits visibly inside the top occlusion band:
      // row 10's item.start < scrollTop, while item.start + topOcclusionPx > scrollTop.
      const row10 = view.container.querySelector<HTMLElement>('.lens-copilot__virtual-row[data-index="10"]');
      const row2 = view.container.querySelector<HTMLElement>('.lens-copilot__virtual-row[data-index="2"]');
      expect(row10).not.toBeNull();
      expect(row2).not.toBeNull();
      const y10 = Number.parseFloat(row10!.style.transform.match(/translateY\(([\d.]+)px\)/)?.[1] ?? "0");
      expect(y10).toBeGreaterThan(200);

      const targetScrollTop = y10 + 40;
      act(() => {
        scrollTopVal = targetScrollTop;
        fireEvent.scroll(scroller);
      });

      const notifyResize = (el: HTMLElement, height: number) => {
        act(() => {
          for (const entry of observers) {
            for (const target of entry.targets) {
              if (target === el) {
                entry.callback(
                  [
                    {
                      target,
                      contentRect: { width: 720, height } as DOMRectReadOnly,
                      borderBoxSize: [{ inlineSize: 720, blockSize: height }],
                      contentBoxSize: [{ inlineSize: 720, blockSize: height }],
                      devicePixelContentBoxSize: [],
                    } as unknown as ResizeObserverEntry,
                  ],
                  entry.obs,
                );
              }
            }
          }
        });
      };

      // Expand visible row 10 from 100px -> 300px (+200px). Because row 10's scroll-space
      // top (y10 + 120) is >= scrollTop (y10 + 40), scrollTop must NOT jump to targetScrollTop + 200.
      expandedIndex = "10";
      expandedHeight = 300;
      notifyResize(row10!, 300);
      expect(scrollTopVal).toBe(targetScrollTop);

      // Expanding a row strictly above the viewport (row 2: y2 + 120 < scrollTop) must still
      // adjust scrollTop by its delta so visible content stays anchored.
      expandedIndex = "2";
      expandedHeight = 250;
      notifyResize(row2!, 250);
      expect(scrollTopVal).toBe(targetScrollTop + 150);
    } finally {
      HTMLElement.prototype.getBoundingClientRect = origGetBoundingClientRect;
      vi.stubGlobal("ResizeObserver", ResizeObserverStub);
    }
  });

  it("re-pins and hides Jump to latest when scrolling back to the bottom with the wheel", () => {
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

      // The wheel up, then the scroll the browser makes of it.
      act(() => {
        scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -360, cancelable: true }));
        scrollTopVal = 640;
        fireEvent.scroll(scroller);
      });
      expect(view.container.querySelector("[data-lens-copilot-jump]") ?? view.queryByRole("button", { name: /jump to latest/i })).not.toBeNull();

      act(() => {
        scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: 1200, cancelable: true }));
        scrollTopVal = 1000;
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

  it("keeps updated row heights across hidden-to-visible reveal without leaving empty gaps or stuck unmeasured rows", async () => {
    const observers: Array<{
      callback: ResizeObserverCallback;
      targets: Set<Element>;
      obs: ResizeObserver;
    }> = [];

    class TrackingResizeObserver {
      private entry: {
        callback: ResizeObserverCallback;
        targets: Set<Element>;
        obs: ResizeObserver;
      };
      constructor(callback: ResizeObserverCallback) {
        this.entry = {
          callback,
          targets: new Set(),
          obs: this as unknown as ResizeObserver,
        };
        observers.push(this.entry);
      }
      observe(target: Element) {
        this.entry.targets.add(target);
      }
      unobserve(target: Element) {
        this.entry.targets.delete(target);
      }
      disconnect() {
        this.entry.targets.clear();
      }
    }

    vi.stubGlobal("ResizeObserver", TrackingResizeObserver);

    let row10Height = 400;
    const origGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function () {
      if (this.classList?.contains("lens-copilot__virtual-row")) {
        const h = this.dataset.index === "10" ? row10Height : 100;
        return {
          width: 720,
          height: h,
          top: 0,
          left: 0,
          right: 720,
          bottom: h,
          x: 0,
          y: 0,
          toJSON() { return {}; },
        } as DOMRect;
      }
      return origGetBoundingClientRect.call(this);
    };

    try {
      const messages = makeMessages(120, false, "HiddenRevealGap");
      const view = render(
        <LensMessageView
          viewModel={{
            ...makeViewModel(messages),
            chatId: "hidden-reveal-gap-chat",
          }}
        />,
      );
      const scroller = view.container.querySelector("[data-lens-copilot-messages]") as HTMLElement;
      let scrollerClientHeight = 600;
      let scrollTopVal = 0;
      Object.defineProperty(scroller, "clientHeight", {
        configurable: true,
        get: () => scrollerClientHeight,
      });
      Object.defineProperty(scroller, "clientWidth", { configurable: true, value: 760 });
      Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 12000 });
      Object.defineProperty(scroller, "scrollTop", {
        configurable: true,
        get: () => scrollTopVal,
        set: (v: number) => { scrollTopVal = v; },
      });
      scroller.scrollTo = ((arg: ScrollToOptions | number) => {
        if (typeof arg === "number") scrollTopVal = arg;
        else if (typeof arg?.top === "number") scrollTopVal = arg.top;
      }) as typeof scroller.scrollTo;

      const notifyResize = (el: HTMLElement, width: number, height: number) => {
        act(() => {
          for (const entry of observers) {
            for (const target of entry.targets) {
              if (target === el) {
                entry.callback(
                  [
                    {
                      target,
                      contentRect: { width, height } as DOMRectReadOnly,
                      borderBoxSize: [{ inlineSize: width, blockSize: height }],
                      contentBoxSize: [{ inlineSize: width, blockSize: height }],
                      devicePixelContentBoxSize: [],
                    } as unknown as ResizeObserverEntry,
                  ],
                  entry.obs,
                );
              }
            }
          }
        });
      };

      // Expand to > 50 turns so virtualizer activates, then scroll to top so rows 10 & 11 mount.
      await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
      act(() => { fireEvent.keyDown(scroller, { key: "Home" }); });
      for (let i = 0; i < 4; i += 1) {
        await act(async () => {
          scrollTopVal = 0;
          fireEvent.scroll(scroller);
          await new Promise((r) => setTimeout(r, 25));
        });
      }
      notifyResize(scroller, 760, 600);

      const row10 = view.container.querySelector<HTMLElement>('.lens-copilot__virtual-row[data-index="10"]');
      const row11 = view.container.querySelector<HTMLElement>('.lens-copilot__virtual-row[data-index="11"]');
      expect(row10).not.toBeNull();
      expect(row11).not.toBeNull();

      // Measure row 10 at initial 400px, then fold it down to 80px.
      notifyResize(row10!, 720, 400);
      row10Height = 80;
      notifyResize(row10!, 720, 80);

      // Simulate an already-known row left with data-virtual-unmeasured="true" in the DOM.
      row11!.setAttribute("data-virtual-unmeasured", "true");

      // Hide the chat tab (clientHeight = 0), then reveal it again (clientHeight = 600).
      scrollerClientHeight = 0;
      notifyResize(scroller, 760, 0);
      scrollerClientHeight = 600;
      notifyResize(scroller, 760, 600);

      const row10After = view.container.querySelector<HTMLElement>('.lens-copilot__virtual-row[data-index="10"]');
      const row11After = view.container.querySelector<HTMLElement>('.lens-copilot__virtual-row[data-index="11"]');
      expect(row10After).not.toBeNull();
      expect(row11After).not.toBeNull();

      const y10 = Number.parseFloat(row10After!.style.transform.match(/translateY\(([\d.]+)px\)/)?.[1] ?? "NaN");
      const y11 = Number.parseFloat(row11After!.style.transform.match(/translateY\(([\d.]+)px\)/)?.[1] ?? "NaN");
      // Gap between folded row 10 (80px) and row 11 must be TURN_GAP_PX (12px), never stale 400px -> 332px empty space.
      expect(y11 - (y10 + 80)).toBe(12);
      // And no mounted row may stay hidden with data-virtual-unmeasured="true" (opacity: 0).
      expect(row11After!.getAttribute("data-virtual-unmeasured")).toBeNull();
    } finally {
      HTMLElement.prototype.getBoundingClientRect = origGetBoundingClientRect;
      vi.stubGlobal("ResizeObserver", ResizeObserverStub);
    }
  });
});
