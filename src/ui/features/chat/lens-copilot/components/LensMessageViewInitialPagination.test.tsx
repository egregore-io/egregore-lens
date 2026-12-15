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
    chatId: "chat-t1486",
    draft: "",
    inFlight: false,
    listRewindSnapshots: async () => [],
    messages: [assistantMessage],
    ready: true,
    readonly: false,
    rows: [assistantMessage],
    sessionId: "s_t1486",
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
});
