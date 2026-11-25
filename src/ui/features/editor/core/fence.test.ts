import { describe, expect, it, vi } from "vitest";
import { createCallbackFence, createFence } from "./fence";

describe("createFence (monotonic generation and disposal fence)", () => {
  it("tracks monotonic generations and invalidates prior captures on advance", () => {
    const fence = createFence();
    expect(fence.current()).toBe(0);
    expect(fence.isDisposed()).toBe(false);

    const g0 = fence.capture();
    expect(g0.generation).toBe(0);
    expect(g0.isCurrent()).toBe(true);
    expect(fence.isCurrent(0)).toBe(true);

    const next = fence.advance();
    expect(next).toBe(1);
    expect(fence.current()).toBe(1);
    expect(g0.isCurrent()).toBe(false);
    expect(fence.isCurrent(0)).toBe(false);
    expect(fence.isCurrent(1)).toBe(true);

    const g1 = fence.capture();
    expect(g1.isCurrent()).toBe(true);
  });

  it("invalidates all tokens permanently upon dispose", () => {
    const fence = createFence();
    const g0 = fence.capture();
    fence.dispose();
    expect(fence.isDisposed()).toBe(true);
    expect(g0.isCurrent()).toBe(false);
    expect(fence.isCurrent(fence.current())).toBe(false);
    const afterDispose = fence.capture();
    expect(afterDispose.isCurrent()).toBe(false);
    const genAfter = fence.current();
    expect(fence.advance()).toBe(genAfter);
  });

  it("guards callbacks by token or generation, returning called/skipped/threw", () => {
    const fence = createFence();
    const token = fence.capture();
    expect(fence.guard(token, (a: number, b: number) => a + b, 2, 3)).toEqual({
      outcome: "called",
      value: 5,
    });
    expect(
      fence.guard(token, () => {
        throw new Error("boom");
      }),
    ).toEqual({ outcome: "threw" });

    fence.advance();
    const staleFn = vi.fn(() => "late");
    expect(fence.guard(token, staleFn)).toEqual({ outcome: "skipped" });
    expect(staleFn).not.toHaveBeenCalled();
  });
});

describe("createCallbackFence (L11 consumer callback isolation)", () => {
  it("skips when isCurrent() is false or callback is absent", () => {
    const report = vi.fn();
    const fence = createCallbackFence("doc.md", report);
    const fn = vi.fn(() => 42);

    expect(fence("onChange", () => false, fn)).toEqual({ outcome: "skipped" });
    expect(fn).not.toHaveBeenCalled();
    expect(fence("onChange", () => true, undefined)).toEqual({ outcome: "skipped" });
    expect(report).not.toHaveBeenCalled();
  });

  it("returns the callback value with outcome called, preserving promise identity", () => {
    const report = vi.fn();
    const fence = createCallbackFence("doc.md", report);

    expect(fence("contributeContextItems", () => true, () => [1, 2])).toEqual({
      outcome: "called",
      value: [1, 2],
    });

    const promise = Promise.resolve(["ok"]);
    const result = fence("contributeContextItems", () => true, () => promise);
    expect(result.outcome).toBe("called");
    if (result.outcome === "called") {
      expect(result.value).toBe(promise);
    }
  });

  it("catches throws, reports once per kind, and swallows a throwing reporter", () => {
    const report = vi.fn();
    const fence = createCallbackFence("doc.md", report);
    const bad = () => {
      throw new Error("callback failed");
    };

    expect(fence("onChange", () => true, bad)).toEqual({ outcome: "threw" });
    expect(fence("onChange", () => true, bad)).toEqual({ outcome: "threw" });
    expect(fence("onChange", () => true, bad)).toEqual({ outcome: "threw" });
    expect(report).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith("doc.md", "onChange", expect.any(Error));

    expect(fence("onSaveRequest", () => true, bad)).toEqual({ outcome: "threw" });
    expect(report).toHaveBeenCalledTimes(2);
    expect(report).toHaveBeenLastCalledWith("doc.md", "onSaveRequest", expect.any(Error));

    const throwingReporter = vi.fn(() => {
      throw new Error("reporter exploded");
    });
    const resilient = createCallbackFence("doc.md", throwingReporter);
    expect(() => resilient("onMenuAction", () => true, bad)).not.toThrow();
    expect(resilient("onMenuAction", () => true, bad)).toEqual({ outcome: "threw" });
    expect(throwingReporter).toHaveBeenCalledTimes(1);
  });
});
