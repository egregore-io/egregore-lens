// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "@/lib/types";
import type { LensChatViewModel } from "../adapters/chatContractAdapter";
import { LensMessageView } from "./LensMessageView";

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
    resizeObservations.push({ target, callback: this.callback, observer: this });
  }
  unobserve(target: Element) {
    resizeObservations = resizeObservations.filter(
      (entry) => entry.observer !== this || entry.target !== target,
    );
  }
  disconnect() {
    resizeObservations = resizeObservations.filter((entry) => entry.observer !== this);
  }
}

const assistantMessage: ChatMessage & { kind: "message" } = {
  id: "a1",
  kind: "message",
  role: "assistant",
  content: "Earlier assistant reply",
  timestamp: 1,
};

function makeViewModel(overrides: Partial<LensChatViewModel> = {}): LensChatViewModel {
  return {
    bootError: null,
    canRewind: false,
    chatId: "chat-repin-guard",
    draft: "",
    inFlight: false,
    listRewindSnapshots: async () => [],
    messages: [assistantMessage],
    ready: true,
    readonly: false,
    rows: [assistantMessage],
    sessionId: "s_repin_guard",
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
  if (!(node instanceof HTMLDivElement)) throw new Error("scroller not found");
  return node;
}

function scrollGeometry(
  el: HTMLElement,
  initial: { scrollHeight: number; clientHeight: number; scrollTop: number },
) {
  let scrollHeight = initial.scrollHeight;
  let clientHeight = initial.clientHeight;
  let scrollTop = initial.scrollTop;
  Object.defineProperties(el, {
    clientHeight: { configurable: true, get: () => clientHeight },
    scrollHeight: { configurable: true, get: () => scrollHeight },
    scrollTop: {
      configurable: true,
      get: () => scrollTop,
      set: (value) => { scrollTop = Number(value); },
    },
  });
  return {
    get scrollTop() { return scrollTop; },
    set scrollTop(v: number) { scrollTop = v; },
    set clientHeight(v: number) { clientHeight = v; },
    set scrollHeight(v: number) { scrollHeight = v; },
  };
}

function fireResize(target: Element) {
  for (const entry of resizeObservations.filter((e) => e.target === target)) {
    entry.callback([{ target } as ResizeObserverEntry], entry.observer);
  }
}

describe("LensMessageView re-pin on send & hidden kept-mounted pane guards", () => {
  beforeEach(() => {
    resizeObservations = [];
    vi.stubGlobal("ResizeObserver", ResizeObserverStub);
  });

  afterEach(() => {
    cleanup();
  });

  it("re-pins and scrolls to bottom when the operator submits a new local outgoing message", async () => {
    const { rerender } = render(<LensMessageView viewModel={makeViewModel()} />);
    const scroller = messagesElement();
    const geometry = scrollGeometry(scroller, {
      scrollHeight: 1000,
      clientHeight: 400,
      scrollTop: 120,
    });
    // Detach the reader by scrolling up.
    const readingTop = scroller.scrollTop;
    scroller.scrollTop = scroller.scrollHeight - scroller.clientHeight;
    fireEvent.scroll(scroller);
    scroller.scrollTop = readingTop;
    fireEvent.scroll(scroller);
    expect(document.querySelector("[data-lens-jump-to-latest]")).toBeTruthy();

    // Operator sends a local outgoing message (`outgoingStatus: "sent"`).
    const sent: ChatMessage & { kind: "message" } = {
      id: "outgoing:lens:nexus:triage:1",
      kind: "message",
      role: "user",
      content: "My new message",
      timestamp: 2,
      metadata: { outgoingStatus: "sent" },
    };
    geometry.scrollHeight = 1180;
    rerender(
      <LensMessageView
        viewModel={makeViewModel({
          messages: [assistantMessage, sent],
          rows: [assistantMessage, sent],
        })}
      />,
    );

    expect(geometry.scrollTop).toBe(1180);
    expect(document.querySelector("[data-lens-jump-to-latest]")).toBeNull();
  });

  it("does not detach while hidden via display: none and restores pinned bottom on reveal", async () => {
    render(<LensMessageView viewModel={makeViewModel()} />);
    const scroller = messagesElement();
    await waitFor(() => {
      expect(resizeObservations.some((e) => e.target === scroller)).toBe(true);
    });

    const geometry = scrollGeometry(scroller, {
      scrollHeight: 1000,
      clientHeight: 400,
      scrollTop: 600,
    });
    fireEvent.scroll(scroller);
    expect(document.querySelector("[data-lens-jump-to-latest]")).toBeNull();

    // Simulate kept-mounted pane hidden (`display: none`): clientHeight -> 0, scrollTop -> 0.
    geometry.clientHeight = 0;
    geometry.scrollTop = 0;
    fireResize(scroller);
    fireEvent.scroll(scroller);
    expect(document.querySelector("[data-lens-jump-to-latest]")).toBeNull();

    // Content grows while hidden, then pane is revealed (`clientHeight` 0 -> 400).
    // Browser may emit a scroll event at scrollTop=0 before ResizeObserver runs.
    geometry.scrollHeight = 1400;
    geometry.clientHeight = 400;
    fireEvent.scroll(scroller);
    expect(document.querySelector("[data-lens-jump-to-latest]")).toBeNull();

    fireResize(scroller);
    expect(geometry.scrollTop).toBe(1400);
    expect(document.querySelector("[data-lens-jump-to-latest]")).toBeNull();
  });
});
