import { describe, expect, it } from "vitest";
import {
  VIRTUALIZE_THRESHOLD,
  shouldVirtualizeTurns,
  isNearBottom,
} from "./messageViewLogic";

const fakeEl = {} as HTMLElement;

describe("shouldVirtualizeTurns", () => {
  it("virtualizes only with a scroll element AND above the threshold", () => {
    expect(shouldVirtualizeTurns(VIRTUALIZE_THRESHOLD + 1, fakeEl)).toBe(true);
    expect(shouldVirtualizeTurns(VIRTUALIZE_THRESHOLD, fakeEl)).toBe(false);
    expect(shouldVirtualizeTurns(1000, null)).toBe(false);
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
