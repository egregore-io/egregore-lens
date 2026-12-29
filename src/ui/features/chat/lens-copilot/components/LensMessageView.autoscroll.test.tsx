// @vitest-environment jsdom

import { useEffect } from "react";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "@/lib/types";
import type { LensChatViewModel } from "../adapters/chatContractAdapter";
import { LensMessageView } from "./LensMessageView";
import { ChatRowRevealContext, createChatRowReveal } from "../revealChatRow";

vi.mock("@/stores/userActions", () => ({
  surfaceUserActionError: vi.fn(),
}));

type ResizeObservation = {
  target: Element;
  callback: ResizeObserverCallback;
  observer: ResizeObserver;
};

let resizeObservations: ResizeObservation[] = [];

class ResizeObserverStub implements ResizeObserver {
  constructor(private readonly callback: ResizeObserverCallback) {}

  observe(target: Element) {
    resizeObservations.push({
      target,
      callback: this.callback,
      observer: this,
    });
  }

  unobserve(target: Element) {
    resizeObservations = resizeObservations.filter(
      (entry) => entry.observer !== this || entry.target !== target,
    );
  }

  disconnect() {
    resizeObservations = resizeObservations.filter(
      (entry) => entry.observer !== this,
    );
  }
}

const assistantMessage: ChatMessage & { kind: "message" } = {
  id: "a1",
  kind: "message",
  role: "assistant",
  content: "Done",
  timestamp: 1,
};

const userMessage: ChatMessage & { kind: "message" } = {
  id: "u1",
  kind: "message",
  role: "user",
  content: "Follow this message",
  timestamp: 2,
};

function viewModel(overrides: Partial<LensChatViewModel> = {}): LensChatViewModel {
  return {
    bootError: null,
    canRewind: false,
    chatId: "chat-1",
    draft: "",
    inFlight: false,
    listRewindSnapshots: async () => [],
    messages: [assistantMessage],
    ready: true,
    readonly: false,
    rows: [assistantMessage],
    sessionId: "session-1",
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

function messagesElement(): HTMLDivElement {
  const node = document.querySelector("[data-lens-copilot-messages]");
  if (!(node instanceof HTMLDivElement)) {
    throw new Error("message scroller not found");
  }
  return node;
}

function scrollGeometry(
  el: HTMLElement,
  initial: {
    scrollHeight: number;
    clientHeight: number;
    scrollTop: number;
  },
) {
  let scrollHeight = initial.scrollHeight;
  let clientHeight = initial.clientHeight;
  let scrollTop = initial.scrollTop;
  Object.defineProperties(el, {
    clientHeight: {
      configurable: true,
      get: () => clientHeight,
    },
    scrollHeight: {
      configurable: true,
      get: () => scrollHeight,
    },
    scrollTop: {
      configurable: true,
      get: () => scrollTop,
      set: (value) => {
        scrollTop = Number(value);
      },
    },
  });
  return {
    get scrollTop() {
      return scrollTop;
    },
    set clientHeight(value: number) {
      clientHeight = value;
    },
    set scrollHeight(value: number) {
      scrollHeight = value;
    },
    set scrollTop(value: number) {
      scrollTop = value;
    },
  };
}

function fireResize(target: Element) {
  const entries = resizeObservations.filter((entry) => entry.target === target);
  for (const entry of entries) {
    entry.callback([{ target } as ResizeObserverEntry], entry.observer);
  }
}

describe("LensMessageView autoscroll", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  beforeEach(() => {
    resizeObservations = [];
    vi.stubGlobal("ResizeObserver", ResizeObserverStub);
  });

  it.each([0, 1200])("fills a newly visible short pane without a scroll (initial height %i)", async (height) => {
    const loadBefore = vi.fn(async () => undefined);
    render(<LensMessageView viewModel={viewModel({
      chatId: "resize-fill",
      pagination: { hasBefore: true, loadingBefore: false, loadBefore },
    })} />);
    const scroller = messagesElement();
    const geometry = scrollGeometry(scroller, {
      scrollHeight: height, clientHeight: height ? 600 : 0, scrollTop: height ? 600 : 0,
    });
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    expect(loadBefore).not.toHaveBeenCalled();
    if (height > 0) {
      // Seed lastScroll with the overflowing geometry before shrinking without a scroll event.
      fireEvent.scroll(scroller);
      expect(loadBefore).not.toHaveBeenCalled();
    }
    geometry.scrollHeight = geometry.clientHeight = 600;
    geometry.scrollTop = 0;
    act(() => fireResize(scroller));
    expect(loadBefore).toHaveBeenCalledTimes(1);
  });

  it("detaches on PageUp from a link during growth but ignores keys in editable controls", () => {
    render(<LensMessageView viewModel={viewModel()} />);
    const scroller = messagesElement();
    const geometry = scrollGeometry(scroller, { scrollHeight: 1600, clientHeight: 400, scrollTop: 1200 });
    const editor = document.createElement("textarea");
    const link = document.createElement("a");
    scroller.append(editor, link);
    fireEvent.keyDown(editor, { key: "PageUp" });
    expect(scroller.hasAttribute("data-transcript-detached")).toBe(false);
    fireEvent.keyDown(link, { key: "PageUp" });
    geometry.scrollHeight = 1700;
    geometry.scrollTop = 800;
    fireResize(scroller);
    expect(geometry.scrollTop).toBe(800);
    expect(scroller.hasAttribute("data-transcript-detached")).toBe(true);
  });

  it("keeps following through an upward layout clamp, then growth without a user scroll", () => {
    render(<LensMessageView viewModel={viewModel()} />);
    const scroller = messagesElement();
    const geometry = scrollGeometry(scroller, { scrollHeight: 1600, clientHeight: 400, scrollTop: 1200 });
    fireEvent.scroll(scroller);
    geometry.scrollTop = 700;
    geometry.scrollHeight = 1500;
    fireEvent.scroll(scroller);
    expect(scroller.hasAttribute("data-transcript-detached")).toBe(false);
    geometry.scrollHeight = 2000;
    fireResize(scroller);
    expect(geometry.scrollTop).toBe(2000);
  });

  it("restores a detached reader by turn, counting new messages across remounts only in that chat", () => {
    const id = "reading-return";
    const pane = (messages: typeof userMessage[]) =>
      <LensMessageView viewModel={viewModel({ chatId: id, messages, rows: messages })} />;
    const first = render(pane([userMessage]));
    const scroller = messagesElement();
    const geometry = scrollGeometry(scroller, { scrollHeight: 1600, clientHeight: 400, scrollTop: 1200 });
    const top = scroller.querySelector<HTMLElement>("[data-reading-row]")!;
    top.getBoundingClientRect = () => new DOMRect(0, 700 - geometry.scrollTop, 600, 600);
    fireEvent.keyDown(scroller, { key: "PageUp" });
    geometry.scrollTop = 730;
    fireEvent.scroll(scroller);
    first.unmount();
    const other = render(<LensMessageView viewModel={viewModel({ chatId: "other" })} />);
    expect(document.querySelector("[data-lens-jump-to-latest]")).toBeNull();
    other.unmount();

    const next = { ...userMessage, id: "next", timestamp: 3 };
    const last = { ...userMessage, id: "last", timestamp: 4 };
    const older = { ...userMessage, id: "old", timestamp: 1 };
    render(pane([older, userMessage, next, last]));
    const restored = messagesElement();
    const now = scrollGeometry(restored, { scrollHeight: 2200, clientHeight: 400, scrollTop: 0 });
    const previous = restored.querySelector<HTMLElement>('[data-reading-row="u1"]')!;
    previous.getBoundingClientRect = () => new DOMRect(0, 850 - now.scrollTop, 600, 600);
    fireResize(restored);
    expect(now.scrollTop).toBe(880);
    const jump = document.querySelector("[data-lens-jump-to-latest]")!;
    expect(jump.textContent).toBe("2");
    fireEvent.click(jump);
    expect(now.scrollTop).toBe(2200);
    expect(restored.hasAttribute("data-transcript-detached")).toBe(false);
  });

  it("does not discard the first drawn turn on a tail append before the reader pages", () => {
    const messages = Array.from({ length: 30 }, (_, i) => ({
      ...userMessage, id: "u" + i, content: "Turn " + i, timestamp: i,
    }));
    const pane = (rows: typeof messages) =>
      <LensMessageView viewModel={viewModel({ chatId: "reading-tail", messages: rows, rows })} />;
    const { rerender } = render(pane(messages));
    const scroller = messagesElement();
    scrollGeometry(scroller, { scrollHeight: 4000, clientHeight: 400, scrollTop: 3200 });
    const oldest = scroller.querySelector("[data-reading-row]")!;
    fireEvent.keyDown(scroller, { key: "PageUp" });
    rerender(pane([...messages, { ...userMessage, id: "new", timestamp: 31 }]));
    expect(scroller.querySelector("[data-reading-row]")).toBe(oldest);
    expect(document.querySelector("[data-lens-jump-to-latest]")?.textContent).toBe("1");
  });

  it("keeps a link above the tail when a sibling lands it at mount", () => {
    const scope = createChatRowReveal();
    function Landing() {
      useEffect(() => { scope.reveal(assistantMessage.id); }, []);
      return null;
    }
    render(
      <ChatRowRevealContext.Provider value={scope}>
        <Landing />
        <LensMessageView viewModel={viewModel({ rows: [assistantMessage, userMessage] })} />
      </ChatRowRevealContext.Provider>,
    );
    const scroller = messagesElement();
    const geometry = scrollGeometry(scroller, { scrollHeight: 1600, clientHeight: 400, scrollTop: 300 });
    fireResize(scroller);
    expect(geometry.scrollTop).toBe(300);
    expect(scroller.hasAttribute("data-transcript-detached")).toBe(true);
  });

  it("reveals the original message only in the pane that requested it", () => {
    const panes = [createChatRowReveal(), createChatRowReveal()];
    const view = render(<>{panes.map((scope, index) => (
      <ChatRowRevealContext.Provider key={index} value={scope}>
        <LensMessageView viewModel={viewModel({ rows: [assistantMessage, userMessage] })} />
      </ChatRowRevealContext.Provider>
    ))}</>);
    const firstRows = [...view.container.querySelectorAll(".lens-copilot__column")].map(column => {
      const row = column.firstElementChild as HTMLElement;
      return (row.scrollIntoView = vi.fn());
    });
    expect(firstRows).toHaveLength(2);
    panes[1].reveal(assistantMessage.id);
    expect(firstRows[0]).not.toHaveBeenCalled();
    expect(firstRows[1]).toHaveBeenCalledWith({ block: "center" });
  });

  it("sticks to the bottom when a pinned scroll frame resizes", async () => {
    render(<LensMessageView viewModel={viewModel()} />);
    const scroller = messagesElement();
    await waitFor(() => {
      expect(
        resizeObservations.some((entry) => entry.target === scroller),
      ).toBe(true);
    });

    const geometry = scrollGeometry(scroller, {
      scrollHeight: 1000,
      clientHeight: 400,
      scrollTop: 600,
    });
    fireEvent.scroll(scroller);

    geometry.scrollHeight = 1240;
    fireResize(scroller);

    expect(geometry.scrollTop).toBe(1240);
  });

  it("sticks to the bottom when bottom chrome occlusion changes", () => {
    const { rerender } = render(
      <LensMessageView bottomOcclusionPx={120} viewModel={viewModel()} />,
    );
    const scroller = messagesElement();
    const geometry = scrollGeometry(scroller, {
      scrollHeight: 1000,
      clientHeight: 400,
      scrollTop: 600,
    });
    fireEvent.scroll(scroller);

    geometry.scrollHeight = 1160;
    rerender(
      <LensMessageView bottomOcclusionPx={180} viewModel={viewModel()} />,
    );

    expect(geometry.scrollTop).toBe(1160);
  });

  it("keeps following if a stale scroll event arrives after a token expands the pinned row", () => {
    render(<LensMessageView viewModel={viewModel({ inFlight: true })} />);
    const scroller = messagesElement();
    const geometry = scrollGeometry(scroller, { scrollHeight: 1000, clientHeight: 400, scrollTop: 600 });
    fireEvent.scroll(scroller);
    geometry.scrollHeight = 1300;
    fireEvent.scroll(scroller);
    fireResize(scroller.firstElementChild!);
    expect(geometry.scrollTop).toBe(1300);
  });

  it("does not force the bottom when the user has scrolled away", async () => {
    render(<LensMessageView viewModel={viewModel()} />);
    const scroller = messagesElement();
    await waitFor(() => {
      expect(
        resizeObservations.some((entry) => entry.target === scroller),
      ).toBe(true);
    });

    const geometry = scrollGeometry(scroller, {
      scrollHeight: 1000,
      clientHeight: 400,
      scrollTop: 100,
    });
    const readingTop = scroller.scrollTop;
    scroller.scrollTop = scroller.scrollHeight - scroller.clientHeight;
    fireEvent.scroll(scroller);
    scroller.scrollTop = readingTop;
    fireEvent.scroll(scroller);

    geometry.scrollHeight = 1240;
    fireResize(scroller);

    expect(geometry.scrollTop).toBe(100);
  });

  it("stays detached after a small scroll through streaming, layout clamps and image growth", () => {
    const { rerender } = render(<LensMessageView viewModel={viewModel({ inFlight: true })} />);
    const scroller = messagesElement();
    const geometry = scrollGeometry(scroller, { scrollHeight: 1000, clientHeight: 400, scrollTop: 600 });
    fireEvent.wheel(scroller, { deltaY: -20 });
    geometry.scrollTop = 580;
    fireEvent.scroll(scroller);
    geometry.scrollHeight = 1090;
    fireResize(scroller.firstElementChild!);
    expect(geometry.scrollTop).toBe(580);
    // A window resize or markdown collapse can clamp the reader to the
    // bottom. Neither that scroll nor a new turn should re-arm following.
    geometry.clientHeight = 560;
    geometry.scrollTop = 530;
    fireEvent.scroll(scroller);
    const next = { ...assistantMessage, id: "a2" };
    rerender(<LensMessageView viewModel={viewModel({ rows: [assistantMessage, next], inFlight: true })} />);
    geometry.scrollHeight = 1400;
    fireResize(scroller);
    expect(geometry.scrollTop).toBe(530);
    fireEvent.wheel(scroller, { deltaY: 300 });
    geometry.scrollTop = 830;
    fireEvent.scroll(scroller);
    fireResize(scroller);
    expect(geometry.scrollTop).toBe(830);
    fireEvent.wheel(scroller, { deltaY: 10 });
    geometry.scrollTop = 840;
    fireEvent.scroll(scroller);
    geometry.scrollHeight = 1500;
    fireResize(scroller);
    expect(geometry.scrollTop).toBe(1500);
  });

  it("keeps a detached reader in place across user rows until Jump to latest", () => {
    const { rerender } = render(<LensMessageView viewModel={viewModel()} />);
    const scroller = messagesElement();
    const geometry = scrollGeometry(scroller, {
      scrollHeight: 1000,
      clientHeight: 400,
      scrollTop: 100,
    });
    const readingTop = scroller.scrollTop;
    scroller.scrollTop = scroller.scrollHeight - scroller.clientHeight;
    fireEvent.scroll(scroller);
    scroller.scrollTop = readingTop;
    fireEvent.scroll(scroller);

    geometry.scrollHeight = 1240;
    rerender(
      <LensMessageView
        viewModel={viewModel({
          messages: [assistantMessage, userMessage],
          rows: [assistantMessage, userMessage],
        })}
      />,
    );

    expect(geometry.scrollTop).toBe(100);
    const jump = document.querySelector("[data-lens-jump-to-latest]")!;
    expect(jump).toBeTruthy();
    expect(scroller.contains(jump)).toBe(false);
    fireEvent.click(jump);
    expect(geometry.scrollTop).toBe(1240);
    expect(document.querySelector("[data-lens-jump-to-latest]")).toBeNull();
    geometry.scrollHeight = 1450;
    fireResize(scroller);
    expect(geometry.scrollTop).toBe(1450);
  });

  it("counts new tail messages once, excluding older pages and streamed revisions, and clears on lane change", () => {
    const { rerender } = render(<LensMessageView viewModel={viewModel()} />);
    const scroller = messagesElement();
    scrollGeometry(scroller, { scrollHeight: 1000, clientHeight: 400, scrollTop: 100 });
    const jump = () => document.querySelector("[data-lens-jump-to-latest]");
    expect(jump()).toBeNull();
    const readingTop = scroller.scrollTop;
    scroller.scrollTop = scroller.scrollHeight - scroller.clientHeight;
    fireEvent.scroll(scroller);
    scroller.scrollTop = readingTop;
    fireEvent.scroll(scroller);
    expect(jump()?.textContent).toBe("");
    const older = { ...assistantMessage, id: "older", timestamp: 0 };
    const next = { ...assistantMessage, id: "new", timestamp: 2 };
    const show = (messages: typeof assistantMessage[]) =>
      rerender(<LensMessageView viewModel={viewModel({ messages, rows: messages })} />);
    show([older, assistantMessage]);
    expect(jump()?.textContent).toBe("");
    show([older, assistantMessage, next]);
    expect(jump()?.textContent).toBe("1");
    show([assistantMessage, { ...next, content: "More" }]);
    expect(jump()?.textContent).toBe("1");
    show([assistantMessage, next, { ...next, id: "last", timestamp: 3 }]);
    expect(jump()?.textContent).toBe("2");
    rerender(<LensMessageView viewModel={viewModel({ chatId: "other", sessionId: "other" })} />);
    expect(jump()).toBeNull();
  });

  it("only resumes on real touch movement, not layout anchoring after a partial swipe", () => {
    render(<LensMessageView viewModel={viewModel({ inFlight: true })} />);
    const scroller = messagesElement();
    const geometry = scrollGeometry(scroller, { scrollHeight: 1000, clientHeight: 400, scrollTop: 600 });
    fireEvent.touchStart(scroller, { touches: [{ clientY: 100 }] });
    fireEvent.touchMove(scroller, { touches: [{ clientY: 180 }] });
    geometry.scrollTop = 520;
    fireEvent.scroll(scroller);
    fireEvent.touchMove(scroller, { touches: [{ clientY: 110 }] });
    geometry.scrollTop = 590;
    fireEvent.scroll(scroller);
    // A late image above the viewport causes a browser anchor correction.
    geometry.scrollHeight = 1140;
    geometry.scrollTop = 740;
    fireEvent.scroll(scroller);
    geometry.scrollHeight = 1340;
    fireResize(scroller.firstElementChild!);
    expect(geometry.scrollTop).toBe(740);
    fireEvent.touchStart(scroller, { touches: [{ clientY: 300 }] });
    fireEvent.touchMove(scroller, { touches: [{ clientY: 90 }] });
    geometry.scrollTop = 940;
    fireEvent.scroll(scroller);
    geometry.scrollHeight = 1600;
    fireResize(scroller.firstElementChild!);
    expect(geometry.scrollTop).toBe(1600);
  });

  it("loads a durable page near the top and preserves the visual anchor", async () => {
    const loadBefore = vi.fn(async () => {});
    const { rerender } = render(
      <LensMessageView
        viewModel={viewModel({
          pagination: { hasBefore: true, loadingBefore: false, loadBefore },
        })}
      />,
    );
    const scroller = messagesElement();
    const geometry = scrollGeometry(scroller, {
      scrollHeight: 1000,
      clientHeight: 400,
      scrollTop: 50,
    });
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

    const readingTop = scroller.scrollTop;
    scroller.scrollTop = scroller.scrollHeight - scroller.clientHeight;
    fireEvent.scroll(scroller);
    scroller.scrollTop = readingTop;
    fireEvent.scroll(scroller);
    expect(loadBefore).toHaveBeenCalledTimes(1);

    geometry.scrollHeight = 1300;
    const older = { ...assistantMessage, id: "a0", timestamp: 0 };
    rerender(
      <LensMessageView
        viewModel={viewModel({
          messages: [older, assistantMessage],
          rows: [older, assistantMessage],
          pagination: { hasBefore: false, loadingBefore: false, loadBefore },
        })}
      />,
    );

    await waitFor(() => expect(geometry.scrollTop).toBe(350));
  });

  it("skips virtualizer layout reads when mounting a flat chat", () => {
    const width = vi.spyOn(HTMLElement.prototype, "offsetWidth", "get");
    try {
      render(<LensMessageView viewModel={viewModel()} />);
      expect(width.mock.contexts).not.toContain(messagesElement());
    } finally {
      width.mockRestore();
    }
  });

  it("never mounts all turns unvirtualized on first render when above the virtualization threshold", () => {
    vi.useFakeTimers();
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    const originalClientHeight = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "clientHeight",
    );
    const originalOffsetHeight = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "offsetHeight",
    );
    // Give the scroll container nonzero geometry before mount so
    // @tanstack/react-virtual computes a real bounded window on attach.
    HTMLElement.prototype.getBoundingClientRect = function () {
      if (this.hasAttribute("data-lens-copilot-messages")) {
        return {
          width: 800,
          height: 600,
          top: 0,
          left: 0,
          bottom: 600,
          right: 800,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        } as DOMRect;
      }
      return {
        width: 800,
        height: 80,
        top: 0,
        left: 0,
        bottom: 80,
        right: 800,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      } as DOMRect;
    };
    Object.defineProperty(HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get() {
        return this.hasAttribute("data-lens-copilot-messages") ? 600 : 80;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
      configurable: true,
      get() {
        return this.hasAttribute("data-lens-copilot-messages") ? 600 : 80;
      },
    });
    try {
      const manyRows: Array<ChatMessage & { kind: "message" }> = Array.from(
        { length: 200 },
        (_, index) => ({
          id: `m-${index}`,
          kind: "message",
          role: "assistant",
          content: `Turn ${index}`,
          timestamp: index + 1,
        }),
      );
      const transform = vi.fn((content: string) => content);
      const view = render(
        <LensMessageView
          assistantMarkdownTransform={transform}
          viewModel={viewModel({
            chatId: "large-chat",
            messages: manyRows,
            rows: manyRows,
          })}
        />,
      );
      const renderedTurns = document.querySelectorAll(".lens-copilot__turn");
      expect(transform.mock.calls.length).toBeGreaterThan(0);
      expect(transform.mock.calls.length).toBeLessThan(manyRows.length);
      expect(renderedTurns.length).toBeGreaterThan(0);
      expect(renderedTurns.length).toBeLessThan(manyRows.length);
      // bottom-up initial render paints the newest 20 turns (d0..d-20)
      // first while leaving older off-screen turns unmounted until scroll-up.
      const renderedText = view.container.textContent ?? "";
      expect(renderedText).toContain("Turn 199");
      expect(renderedText).not.toContain("Turn 0");
      view.unmount();
      vi.runOnlyPendingTimers();
    } finally {
      HTMLElement.prototype.getBoundingClientRect = originalRect;
      if (originalClientHeight) {
        Object.defineProperty(
          HTMLElement.prototype,
          "clientHeight",
          originalClientHeight,
        );
      } else {
        delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight;
      }
      if (originalOffsetHeight) {
        Object.defineProperty(
          HTMLElement.prototype,
          "offsetHeight",
          originalOffsetHeight,
        );
      } else {
        delete (HTMLElement.prototype as { offsetHeight?: number }).offsetHeight;
      }
      vi.useRealTimers();
    }
  });

  it("cancels the virtualizer scroll-idle timeout on unmount so no timer fires after teardown", () => {
    vi.useFakeTimers();
    try {
      const view = render(<LensMessageView viewModel={viewModel()} />);
      const scroller = messagesElement();
      scrollGeometry(scroller, {
        scrollHeight: 1000,
        clientHeight: 400,
        scrollTop: 200,
      });
      fireEvent.scroll(scroller);
      expect(vi.getTimerCount()).toBeGreaterThan(0);

      view.unmount();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("cold refresh with empty initial turns stays pinned at bottom when 217 turns hydrate with hasBefore=true", async () => {
    const rafCallbacks: FrameRequestCallback[] = [];
    const originalRaf = window.requestAnimationFrame;
    const originalCancelRaf = window.cancelAnimationFrame;
    window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    }) as typeof window.requestAnimationFrame;
    window.cancelAnimationFrame = vi.fn();

    const loadBefore = vi.fn(async () => undefined);
    try {
      const { rerender } = render(
        <LensMessageView
          viewModel={viewModel({
            chatId: "chat-cold-refresh",
            sessionId: "s_cold_refresh",
            messages: [],
            rows: [],
            pagination: {
              hasBefore: true,
              loadingBefore: false,
              loadBefore,
            },
          })}
        />,
      );
      const scroller = messagesElement();
      const geometry = scrollGeometry(scroller, {
        scrollHeight: 0,
        clientHeight: 600,
        scrollTop: 0,
      });

      // Simulate frames ticking while cold transcript fetch is still in flight.
      for (const cb of rafCallbacks.splice(0)) cb(16);
      expect(loadBefore).not.toHaveBeenCalled();

      // Hydrate 217 messages (matching Operator's live refresh scenario).
      const hydrated: Array<ChatMessage & { kind: "message" }> = Array.from(
        { length: 217 },
        (_, index) => ({
          id: `m-${index}`,
          kind: "message",
          role: index % 2 === 0 ? "user" : "assistant",
          content: `Message ${index}`,
          timestamp: index + 1,
        }),
      );
      geometry.scrollHeight = 52080;
      rerender(
        <LensMessageView
          viewModel={viewModel({
            chatId: "chat-cold-refresh",
            sessionId: "s_cold_refresh",
            messages: hydrated,
            rows: hydrated,
            pagination: {
              hasBefore: true,
              loadingBefore: false,
              loadBefore,
            },
          })}
        />,
      );

      for (const cb of rafCallbacks.splice(0)) cb(32);

      expect(loadBefore).not.toHaveBeenCalled();
      expect(geometry.scrollTop).toBe(52080);
      expect(document.querySelector("[data-lens-jump-to-latest]")).toBeNull();
    } finally {
      window.requestAnimationFrame = originalRaf;
      window.cancelAnimationFrame = originalCancelRaf;
    }
  });

  it("staged hydration where a short early row triggers loadBefore while pinned stays at bottom instead of hoisting", async () => {
    const loadBefore = vi.fn(async () => undefined);
    const { rerender } = render(
      <LensMessageView
        viewModel={viewModel({
          chatId: "chat-staged",
          sessionId: "s_staged",
          messages: [assistantMessage],
          rows: [assistantMessage],
          pagination: {
            hasBefore: true,
            loadingBefore: false,
            loadBefore,
          },
        })}
      />,
    );
    const scroller = messagesElement();
    const geometry = scrollGeometry(scroller, {
      scrollHeight: 200,
      clientHeight: 600,
      scrollTop: 0,
    });

    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    expect(loadBefore).toHaveBeenCalledTimes(1);

    const hydrated: Array<ChatMessage & { kind: "message" }> = Array.from(
      { length: 217 },
      (_, index) => ({
        id: `staged-${index}`,
        kind: "message",
        role: index % 2 === 0 ? "user" : "assistant",
        content: `Staged ${index}`,
        timestamp: index + 1,
      }),
    );
    geometry.scrollHeight = 52080;
    rerender(
      <LensMessageView
        viewModel={viewModel({
          chatId: "chat-staged",
          sessionId: "s_staged",
          messages: hydrated,
          rows: hydrated,
          pagination: {
            hasBefore: false,
            loadingBefore: false,
            loadBefore,
          },
        })}
      />,
    );

    await waitFor(() => expect(geometry.scrollTop).toBe(52080));
    expect(document.querySelector("[data-lens-jump-to-latest]")).toBeNull();
  });

  it("scroll event while transcript is empty does not detach or mount JumpToLatest counting hydration as unread", () => {
    const { rerender } = render(
      <LensMessageView
        viewModel={viewModel({
          chatId: "chat-empty-scroll",
          sessionId: "s_empty_scroll",
          messages: [],
          rows: [],
        })}
      />,
    );
    const scroller = messagesElement();
    const geometry = scrollGeometry(scroller, {
      scrollHeight: 1200,
      clientHeight: 600,
      scrollTop: 10,
    });
    fireEvent.scroll(scroller);
    expect(document.querySelector("[data-lens-jump-to-latest]")).toBeNull();

    const hydrated: Array<ChatMessage & { kind: "message" }> = Array.from(
      { length: 10 },
      (_, index) => ({
        id: `e-${index}`,
        kind: "message",
        role: "assistant",
        content: `Row ${index}`,
        timestamp: index + 1,
      }),
    );
    geometry.scrollHeight = 2400;
    rerender(
      <LensMessageView
        viewModel={viewModel({
          chatId: "chat-empty-scroll",
          sessionId: "s_empty_scroll",
          messages: hydrated,
          rows: hydrated,
        })}
      />,
    );
    expect(geometry.scrollTop).toBe(2400);
    expect(document.querySelector("[data-lens-jump-to-latest]")).toBeNull();
  });

  it("virtualized overscan item size measurement while pinned does not adjust scrollTop or detach", async () => {
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    const originalClientHeight = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "clientHeight",
    );
    let itemHeight = 240;
    HTMLElement.prototype.getBoundingClientRect = function () {
      if (this.hasAttribute("data-lens-copilot-messages")) {
        return {
          width: 800,
          height: 600,
          top: 0,
          left: 0,
          bottom: 600,
          right: 800,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        } as DOMRect;
      }
      return {
        width: 800,
        height: itemHeight,
        top: 0,
        left: 0,
        bottom: itemHeight,
        right: 800,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      } as DOMRect;
    };
    Object.defineProperty(HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get() {
        return this.hasAttribute("data-lens-copilot-messages") ? 600 : itemHeight;
      },
    });
    try {
      const manyRows: Array<ChatMessage & { kind: "message" }> = Array.from(
        { length: 200 },
        (_, index) => ({
          id: `v-${index}`,
          kind: "message",
          role: "assistant",
          content: `Virtual ${index}`,
          timestamp: index + 1,
        }),
      );
      render(
        <LensMessageView
          viewModel={viewModel({
            chatId: "chat-virtual-pinned",
            sessionId: "s_virtual_pinned",
            messages: manyRows,
            rows: manyRows,
          })}
        />,
      );
      const scroller = messagesElement();
      const geometry = scrollGeometry(scroller, {
        scrollHeight: 48000,
        clientHeight: 600,
        scrollTop: 47400,
      });
      fireEvent.scroll(scroller);

      // Overscan items measure smaller than the 240px estimate while pinned.
      itemHeight = 90;
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

      expect(document.querySelector("[data-lens-jump-to-latest]")).toBeNull();
      expect(geometry.scrollTop).toBeGreaterThanOrEqual(47400);
    } finally {
      HTMLElement.prototype.getBoundingClientRect = originalRect;
      if (originalClientHeight) {
        Object.defineProperty(
          HTMLElement.prototype,
          "clientHeight",
          originalClientHeight,
        );
      } else {
        delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight;
      }
    }
  });

  it("stays pinned if content expansion shifts scrollTop downward before ResizeObserver runs", () => {
    render(<LensMessageView viewModel={viewModel()} />);
    const scroller = messagesElement();
    const geometry = scrollGeometry(scroller, {
      scrollHeight: 1309,
      clientHeight: 818,
      scrollTop: 491,
    });
    // Establish pinned non-zero baseline geometry.
    fireEvent.scroll(scroller);
    expect(document.querySelector("[data-lens-jump-to-latest]")).toBeNull();

    // Simulate lazy Markdown hydration growing scrollHeight while shifting scrollTop down.
    geometry.scrollHeight = 2068;
    geometry.scrollTop = 870;
    fireEvent.scroll(scroller);

    expect(document.querySelector("[data-lens-jump-to-latest]")).toBeNull();
    fireResize(scroller.firstElementChild!);
    expect(geometry.scrollTop).toBe(2068);

    // A genuine upward scroll still detaches immediately.
    geometry.scrollTop = 1000;
    fireEvent.scroll(scroller);
    expect(document.querySelector("[data-lens-jump-to-latest]")).not.toBeNull();
  });

  it("restores a detached reader's anchored row position after window resize settles", async () => {
    const rows = [
      { ...userMessage, id: "u-anchor", content: "Anchored user prompt", timestamp: 1 },
      { ...assistantMessage, id: "a-anchor", content: "Anchored assistant reply", timestamp: 2 },
    ];
    const view = render(<LensMessageView viewModel={viewModel({ messages: rows, rows })} />);
    const scroller = messagesElement();
    const geometry = scrollGeometry(scroller, {
      scrollHeight: 2000,
      clientHeight: 500,
      scrollTop: 730,
    });
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    let rowTop = 700;
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      if (this === scroller) return new DOMRect(0, 0, 800, 500);
      if (this.dataset?.readingRow) return new DOMRect(0, rowTop - geometry.scrollTop, 800, 120);
      return originalRect.call(this);
    };
    try {
      // Detach upward so restorePosition records the anchored row at scrollTop 730 (offset -30).
      fireEvent.keyDown(scroller, { key: "PageUp" });
      fireEvent.scroll(scroller);
      expect(document.querySelector("[data-lens-jump-to-latest]")).not.toBeNull();

      // Start window resize, reflow the anchored row from 700 to 850, and fire ResizeObserver.
      window.dispatchEvent(new Event("resize"));
      rowTop = 850;
      fireResize(scroller.firstElementChild!);
      // Deferred during the active resize window.
      expect(geometry.scrollTop).toBe(730);

      // Once the 120ms settle window expires, restorePosition replays and aligns to 880.
      await new Promise<void>((resolve) => setTimeout(resolve, 175));
      expect(geometry.scrollTop).toBe(880);
    } finally {
      HTMLElement.prototype.getBoundingClientRect = originalRect;
      view.unmount();
    }
  });

  it("cancels remount restore when a reader natively scrolls during window resize", async () => {
    const rows = [
      { ...userMessage, id: "u-remount-resize", content: "Anchored user prompt", timestamp: 1 },
      { ...assistantMessage, id: "a-remount-resize", content: "Anchored assistant reply", timestamp: 2 },
    ];
    const first = render(<LensMessageView viewModel={viewModel({ messages: rows, rows, chatId: "chat-remount-resize" })} />);
    const firstScroller = messagesElement();
    scrollGeometry(firstScroller, { scrollHeight: 2000, clientHeight: 500, scrollTop: 730 });
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    let rowTop = 700;
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      if (this === firstScroller || this.hasAttribute?.("data-lens-copilot-messages")) {
        return new DOMRect(0, 0, 800, 500);
      }
      if (this.dataset?.readingRow) {
        const scroller = this.closest<HTMLElement>("[data-lens-copilot-messages]");
        return new DOMRect(0, rowTop - (scroller?.scrollTop ?? 0), 800, 120);
      }
      return originalRect.call(this);
    };
    try {
      // Save reading position at scrollTop 730 (offset -30 from rowTop 700).
      fireEvent.keyDown(firstScroller, { key: "PageUp" });
      fireEvent.scroll(firstScroller);
      first.unmount();

      // Remount with row moved to 850 -> restores to 880.
      rowTop = 850;
      const second = render(<LensMessageView viewModel={viewModel({ messages: rows, rows, chatId: "chat-remount-resize" })} />);
      const secondScroller = messagesElement();
      const secondGeo = scrollGeometry(secondScroller, { scrollHeight: 2000, clientHeight: 500, scrollTop: 880 });
      fireEvent.scroll(secondScroller);

      // Start window resize, native scroll to 930, fire ResizeObserver, wait 175ms.
      window.dispatchEvent(new Event("resize"));
      secondGeo.scrollTop = 930;
      fireEvent.scroll(secondScroller);
      fireResize(secondScroller.firstElementChild!);
      await new Promise<void>((resolve) => setTimeout(resolve, 175));
      expect(secondGeo.scrollTop).toBe(930);
      second.unmount();
    } finally {
      HTMLElement.prototype.getBoundingClientRect = originalRect;
    }
  });

  it("remembers a wheel scroll offset made during window resize before reflow", async () => {
    const rows = [
      { ...userMessage, id: "u-wheel-resize", content: "Anchored user prompt", timestamp: 1 },
      { ...assistantMessage, id: "a-wheel-resize", content: "Anchored assistant reply", timestamp: 2 },
    ];
    const view = render(<LensMessageView viewModel={viewModel({ messages: rows, rows, chatId: "chat-wheel-resize" })} />);
    const scroller = messagesElement();
    const geometry = scrollGeometry(scroller, { scrollHeight: 2000, clientHeight: 500, scrollTop: 730 });
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    let rowTop = 700;
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      if (this === scroller) return new DOMRect(0, 0, 800, 500);
      if (this.dataset?.readingRow) return new DOMRect(0, rowTop - geometry.scrollTop, 800, 120);
      return originalRect.call(this);
    };
    try {
      fireEvent.keyDown(scroller, { key: "PageUp" });
      fireEvent.scroll(scroller);
      expect(document.querySelector("[data-lens-jump-to-latest]")).not.toBeNull();

      // Start window resize, wheel from 730 to 750 BEFORE reflow moves row 700 -> 850.
      window.dispatchEvent(new Event("resize"));
      fireEvent.wheel(scroller, { deltaY: 20 });
      geometry.scrollTop = 750;
      fireEvent.scroll(scroller);
      rowTop = 850;
      fireResize(scroller.firstElementChild!);

      await new Promise<void>((resolve) => setTimeout(resolve, 175));
      expect(geometry.scrollTop).toBe(900);
    } finally {
      HTMLElement.prototype.getBoundingClientRect = originalRect;
      view.unmount();
    }
  });

  it("drops stale deferred row updates when older turns prepend before the flush rAF runs", () => {
    const rafCallbacks: FrameRequestCallback[] = [];
    const originalRaf = window.requestAnimationFrame;
    const originalCancelRaf = window.cancelAnimationFrame;
    window.requestAnimationFrame = (cb) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    };
    window.cancelAnimationFrame = () => {};

    const baseTurns = Array.from({ length: 120 }, (_, i) => ({
      ...assistantMessage,
      id: `m-${i}`,
      content: `Turn ${i} body`,
      timestamp: i + 100,
    }));
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    const rowHeightFor = (el: HTMLElement) => {
      const key = el.dataset?.turnKey ?? "";
      return key.includes("m-89") ? 978 : 80;
    };
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      if (this.hasAttribute?.("data-lens-copilot-messages")) {
        return new DOMRect(0, 0, 800, 500);
      }
      if (this.dataset?.turnKey) {
        return new DOMRect(0, 0, 800, rowHeightFor(this));
      }
      return originalRect.call(this);
    };

    try {
      const view = render(
        <LensMessageView
          viewModel={viewModel({
            chatId: "chat-prepend-flush",
            messages: baseTurns,
            rows: baseTurns,
          })}
        />,
      );
      const scroller = messagesElement();
      scrollGeometry(scroller, { scrollHeight: 9600, clientHeight: 500, scrollTop: 4800 });

      // Trigger width-change re-measurement (schedules deferred flushBatch rAF).
      HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
        if (this.hasAttribute?.("data-lens-copilot-messages")) {
          return new DOMRect(0, 0, 695, 500);
        }
        if (this.dataset?.turnKey) {
          return new DOMRect(0, 0, 695, rowHeightFor(this));
        }
        return originalRect.call(this);
      };
      fireResize(scroller);

      // Prepend 5 older turns BEFORE draining queued rAF callbacks.
      const prepended = [
        ...Array.from({ length: 5 }, (_, i) => ({
          ...assistantMessage,
          id: `older-${i}`,
          content: `Older ${i}`,
          timestamp: i + 1,
        })),
        ...baseTurns,
      ];
      view.rerender(
        <LensMessageView
          viewModel={viewModel({
            chatId: "chat-prepend-flush",
            messages: prepended,
            rows: prepended,
          })}
        />,
      );

      // Drain all deferred rAF callbacks; none may throw or mis-assign m-89's 978px height.
      for (const cb of rafCallbacks.splice(0)) cb(16);
      const rows = Array.from(scroller.querySelectorAll<HTMLElement>("[data-turn-key]"));
      const shifted87 = rows.find((el) => el.dataset.turnKey?.includes("m-87"));
      if (shifted87) {
        expect(Number.parseFloat(shifted87.style.height || "0")).not.toBeCloseTo(978, 0);
      }
      view.unmount();
    } finally {
      HTMLElement.prototype.getBoundingClientRect = originalRect;
      window.requestAnimationFrame = originalRaf;
      window.cancelAnimationFrame = originalCancelRaf;
    }
  });

  it("reports visible turn and item IDs via onVisibleTurnIdsChange without throwing on CodexTurn items", () => {
    const reported: string[][] = [];
    const onVisibleTurnIdsChange = (ids: ReadonlySet<string>) => {
      reported.push([...ids]);
    };
    const rows = [
      { ...userMessage, id: "u-vis-1", content: "Visible user prompt", timestamp: 1 },
      { ...assistantMessage, id: "a-vis-1", content: "Visible assistant reply", timestamp: 2, bridgeTurnId: "bt_1" },
    ];
    const view = render(
      <LensMessageView
        viewModel={viewModel({ messages: rows, rows, chatId: "chat-visible-ids", onVisibleTurnIdsChange })}
      />,
    );
    try {
      expect(reported.length).toBeGreaterThan(0);
      const last = new Set(reported.at(-1));
      expect(last.has("u-vis-1")).toBe(true);
      expect(last.has("a-vis-1")).toBe(true);
      expect(last.has("bt_1")).toBe(true);
    } finally {
      view.unmount();
    }
  });

  it("snaps immediately to the bottom on whole-window replacement while pinned and ignores isolated subpixel clamp drift", () => {
    const initialRows = [
      { ...userMessage, id: "cached-u1", content: "Cached prompt", timestamp: 1 },
      { ...assistantMessage, id: "cached-a1", content: "Cached reply", timestamp: 2 },
    ];
    const view = render(
      <LensMessageView viewModel={viewModel({ chatId: "window-replace-snap", messages: initialRows, rows: initialRows })} />,
    );
    const scroller = messagesElement();
    const geometry = scrollGeometry(scroller, {
      scrollHeight: 1200,
      clientHeight: 500,
      scrollTop: 700,
    });
    fireEvent.scroll(scroller);

    // Move baseline outside BOTTOM_ROUNDING_PX via a geometry change while pinned,
    // then verify an isolated <= 1px upward clamp drift does not detach.
    geometry.scrollHeight = 1201;
    geometry.scrollTop = 695;
    fireEvent.scroll(scroller);
    geometry.scrollTop = 694.5;
    fireEvent.scroll(scroller);
    expect(document.querySelector("[data-lens-jump-to-latest]")).toBeNull();

    // Whole transcript replacement (cached window swapped for fresh tail with new lastRowId)
    // snaps immediately to the new bottom instead of leaving scrollTop at the old offset.
    geometry.scrollHeight = 2600;
    const freshRows = [
      { ...userMessage, id: "fresh-u9", content: "Fresh prompt", timestamp: 90 },
      { ...assistantMessage, id: "fresh-a9", content: "Fresh newest reply", timestamp: 91 },
    ];
    view.rerender(
      <LensMessageView viewModel={viewModel({ chatId: "window-replace-snap", messages: freshRows, rows: freshRows })} />,
    );
    expect(geometry.scrollTop).toBe(2600);
    expect(document.querySelector("[data-lens-jump-to-latest]")).toBeNull();
    view.unmount();
  });

  it("detaches when repeated 1px upward native scroll steps accumulate on fixed geometry", () => {
    const initialRows = [
      { ...userMessage, id: "drift-u1", content: "Initial prompt", timestamp: 1 },
      { ...assistantMessage, id: "drift-a1", content: "Initial reply", timestamp: 2 },
    ];
    const view = render(
      <LensMessageView viewModel={viewModel({ chatId: "cumulative-upward-drift", messages: initialRows, rows: initialRows })} />,
    );
    const scroller = messagesElement();
    const geometry = scrollGeometry(scroller, {
      scrollHeight: 1200,
      clientHeight: 500,
      scrollTop: 700,
    });
    fireEvent.scroll(scroller);

    for (let top = 699; top >= 600; top -= 1) {
      geometry.scrollTop = top;
      fireEvent.scroll(scroller);
    }

    expect(document.querySelector("[data-lens-jump-to-latest]")).not.toBeNull();

    // Once detached by cumulative upward scrolling, whole-window replacement must not snap back.
    geometry.scrollHeight = 2600;
    const freshRows = [
      { ...userMessage, id: "drift-u2", content: "Fresh prompt", timestamp: 90 },
      { ...assistantMessage, id: "drift-a2", content: "Fresh reply", timestamp: 91 },
    ];
    view.rerender(
      <LensMessageView viewModel={viewModel({ chatId: "cumulative-upward-drift", messages: freshRows, rows: freshRows })} />,
    );
    expect(geometry.scrollTop).toBe(600);
    expect(document.querySelector("[data-lens-jump-to-latest]")).not.toBeNull();
    view.unmount();
  });
});
