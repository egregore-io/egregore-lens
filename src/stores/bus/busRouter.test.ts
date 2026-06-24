// src/stores/bus/busRouter.test.ts
import { describe, it, expect, vi } from "vitest";
import { subscribeBusKind, dispatchBusFact } from "./busRouter";

describe("busRouter", () => {
  it("routes a dispatched fact to consumers registered for its kind", () => {
    const cb = vi.fn();
    const unsub = subscribeBusKind("scaffold.state.changed", cb);
    dispatchBusFact("scaffold.state.changed", { scaffold_key: "shell" });
    expect(cb).toHaveBeenCalledWith({ scaffold_key: "shell" });
    unsub();
  });

  it("ignores kinds with no registered consumer", () => {
    expect(() => dispatchBusFact("tool.task.started", {})).not.toThrow();
  });

  it("stops delivering after unsubscribe", () => {
    const cb = vi.fn();
    const unsub = subscribeBusKind("k", cb);
    unsub();
    dispatchBusFact("k", {});
    expect(cb).not.toHaveBeenCalled();
  });
});
