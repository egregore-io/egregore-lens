// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import {
  VIRTUALIZE_THRESHOLD,
  chatScrollThreadKey,
  computeInitialScreenfulTurnCount,
  estimateTurnHeightPx,
  flatTurnsToRender,
  isNearBottom,
  measureRenderedVirtualRows,
  scheduleSettledLayoutMeasure,
  shouldVirtualizeTurns,
} from "./messageViewLogic";
import { createArranger } from "../../versions/turns";
import type { ChatMessage } from "@/lib/types";
import type { CodexTurn } from "../../history/types";

const fakeEl = {} as HTMLElement;

describe("shouldVirtualizeTurns", () => {
  it("virtualizes only with a scroll element AND above the threshold", () => {
    expect(shouldVirtualizeTurns(VIRTUALIZE_THRESHOLD + 1, fakeEl)).toBe(true);
    expect(shouldVirtualizeTurns(VIRTUALIZE_THRESHOLD, fakeEl)).toBe(false);
    expect(shouldVirtualizeTurns(1000, null)).toBe(false);
  });
});

describe("flatTurnsToRender", () => {
  it("defers large transcripts while the scroll element is not attached yet", () => {
    const small = Array.from({ length: VIRTUALIZE_THRESHOLD }, (_, i) => i);
    const large = Array.from({ length: VIRTUALIZE_THRESHOLD + 1 }, (_, i) => i);
    expect(flatTurnsToRender(small, null)).toBe(small);
    expect(flatTurnsToRender(small, fakeEl)).toBe(small);
    expect(flatTurnsToRender(large, null)).toEqual([]);
    expect(flatTurnsToRender(large, fakeEl)).toBe(large);
  });
});

describe("isNearBottom", () => {
  it("is true when the unseen tail is within the threshold", () => {
    // scrollHeight 1000, scrollTop 880, clientHeight 100 -> 20px tail
    expect(isNearBottom(1000, 880, 100, 120)).toBe(true);
  });
  it("is false when scrolled well up", () => {
    // 1000 - 200 - 100 = 700px tail
    expect(isNearBottom(1000, 200, 100, 120)).toBe(false);
  });
});

describe("chatScrollThreadKey", () => {
  it("keeps the chat identity even when multiple projections share a session", () => {
    expect(
      chatScrollThreadKey({
        chatId: "nexus:thread:helper",
        sessionId: "nexus:helper",
      }),
    ).toBe("nexus:helper::nexus:thread:helper");
    expect(
      chatScrollThreadKey({
        chatId: "nexus:session:helper",
        sessionId: "nexus:helper",
      }),
    ).toBe("nexus:helper::nexus:session:helper");
  });

  it("falls back to the chat id for drafts without a runtime session", () => {
    expect(
      chatScrollThreadKey({
        chatId: "draft-chat",
        sessionId: null,
      }),
    ).toBe("draft-chat");
  });
});

describe("scheduleSettledLayoutMeasure", () => {
  it("measures after paint and again after renderer layout settles", () => {
    const frames: FrameRequestCallback[] = [];
    const cancelled: number[] = [];
    let measures = 0;
    const cleanup = scheduleSettledLayoutMeasure(
      (callback) => {
        frames.push(callback);
        return frames.length;
      },
      (handle) => cancelled.push(handle),
      () => {
        measures += 1;
      },
    );

    frames[0](0);
    expect(measures).toBe(1);
    frames[1](16);
    expect(measures).toBe(2);

    cleanup();
    expect(cancelled).toEqual([1, 2]);
  });
});

describe("measureRenderedVirtualRows", () => {
  it("replaces estimated sizes with mounted DOM heights", () => {
    const first = document.createElement("div");
    first.dataset.index = "12";
    first.getBoundingClientRect = () => ({ height: 852 }) as DOMRect;
    const second = document.createElement("div");
    second.dataset.index = "13";
    second.getBoundingClientRect = () => ({ height: 1288 }) as DOMRect;
    const resizeItem = vi.fn();

    expect(measureRenderedVirtualRows([first, second], resizeItem)).toBe(2);
    expect(resizeItem.mock.calls).toEqual([
      [12, 852],
      [13, 1288],
    ]);
  });
});

describe("estimateTurnHeightPx for collapsed turns", () => {
  it("estimates unfolded provider_reasoning turns at collapsed chip height instead of full raw text", () => {
    const hugeReasoning = "Step-by-step reasoning line with many words.\n".repeat(120);
    const reasoningMessage: ChatMessage & { kind: "message" } = {
      id: "r-1",
      kind: "message",
      role: "assistant",
      renderKind: "provider_reasoning",
      content: hugeReasoning,
      timestamp: 1_700_000_000_000,
    };
    const rawTurn: CodexTurn = {
      key: "turn-r-1",
      kind: "turn",
      items: [{ key: "r-1", kind: "message", item: reasoningMessage, messageOrdinal: 0, streaming: false }],
    };

    // Folded mode wraps reasoning in turn.work (already 52px); unfolded mode keeps it as a message item.
    const folded = createArranger()([rawTurn], { folded: true, inFlight: false });
    expect(folded[0]?.kind === "turn" && Boolean(folded[0].work)).toBe(true);
    expect(estimateTurnHeightPx(folded[0]!, 720, Infinity)).toBe(52);

    const unfolded = createArranger()([rawTurn], { folded: false, inFlight: false });
    expect(unfolded[0]?.kind === "turn" && !unfolded[0].work).toBe(true);
    expect(estimateTurnHeightPx(unfolded[0]!, 720, Infinity)).toBeLessThanOrEqual(80);

    // 20 collapsed reasoning turns on a 900px viewport must not stop at 5 turns (half-empty chat).
    const twentyReasoning = Array.from({ length: 20 }, () => unfolded[0]!);
    expect(computeInitialScreenfulTurnCount(twentyReasoning, 900, 720)).toBeGreaterThanOrEqual(15);
  });

  it("estimates collapsed event turns and collapsed LongWords user turns without unbounded growth", () => {
    const eventTurn = {
      kind: "turn",
      events: true,
      items: [
        {
          kind: "message",
          item: {
            role: "assistant",
            content: "event payload\n".repeat(100),
          },
        },
      ],
    };
    expect(estimateTurnHeightPx(eventTurn, 720, Infinity)).toBeLessThanOrEqual(80);

    const longUserTurn = {
      kind: "turn",
      items: [
        {
          kind: "message",
          item: {
            role: "user",
            content: "Long pasted log line for clamp test.\n".repeat(120),
          },
        },
      ],
    };
    // Versioned chat clamps long user messages to 12 lines in CSS (.lens-chat-long[data-closed]).
    expect(estimateTurnHeightPx(longUserTurn, 720, Infinity, { clampLongUser: true })).toBeLessThanOrEqual(420);
  });
});
