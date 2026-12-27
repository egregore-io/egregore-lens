// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "@/lib/types";
import type { LensChatViewModel } from "../adapters/chatContractAdapter";
import { ChatRowRevealContext, createChatRowReveal } from "../revealChatRow";
import { LensMessageView } from "./LensMessageView";
import { INITIAL_BOTTOM_UP_TURNS } from "./messageViewLogic";

vi.mock("@/stores/userActions", () => ({
  surfaceUserActionError: vi.fn(),
}));

class ResizeObserverStub implements ResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

function makeMessages(
  count: number,
  prefix = "Turn",
  startIndex = 0,
): Array<ChatMessage & { kind: "message" }> {
  return Array.from({ length: count }, (_, idx) => {
    const n = startIndex + idx;
    const label = String(n).padStart(2, "0");
    return {
      id: `${prefix.toLowerCase()}-${label}`,
      kind: "message" as const,
      role: n % 2 === 0 ? ("user" as const) : ("assistant" as const),
      content: `${prefix} #${label}`,
      timestamp: 1_700_000_000_000 + n * 1000,
    };
  });
}

function makeViewModel(
  overrides: Partial<LensChatViewModel> = {},
): LensChatViewModel {
  const rows = overrides.rows ?? makeMessages(1);
  return {
    bootError: null,
    canRewind: false,
    chatId: "chat-bottom-up",
    draft: "",
    inFlight: false,
    listRewindSnapshots: async () => [],
    messages: rows as ChatMessage[],
    ready: true,
    readonly: false,
    rows,
    sessionId: "s_bottom_up",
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
      set: (value) => {
        scrollTop = Number(value);
      },
    },
  });
  return {
    get scrollTop() {
      return scrollTop;
    },
    set scrollTop(v: number) {
      scrollTop = v;
    },
    set scrollHeight(v: number) {
      scrollHeight = v;
    },
    set clientHeight(v: number) {
      clientHeight = v;
    },
  };
}

describe("LensMessageView bottom-up d0..d-20 rendering and scroll-up paging", () => {
  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", ResizeObserverStub);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("expands from the mounted window after live replies extend a detached view", async () => {
    const rows = makeMessages(44).map(row => ({ ...row, role: "assistant" as const }));
    const model = (count: number) => makeViewModel({ chatId: "detached-growth", rows: rows.slice(0, count) });
    const view = render(<LensMessageView viewModel={model(24)} />);
    const scroller = messagesElement();
    const geometry = scrollGeometry(scroller, { scrollHeight: 4000, clientHeight: 600, scrollTop: 3400 });
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    fireEvent.keyDown(scroller, { key: "PageUp" });
    geometry.scrollTop = 2000;
    fireEvent.scroll(scroller);
    view.rerender(<LensMessageView viewModel={model(44)} />);
    expect(scroller.querySelectorAll(".lens-copilot__turn")).toHaveLength(40);
    expect(view.container.textContent).not.toContain("Turn #00");
    geometry.scrollTop = 20;
    fireEvent.scroll(scroller);
    expect(view.container.textContent).toContain("Turn #00");
  });

  it("paints only the newest 20 turns (d0..d-20) first, pinned to bottom, and pages older turns on scroll-up", async () => {
    const initialRows = makeMessages(35, "Turn", 0); // Turn #00 .. Turn #34
    const loadBefore = vi.fn(async () => undefined);

    const view = render(
      <LensMessageView
        viewModel={makeViewModel({
          rows: initialRows,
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
      scrollHeight: 4000,
      clientHeight: 600,
      scrollTop: 3400,
    });

    // Frame 1: only newest 20 turns (Turn #15 .. Turn #34) are painted; Turn #00..#14 are not mounted.
    expect(document.querySelectorAll(".lens-copilot__turn")).toHaveLength(
      INITIAL_BOTTOM_UP_TURNS,
    );
    expect(view.container.textContent).toContain("Turn #34");
    expect(view.container.textContent).toContain("Turn #15");
    expect(view.container.textContent).not.toContain("Turn #14");
    expect(view.container.textContent).not.toContain("Turn #00");

    // Arm pagination after initial frame.
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    expect(loadBefore).not.toHaveBeenCalled();

    // User scrolls up to the top: first expands older turns from memory (+20 -> all 35 turns)
    // WITHOUT calling remote loadBefore() yet, preserving visual scroll anchor.
    fireEvent.wheel(scroller, { deltaY: -500 });
    geometry.scrollTop = 40;
    geometry.scrollHeight = 4000;
    fireEvent.scroll(scroller);

    expect(loadBefore).not.toHaveBeenCalled();
    expect(document.querySelectorAll(".lens-copilot__turn")).toHaveLength(35);
    expect(view.container.textContent).toContain("Turn #00");

    // Simulate layout growth from the locally prepended 15 turns.
    geometry.scrollHeight = 7000;
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    expect(geometry.scrollTop).toBe(3040);

    // Scroll to top once all in-memory turns are revealed -> calls PACT loadBefore().
    geometry.scrollTop = 20;
    fireEvent.scroll(scroller);
    expect(loadBefore).toHaveBeenCalledTimes(1);

    // PACT delivers 10 older turns before Turn #00 -> they mount and preserve anchor.
    const olderPage = makeMessages(10, "Older", 0);
    geometry.scrollHeight = 9000;
    view.rerender(
      <LensMessageView
        viewModel={makeViewModel({
          rows: [...olderPage, ...initialRows],
          pagination: {
            hasBefore: false,
            loadingBefore: false,
            loadBefore,
          },
        })}
      />,
    );

    await waitFor(() => expect(geometry.scrollTop).toBe(2020));
    expect(document.querySelectorAll(".lens-copilot__turn")).toHaveLength(45);
    expect(view.container.textContent).toContain("Older #00");
  });

  it("asks for older rows before the top is reached, and leaves the reader where they went meanwhile", async () => {
    const rows = makeMessages(20, "Turn", 10);
    const loadBefore = vi.fn(async () => undefined);
    const model = (all: typeof rows, loadingBefore = false) => makeViewModel({ rows: all, pagination: { hasBefore: true, loadingBefore, loadBefore } });
    const view = render(<LensMessageView viewModel={model(rows)} />);
    const scroller = messagesElement();
    const geometry = scrollGeometry(scroller, { scrollHeight: 4000, clientHeight: 600, scrollTop: 3400 });
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    fireEvent.wheel(scroller, { deltaY: -120 });
    geometry.scrollTop = 2000;
    fireEvent.scroll(scroller);
    expect(loadBefore).not.toHaveBeenCalled();
    geometry.scrollTop = 1100;
    fireEvent.scroll(scroller);
    expect(loadBefore).toHaveBeenCalledTimes(1);
    view.rerender(<LensMessageView viewModel={model(rows, true)} />);
    // They read on while the rows are on their way.
    geometry.scrollTop = 700;
    fireEvent.scroll(scroller);
    geometry.scrollHeight = 5000;
    view.rerender(<LensMessageView viewModel={model([...makeMessages(10, "Turn", 0), ...rows])} />);
    await waitFor(() => expect(geometry.scrollTop).toBe(1700));
  });

  it("resets cleanly to newest 20 turns pinned to bottom when switching threads, and expands for rowReveal", () => {
    const scope = createChatRowReveal();
    const chatARows = makeMessages(40, "ChatA", 0);
    const chatBRows = makeMessages(35, "ChatB", 0);

    const view = render(
      <ChatRowRevealContext.Provider value={scope}>
        <LensMessageView
          viewModel={makeViewModel({
            chatId: "chat-a",
            sessionId: "s_a",
            rows: chatARows,
          })}
        />
      </ChatRowRevealContext.Provider>,
    );

    expect(view.container.textContent).toContain("ChatA #39");
    expect(view.container.textContent).not.toContain("ChatA #02");

    // Jump to an older message outside the initial 20-turn window -> expands and reveals it.
    act(() => {
      scope.reveal("chata-02");
    });
    expect(view.container.textContent).toContain("ChatA #02");

    // Switching to Chat B resets back to its newest 20 turns (d0..d-20) immediately.
    view.rerender(
      <ChatRowRevealContext.Provider value={scope}>
        <LensMessageView
          viewModel={makeViewModel({
            chatId: "chat-b",
            sessionId: "s_b",
            rows: chatBRows,
          })}
        />
      </ChatRowRevealContext.Provider>,
    );

    expect(document.querySelectorAll(".lens-copilot__turn")).toHaveLength(
      INITIAL_BOTTOM_UP_TURNS,
    );
    expect(view.container.textContent).toContain("ChatB #34");
    expect(view.container.textContent).not.toContain("ChatB #00");
  });

  it("idempotently expands turnWindow.limit on remote prepend without double-counting before rAF", async () => {
    const rafCallbacks: FrameRequestCallback[] = [];
    const originalRaf = window.requestAnimationFrame;
    const originalCancelRaf = window.cancelAnimationFrame;
    window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    }) as typeof window.requestAnimationFrame;
    window.cancelAnimationFrame = vi.fn();

    try {
      const initialRows = makeMessages(20, "Turn", 20); // 20 turns (Turn #20..#39)
      const loadBefore = vi.fn(async () => undefined);
      const view = render(
        <LensMessageView
          viewModel={makeViewModel({
            rows: initialRows,
            pagination: { hasBefore: true, loadingBefore: false, loadBefore },
          })}
        />,
      );
      const scroller = messagesElement();
      const geometry = scrollGeometry(scroller, {
        scrollHeight: 4000,
        clientHeight: 600,
        scrollTop: 3400,
      });

      // Arm pagination.
      act(() => {
        for (const cb of rafCallbacks.splice(0)) cb(16);
      });

      // Scroll to top -> triggers remote loadBefore().
      fireEvent.wheel(scroller, { deltaY: -500 });
      geometry.scrollTop = 20;
      fireEvent.scroll(scroller);
      expect(loadBefore).toHaveBeenCalledTimes(1);

      // Remote prepend delivers 10 older turns (20 -> 30 total). Do NOT flush rAF yet!
      const older10 = makeMessages(10, "Older", 10);
      geometry.scrollHeight = 6000;
      view.rerender(
        <LensMessageView
          viewModel={makeViewModel({
            rows: [...older10, ...initialRows],
            pagination: { hasBefore: true, loadingBefore: false, loadBefore },
          })}
        />,
      );
      expect(document.querySelectorAll(".lens-copilot__turn")).toHaveLength(30);

      // Flush rAF to complete prepend anchor restoration.
      act(() => {
        for (const cb of rafCallbacks.splice(0)) cb(32);
      });
      expect(geometry.scrollTop).toBe(2020);

      // If limit had been double-counted (20 + 10 + 10 = 40), prepending 15 extra rows
      // without a pending remote prepend would mount 40 turns instead of staying capped at 30.
      const extra15 = makeMessages(15, "Extra", 0);
      view.rerender(
        <LensMessageView
          viewModel={makeViewModel({
            rows: [...extra15, ...older10, ...initialRows],
            pagination: { hasBefore: false, loadingBefore: false, loadBefore },
          })}
        />,
      );
      expect(document.querySelectorAll(".lens-copilot__turn")).toHaveLength(30);
    } finally {
      window.requestAnimationFrame = originalRaf;
      window.cancelAnimationFrame = originalCancelRaf;
    }
  });

  it("does not clear remote prepend anchor before deferred rows commit (growing and same turn count)", async () => {
    const rafCallbacks: FrameRequestCallback[] = [];
    const originalRaf = window.requestAnimationFrame;
    const originalCancelRaf = window.cancelAnimationFrame;
    let flushRafSynchronously = false;
    let rafCallsDuringStaleCommit = 0;
    let expectedVisibleCountAfterPrepend = 20;
    window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      if (flushRafSynchronously) {
        if (document.querySelectorAll(".lens-copilot__turn").length < expectedVisibleCountAfterPrepend) {
          rafCallsDuringStaleCommit += 1;
        }
        // Simulate a browser frame firing between the urgent loadingBefore=false
        // commit and the deferred rows commit.
        cb(16);
        return 1;
      }
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    }) as typeof window.requestAnimationFrame;
    window.cancelAnimationFrame = vi.fn();

    try {
      const initialRows = makeMessages(20, "Turn", 20);
      const loadBefore = vi.fn(async () => undefined);
      const view = render(
        <LensMessageView
          viewModel={makeViewModel({
            rows: initialRows,
            pagination: { hasBefore: true, loadingBefore: false, loadBefore },
          })}
        />,
      );
      const scroller = messagesElement();
      const geometry = scrollGeometry(scroller, {
        scrollHeight: 4000,
        clientHeight: 600,
        scrollTop: 3400,
      });

      // Arm pagination.
      act(() => {
        for (const cb of rafCallbacks.splice(0)) cb(16);
      });

      // Trigger first remote loadBefore().
      fireEvent.wheel(scroller, { deltaY: -500 });
      geometry.scrollTop = 20;
      fireEvent.scroll(scroller);
      expect(loadBefore).toHaveBeenCalledTimes(1);
      await act(async () => {
        await Promise.resolve();
      });

      // Reflect loadingBefore=true while in flight.
      view.rerender(
        <LensMessageView
          viewModel={makeViewModel({
            rows: initialRows,
            pagination: { hasBefore: true, loadingBefore: true, loadBefore },
          })}
        />,
      );

      // Complete remote prepend with 10 older turns while simulating rAF firing
      // immediately if scheduled on the urgent (stale deferred rows) commit.
      flushRafSynchronously = true;
      expectedVisibleCountAfterPrepend = 30;
      const older10 = makeMessages(10, "Older", 10);
      const nextRows = [...older10, ...initialRows];
      geometry.scrollHeight = 6000;
      view.rerender(
        <LensMessageView
          viewModel={makeViewModel({
            rows: nextRows,
            pagination: { hasBefore: true, loadingBefore: false, loadBefore },
          })}
        />,
      );

      expect(rafCallsDuringStaleCommit).toBe(0);
      expect(document.querySelectorAll(".lens-copilot__turn")).toHaveLength(30);
      expect(geometry.scrollTop).toBe(2020);
      expect(loadBefore).toHaveBeenCalledTimes(1);

      // Now verify same-turn-count remote prepend (new rows array reference that
      // keeps turn count at 30, e.g. older tool/detail merged into oldest turn or
      // deduped page): must wait for deferred rows alignment, restore height delta,
      // clear pendingPrependRef, and allow subsequent pagination.
      flushRafSynchronously = false;
      geometry.scrollTop = 10;
      fireEvent.scroll(scroller);
      expect(loadBefore).toHaveBeenCalledTimes(2);
      await act(async () => {
        await Promise.resolve();
      });

      view.rerender(
        <LensMessageView
          viewModel={makeViewModel({
            rows: nextRows,
            pagination: { hasBefore: true, loadingBefore: true, loadBefore },
          })}
        />,
      );

      let sameCountRafCalls = 0;
      let sameCountRafSawUpdatedRow = false;
      window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
        sameCountRafCalls += 1;
        sameCountRafSawUpdatedRow = (scroller.textContent ?? "").includes("Older-merged");
        if (sameCountRafSawUpdatedRow) {
          geometry.scrollHeight = 6400;
        }
        cb(32);
        return sameCountRafCalls;
      }) as typeof window.requestAnimationFrame;

      const sameCountRows = nextRows.map((row, idx) =>
        idx === 0 ? { ...row, content: "Older-merged" } : row,
      );
      view.rerender(
        <LensMessageView
          viewModel={makeViewModel({
            rows: sameCountRows,
            pagination: { hasBefore: true, loadingBefore: false, loadBefore },
          })}
        />,
      );

      expect(sameCountRafCalls).toBe(1);
      expect(sameCountRafSawUpdatedRow).toBe(true);
      expect(geometry.scrollTop).toBe(410);

      // Confirm pendingPrependRef was cleared so a subsequent scroll to top works.
      geometry.scrollTop = 5;
      fireEvent.scroll(scroller);
      expect(loadBefore).toHaveBeenCalledTimes(3);
    } finally {
      window.requestAnimationFrame = originalRaf;
      window.cancelAnimationFrame = originalCancelRaf;
    }
  });

  it("preserves scroll anchor across a concurrent live update before loadingBefore flips true, and clears pendingPrepend on no-op loadBefore", async () => {
    const originalRaf = window.requestAnimationFrame;
    const originalCancelRaf = window.cancelAnimationFrame;
    window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      cb(16);
      return 1;
    }) as typeof window.requestAnimationFrame;
    window.cancelAnimationFrame = vi.fn();

    try {
      let resolveLoad!: () => void;
      const loadBefore = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            resolveLoad = resolve;
          }),
      );
      const initialRows = makeMessages(20, "Msg", 10);
      const raceIds = {
        chatId: "chat-remote-prepend-race",
        sessionId: "s_remote_prepend_race",
      };
      const view = render(
        <LensMessageView
          viewModel={makeViewModel({
            ...raceIds,
            rows: initialRows,
            pagination: { hasBefore: true, loadingBefore: false, loadBefore },
          })}
        />,
      );
      const scroller = messagesElement();
      const geometry = scrollGeometry(scroller, {
        scrollHeight: 1600,
        clientHeight: 500,
        scrollTop: 1100,
      });

      // Detach upward and scroll near the top to start remote loadBefore.
      fireEvent.scroll(scroller);
      geometry.scrollTop = 40;
      fireEvent.scroll(scroller);
      expect(loadBefore).toHaveBeenCalledTimes(1);

      // Race A: before loadBefore flips loadingBefore=true or resolves, a concurrent
      // live tail update re-renders LensMessageView.
      const streamedRows = initialRows.map((row, idx) =>
        idx === initialRows.length - 1 ? { ...row, content: `${row.content} streaming...` } : row,
      );
      view.rerender(
        <LensMessageView
          viewModel={makeViewModel({
            ...raceIds,
            rows: streamedRows,
            pagination: { hasBefore: true, loadingBefore: false, loadBefore },
          })}
        />,
      );

      // Now loadBefore resolves and prepends 10 older messages (+1600px height so the
      // restored position 1640 sits below the 2-viewport preload threshold).
      await act(async () => {
        resolveLoad();
        await new Promise((r) => setTimeout(r, 0));
      });
      const olderRows = makeMessages(10, "Older", 0);
      geometry.scrollHeight = 3200;
      view.rerender(
        <LensMessageView
          viewModel={makeViewModel({
            ...raceIds,
            rows: [...olderRows, ...streamedRows],
            pagination: { hasBefore: true, loadingBefore: false, loadBefore },
          })}
        />,
      );

      // Anchor must shift by +1600px (40 -> 1640), NOT stay yanked at the top (40).
      expect(geometry.scrollTop).toBe(1640);

      // Race B: a subsequent no-op loadBefore (e.g. swallowed error or empty page)
      // must clear pendingPrependRef on settle so sending a new user message auto-pins.
      let resolveNoop!: () => void;
      const noopLoadBefore = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            resolveNoop = resolve;
          }),
      );
      view.rerender(
        <LensMessageView
          viewModel={makeViewModel({
            ...raceIds,
            rows: [...olderRows, ...streamedRows],
            pagination: { hasBefore: true, loadingBefore: false, loadBefore: noopLoadBefore },
          })}
        />,
      );
      geometry.scrollTop = 20;
      fireEvent.scroll(scroller);
      expect(noopLoadBefore).toHaveBeenCalledTimes(1);

      await act(async () => {
        resolveNoop();
        await new Promise((r) => setTimeout(r, 0));
      });

      // Without any manual scroll, user sends a new message -> must auto-pin to bottom.
      const withSentUser = [
        ...olderRows,
        ...streamedRows,
        {
          id: "sent-after-noop",
          kind: "message" as const,
          role: "user" as const,
          content: "hello after noop",
          timestamp: 1_700_000_999_000,
          metadata: { outgoingStatus: "sent" as const },
        },
      ];
      geometry.scrollHeight = 3400;
      view.rerender(
        <LensMessageView
          viewModel={makeViewModel({
            ...raceIds,
            rows: withSentUser,
            pagination: { hasBefore: true, loadingBefore: false, loadBefore: noopLoadBefore },
          })}
        />,
      );
      expect(geometry.scrollTop).toBe(3400);
    } finally {
      window.requestAnimationFrame = originalRaf;
      window.cancelAnimationFrame = originalCancelRaf;
    }
  });
});
