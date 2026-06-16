import { describe, it, expect, vi, beforeEach } from "vitest";

// Mock the toast module so we can assert it fires without a real toast surface.
const { toastSpy } = vi.hoisted(() => ({ toastSpy: vi.fn() }));
vi.mock("@/stores/toasts/toasts", () => ({ toast: toastSpy }));

import { applyTurnStatusEvent } from "./turnStatusEvents";
import { isTurnStalled, setTurnStalled } from "./turnStallStore";

beforeEach(() => {
  toastSpy.mockClear();
  setTurnStalled("s", false);
});

describe("applyTurnStatusEvent", () => {
  it("flags stalled + toasts on session.turn.stalled", () => {
    applyTurnStatusEvent(
      { type: "CUSTOM", name: "session.turn.stalled", value: {} },
      "s",
    );
    expect(isTurnStalled("s")).toBe(true);
    expect(toastSpy).toHaveBeenCalledTimes(1);
  });

  it("clears stalled silently on session.turn.resumed", () => {
    setTurnStalled("s", true);
    applyTurnStatusEvent(
      { type: "CUSTOM", name: "session.turn.resumed", value: {} },
      "s",
    );
    expect(isTurnStalled("s")).toBe(false);
    expect(toastSpy).not.toHaveBeenCalled();
  });

  it("clears stalled + toasts recovery on session.turn.killed", () => {
    setTurnStalled("s", true);
    applyTurnStatusEvent(
      { type: "CUSTOM", name: "session.turn.killed", value: {} },
      "s",
    );
    expect(isTurnStalled("s")).toBe(false);
    expect(toastSpy).toHaveBeenCalledTimes(1);
  });

  it("ignores unrelated CUSTOM events (e.g. sessions_changed)", () => {
    applyTurnStatusEvent(
      { type: "CUSTOM", name: "sessions_changed", value: {} },
      "s",
    );
    expect(isTurnStalled("s")).toBe(false);
    expect(toastSpy).not.toHaveBeenCalled();
  });

  it("ignores non-CUSTOM events and missing session ids", () => {
    applyTurnStatusEvent({ type: "TEXT_MESSAGE_CONTENT", value: "hi" }, "s");
    applyTurnStatusEvent(
      { type: "CUSTOM", name: "session.turn.stalled", value: {} },
      null,
    );
    expect(isTurnStalled("s")).toBe(false);
    expect(toastSpy).not.toHaveBeenCalled();
  });
});
