// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { livePagehideFlushCount, registerPagehideFlush } from "./pagehide";

describe("pagehide flusher registry", () => {
  it("uses one window listener for many flushers and removes it on last unregister", () => {
    const addSpy = vi.spyOn(window, "addEventListener");
    const removeSpy = vi.spyOn(window, "removeEventListener");
    const before = livePagehideFlushCount();

    const a = vi.fn();
    const b = vi.fn();
    const unsubA = registerPagehideFlush(a);
    const unsubB = registerPagehideFlush(b);

    expect(livePagehideFlushCount()).toBe(before + 2);
    expect(addSpy.mock.calls.filter(([ev]) => ev === "pagehide")).toHaveLength(1);

    window.dispatchEvent(new Event("pagehide"));
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);

    unsubA();
    expect(removeSpy.mock.calls.filter(([ev]) => ev === "pagehide")).toHaveLength(0);
    unsubB();
    expect(livePagehideFlushCount()).toBe(before);
    expect(removeSpy.mock.calls.filter(([ev]) => ev === "pagehide")).toHaveLength(1);

    // Idempotent unregister
    unsubB();
    expect(livePagehideFlushCount()).toBe(before);

    addSpy.mockRestore();
    removeSpy.mockRestore();
  });

  it("isolates throwing flushers and skips siblings unregistered during pagehide", () => {
    const calls: string[] = [];
    let unsubSecond: (() => void) | null = null;
    const unsubFirst = registerPagehideFlush(() => {
      calls.push("first");
      unsubSecond?.();
      throw new Error("boom");
    });
    unsubSecond = registerPagehideFlush(() => {
      calls.push("second");
    });
    const unsubThird = registerPagehideFlush(() => {
      calls.push("third");
    });

    expect(() => window.dispatchEvent(new Event("pagehide"))).not.toThrow();
    expect(calls).toEqual(["first", "third"]);

    unsubFirst();
    unsubThird();
  });
});
