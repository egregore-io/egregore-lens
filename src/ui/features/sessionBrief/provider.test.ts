// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import {
  provideSessionBrief,
  resolveSessionBrief,
  type SessionBriefLane,
} from "./provider";

const LaneA: SessionBriefLane = () => null;
const LaneB: SessionBriefLane = () => null;

const unregisters: Array<() => void> = [];

afterEach(() => {
  while (unregisters.length > 0) unregisters.pop()!();
});

function register(
  matcher: Parameters<typeof provideSessionBrief>[0],
  lane: SessionBriefLane,
) {
  const unregister = provideSessionBrief(matcher, lane);
  unregisters.push(unregister);
  return unregister;
}

describe("session brief provider seam", () => {
  it("resolves the first registration whose matcher claims the target", () => {
    register((target) => target.agentName === "helper", LaneA);
    register((target) => Boolean(target.agentName), LaneB);
    expect(resolveSessionBrief({ agentName: "helper" })).toBe(LaneA);
    expect(resolveSessionBrief({ agentName: "inspector" })).toBe(LaneB);
  });

  it("returns null for unclaimed targets (kernel filler path)", () => {
    register((target) => target.agentName === "helper", LaneA);
    expect(resolveSessionBrief({ sessionId: "s1" })).toBeNull();
    expect(resolveSessionBrief({})).toBeNull();
  });

  it("unregister removes the lane", () => {
    const unregister = register(() => true, LaneA);
    expect(resolveSessionBrief({ sessionId: "s1" })).toBe(LaneA);
    unregister();
    expect(resolveSessionBrief({ sessionId: "s1" })).toBeNull();
    // Double-unregister is a no-op, not an error.
    unregister();
    expect(resolveSessionBrief({ sessionId: "s1" })).toBeNull();
  });

  it("a throwing matcher is skipped, not fatal", () => {
    register(() => {
      throw new Error("boom");
    }, LaneA);
    register(() => true, LaneB);
    expect(resolveSessionBrief({ sessionId: "s1" })).toBe(LaneB);
  });
});
