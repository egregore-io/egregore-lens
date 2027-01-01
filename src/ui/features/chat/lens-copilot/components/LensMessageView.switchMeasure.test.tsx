// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "@/lib/types";
import { beginMovement, clearMovements } from "@/ui/workbench/routing/panelDragSignals";
import type { LensChatViewModel } from "../adapters/chatContractAdapter";
import { LensMessageView } from "./LensMessageView";
import { lastColumnWidth, lastViewportHeight, rememberColumnWidth, rememberViewportHeight } from "./turnHeights";
import { createArranger } from "../../versions/turns";

vi.mock("@/stores/userActions", () => ({
  surfaceUserActionError: vi.fn(),
}));

let roDeliverSizes = false;
let roCallbacks: Array<{ target: Element; cb: ResizeObserverCallback }> = [];

class ResizeObserverStub implements ResizeObserver {
  constructor(private readonly cb: ResizeObserverCallback) {}
  observe(target: Element) {
    roCallbacks.push({ target, cb: this.cb });
    if (roDeliverSizes && target instanceof HTMLElement && target.hasAttribute("data-index")) {
      this.cb(
        [
          {
            target,
            contentRect: new DOMRectReadOnly(0, 0, 688, 80),
            borderBoxSize: [{ inlineSize: 688, blockSize: 80 }],
            contentBoxSize: [{ inlineSize: 688, blockSize: 80 }],
            devicePixelContentBoxSize: [{ inlineSize: 688, blockSize: 80 }],
          } as ResizeObserverEntry,
        ],
        this,
      );
    }
  }
  unobserve() {}
  disconnect() {}
}

function makeRows(prefix: string, count: number): Array<ChatMessage & { kind: "message" }> {
  const rows: Array<ChatMessage & { kind: "message" }> = [];
  for (let i = 0; i < count; i += 1) {
    rows.push({
      id: `${prefix}-m-${i}`,
      kind: "message",
      role: i % 2 === 0 ? "user" : "assistant",
      content: `Message ${i} with enough words to represent a normal chat line.`,
      timestamp: 1000 + i * 1000,
    });
  }
  return rows;
}

function makeViewModel(chatId: string, rows: Array<ChatMessage & { kind: "message" }>): LensChatViewModel {
  return {
    bootError: null,
    chatId,
    commands: [],
    hasNewer: false,
    inFlight: false,
    isSending: false,
    messages: rows,
    onLoadOlder: undefined,
    onSend: vi.fn(),
    pagination: undefined,
    ready: true,
    rows,
    sessionId: `s-${chatId}`,
    surfaceId: `surf-${chatId}`,
  } as unknown as LensChatViewModel;
}

describe("LensMessageView switch measurement bounds", () => {
  const originalRO = globalThis.ResizeObserver;

  beforeEach(() => {
    roDeliverSizes = false;
    roCallbacks = [];
    globalThis.ResizeObserver = ResizeObserverStub;
    clearMovements();
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute("data-lens-copilot-messages")) return 760;
      return 0;
    });
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("lens-copilot__column")) return 688;
      if (this.hasAttribute("data-lens-copilot-messages")) return 720;
      return 0;
    });
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute("data-lens-copilot-messages")) return 6400;
      return 0;
    });
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute("data-lens-copilot-messages")) return 760;
      return 0;
    });
  });

  afterEach(() => {
    cleanup();
    clearMovements();
    vi.restoreAllMocks();
    globalThis.ResizeObserver = originalRO;
  });

  it("remounts a long chat with saved sizes and performs zero row getBoundingClientRect calls during movement", () => {
    const chatId = "switch-measure-zero-rects";
    const threadKey = `s-${chatId}::${chatId}`;
    const rows = makeRows(chatId, 80);

    // First mount populates saved column width/height and row heights via ResizeObserver borderBoxSize.
    roDeliverSizes = true;
    const first = render(<LensMessageView viewModel={makeViewModel(chatId, rows)} />);
    expect(first.container.querySelectorAll(".lens-copilot__virtual-row").length).toBeGreaterThan(0);
    first.unmount();
    roDeliverSizes = false;

    expect(lastColumnWidth(threadKey)).toBe(688);
    expect(lastViewportHeight(threadKey)).toBe(760);

    let rowRectCalls = 0;
    const origRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute("data-index") || this.classList.contains("lens-copilot__virtual-row")) {
        rowRectCalls += 1;
      }
      return origRect.call(this);
    });

    // Simulate active tab-switch movement while remounting.
    const endMovement = beginMovement();
    const second = render(<LensMessageView viewModel={makeViewModel(chatId, rows)} />);
    const virtualRows = second.container.querySelectorAll(".lens-copilot__virtual-row");
    const unmeasuredRows = second.container.querySelectorAll(".lens-copilot__virtual-row[data-virtual-unmeasured]");
    expect(virtualRows.length).toBeGreaterThan(0);
    expect(unmeasuredRows.length).toBe(0);
    expect(rowRectCalls).toBe(0);
    act(() => {
      endMovement();
    });
    expect(rowRectCalls).toBe(0);
    second.unmount();
  });

  it("defers unmeasured virtual row getBoundingClientRect reads while movement is active", () => {
    const chatId = "switch-measure-defer-new-rows";
    const threadKey = `s-${chatId}::${chatId}`;
    const rows = makeRows(chatId, 80);
    rememberColumnWidth(threadKey, 688);
    rememberViewportHeight(threadKey, 760);
    let rowRectCalls = 0;
    const origRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute("data-index") || this.classList.contains("lens-copilot__virtual-row")) {
        rowRectCalls += 1;
        return new DOMRect(0, 0, 680, 96);
      }
      return origRect.call(this);
    });

    const endMovement = beginMovement();
    const view = render(<LensMessageView viewModel={makeViewModel(chatId, rows)} />);
    const unmeasuredBeforeEnd = view.container.querySelectorAll(".lens-copilot__virtual-row[data-virtual-unmeasured]").length;
    expect(unmeasuredBeforeEnd).toBeGreaterThan(0);
    expect(rowRectCalls).toBe(0);

    // Once movement ends, deferred reads run once for unmeasured rows only.
    act(() => {
      endMovement();
    });
    expect(rowRectCalls).toBe(unmeasuredBeforeEnd);
    expect(view.container.querySelectorAll(".lens-copilot__virtual-row[data-virtual-unmeasured]").length).toBe(0);
    view.unmount();
  });

  it("defers the width-change row sweep during active movement and remeasures current rows at settle", () => {
    const chatId = "switch-measure-changed-width";
    const threadKey = `s-${chatId}::${chatId}`;
    const rows = makeRows(chatId, 80);

    roDeliverSizes = true;
    const first = render(<LensMessageView viewModel={makeViewModel(chatId, rows)} />);
    first.unmount();
    roDeliverSizes = false;

    // Seed a stale width (500px) so remounting at actual 688px changes `heights`.
    rememberColumnWidth(threadKey, 500);
    let rowRectCalls = 0;
    const origRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute("data-index") || this.classList.contains("lens-copilot__virtual-row")) {
        rowRectCalls += 1;
        return new DOMRect(0, 0, 688, 92);
      }
      return origRect.call(this);
    });

    const endMovement = beginMovement();
    const second = render(<LensMessageView viewModel={makeViewModel(chatId, rows)} />);
    expect(second.container.querySelectorAll(".lens-copilot__virtual-row").length).toBeGreaterThan(0);
    expect(rowRectCalls).toBe(0);

    act(() => {
      endMovement();
    });
    expect(rowRectCalls).toBeGreaterThan(0);
    second.unmount();
  });

  it("defers cold-mount width and row measurements during active movement and measures once at settle", () => {
    const chatId = "switch-measure-cold-mount";
    const rows = makeRows(chatId, 80);
    Object.defineProperty(document.documentElement, "clientWidth", { configurable: true, value: 1200 });
    Object.defineProperty(document.documentElement, "clientHeight", { configurable: true, value: 800 });

    let rowRectCalls = 0;
    const origRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute("data-index") || this.classList.contains("lens-copilot__virtual-row")) {
        rowRectCalls += 1;
        return new DOMRect(0, 0, 688, 88);
      }
      return origRect.call(this);
    });

    const endMovement = beginMovement();
    const view = render(<LensMessageView viewModel={makeViewModel(chatId, rows)} />);
    expect(view.container.querySelectorAll(".lens-copilot__virtual-row").length).toBeGreaterThan(0);
    expect(rowRectCalls).toBe(0);

    act(() => {
      endMovement();
    });
    expect(rowRectCalls).toBeGreaterThan(0);
    view.unmount();
  });

  it.each([["another width is made up for at once", true], ["a growing answer glides in", false]])("at the end of a chat: %s", async (_name, rewrapped) => {
    const chatId = `rewrap-${rewrapped}`;
    vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
    let now = 10_000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    roDeliverSizes = true;
    const view = render(<LensMessageView viewModel={makeViewModel(chatId, makeRows(chatId, 80))} />);
    const list = view.container.querySelector<HTMLElement>("[data-lens-copilot-messages]")!;
    const column = view.container.querySelector<HTMLElement>(".lens-copilot__column")!;
    const tell = (target: Element, width: number) => act(() => {
      for (const one of [...roCallbacks]) {
        if (one.target === target) one.cb([{ target, contentRect: new DOMRect(0, 0, width, 6400) } as unknown as ResizeObserverEntry], {} as ResizeObserver);
      }
    });
    // Long after it was opened: nothing about it is settling any more.
    now = 60_000;
    if (rewrapped) {
      tell(column, 500);
      // The new width is drawn after the layout and before the paint.
      await act(async () => {});
    }
    list.scrollTop = 100;
    tell(column, rewrapped ? 500 : 688);
    expect(list.scrollTop).toBe(rewrapped ? 6400 : 100);
    view.unmount();
    vi.unstubAllGlobals();
  });

  it("further up in a chat another width is made up for in the same picture", async () => {
    const chatId = "rewrap-further-up";
    vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
    const view = render(<LensMessageView viewModel={makeViewModel(chatId, makeRows(chatId, 80))} />);
    const list = view.container.querySelector<HTMLElement>("[data-lens-copilot-messages]")!;
    const column = view.container.querySelector<HTMLElement>(".lens-copilot__column")!;
    act(() => { fireEvent.wheel(list, { deltaY: -100 }); list.scrollTop = 100; fireEvent.scroll(list); });
    expect(view.container.querySelector("[data-lens-jump-to-latest]")).toBeTruthy();
    const was = column.style.blockSize;
    const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
    env.IS_REACT_ACT_ENVIRONMENT = false;
    try {
      for (const one of [...roCallbacks]) {
        if (one.target === column) one.cb([{ target: column, contentRect: new DOMRect(0, 0, 300, 6400) } as unknown as ResizeObserverEntry], {} as ResizeObserver);
      }
      // Nothing is painted before these are done.
      for (let n = 0; n < 5; n += 1) await Promise.resolve();
      expect(column.style.blockSize).not.toBe(was);
    } finally {
      env.IS_REACT_ACT_ENVIRONMENT = true;
      view.unmount();
      vi.unstubAllGlobals();
    }
  });

  it("keeps arranged exchange identity stable with primitive flags keys", () => {
    const arrange = createArranger();
    const rows = makeRows("arr-keys", 6);
    const turns = rows.map((row) => ({
      key: row.id,
      kind: "turn" as const,
      items: [{ key: row.id, kind: "message" as const, item: row }],
    })) as unknown as Parameters<typeof arrange>[0];
    const first = arrange(turns, { folded: true, inFlight: false });
    const second = arrange(turns, { folded: true, inFlight: false });
    expect(second).toBe(first);
  });
});
