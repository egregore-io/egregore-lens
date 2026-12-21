// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import {
  VIRTUALIZE_THRESHOLD,
  chatScrollThreadKey,
  flatTurnsToRender,
  isNearBottom,
  measureRenderedVirtualRows,
  scheduleSettledLayoutMeasure,
  shouldVirtualizeTurns,
} from "./messageViewLogic";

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
