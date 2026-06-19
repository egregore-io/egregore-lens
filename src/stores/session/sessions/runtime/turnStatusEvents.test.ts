import { describe, it, expect, vi, beforeEach } from "vitest";
import type { BaseEvent } from "@ag-ui/client";

// Mock the toast module so we can assert it fires without a real toast surface.
const { toastSpy } = vi.hoisted(() => ({ toastSpy: vi.fn() }));
vi.mock("@/stores/toasts/toasts", () => ({ toast: toastSpy }));

import { applyTurnStatusEvent } from "./turnStatusEvents";
import { isTurnStalled, setTurnStalled } from "./turnStallStore";

const ev = (name: string, type = "CUSTOM"): BaseEvent =>
  ({ type, name, value: {} }) as unknown as BaseEvent;

beforeEach(() => {
  toastSpy.mockClear();
  setTurnStalled("s", false);
});

describe("applyTurnStatusEvent", () => {
  it("flags stalled + toasts on session.turn.stalled", () => {
    applyTurnStatusEvent(ev("session.turn.stalled"), "s");
    expect(isTurnStalled("s")).toBe(true);
    expect(toastSpy).toHaveBeenCalledTimes(1);
  });

  it("clears stalled silently on session.turn.resumed", () => {
    setTurnStalled("s", true);
    applyTurnStatusEvent(ev("session.turn.resumed"), "s");
    expect(isTurnStalled("s")).toBe(false);
    expect(toastSpy).not.toHaveBeenCalled();
  });

  it("clears stalled + toasts recovery on session.turn.killed", () => {
    setTurnStalled("s", true);
    applyTurnStatusEvent(ev("session.turn.killed"), "s");
    expect(isTurnStalled("s")).toBe(false);
    expect(toastSpy).toHaveBeenCalledTimes(1);
  });

  it("ignores unrelated CUSTOM events (e.g. sessions_changed)", () => {
    applyTurnStatusEvent(ev("sessions_changed"), "s");
    expect(isTurnStalled("s")).toBe(false);
    expect(toastSpy).not.toHaveBeenCalled();
  });

  it("ignores non-CUSTOM events and missing session ids", () => {
    applyTurnStatusEvent(ev("anything", "TEXT_MESSAGE_CONTENT"), "s");
    applyTurnStatusEvent(ev("session.turn.stalled"), null);
    expect(isTurnStalled("s")).toBe(false);
    expect(toastSpy).not.toHaveBeenCalled();
  });
});
