import { beforeEach, describe, expect, it } from "vitest";
import {
  closeOverlay,
  closeOverlayKind,
  closeTopModalOverlay,
  isOverlayKindOpen,
  openOverlay,
  __resetOverlaysForTest,
  __getStackForTest,
} from "./overlayStore";

beforeEach(() => {
  __resetOverlaysForTest();
});

describe("openOverlay", () => {
  it("pushes a new instance and returns its id", () => {
    const id = openOverlay({ kind: "command-palette" });
    expect(id).toBe("overlay-1");
    const stack = __getStackForTest();
    expect(stack).toHaveLength(1);
    expect(stack[0]!.ref.kind).toBe("command-palette");
    expect(stack[0]!.band).toBe("modal");
  });

  it("de-duplicates: opening the same key twice returns the same id", () => {
    const id1 = openOverlay({ kind: "command-palette" });
    const id2 = openOverlay({ kind: "command-palette" });
    expect(id1).toBe(id2);
    expect(__getStackForTest()).toHaveLength(1);
  });

  it("de-duplicates session-details by sessionId", () => {
    const id1 = openOverlay({ kind: "session-details", sessionId: "s-1" });
    const id2 = openOverlay({ kind: "session-details", sessionId: "s-1" });
    expect(id1).toBe(id2);
    expect(__getStackForTest()).toHaveLength(1);
  });

  it("allows two session-details with different sessionIds", () => {
    const id1 = openOverlay({ kind: "session-details", sessionId: "s-1" });
    const id2 = openOverlay({ kind: "session-details", sessionId: "s-2" });
    expect(id1).not.toBe(id2);
    expect(__getStackForTest()).toHaveLength(2);
  });

  it("stack order is append — most-recent last", () => {
    openOverlay({ kind: "command-palette" });
    openOverlay({ kind: "create-project" });
    const stack = __getStackForTest();
    expect(stack[0]!.ref.kind).toBe("command-palette");
    expect(stack[1]!.ref.kind).toBe("create-project");
  });
});

describe("closeOverlay", () => {
  it("removes the instance with the given id", () => {
    const id = openOverlay({ kind: "command-palette" });
    closeOverlay(id);
    expect(__getStackForTest()).toHaveLength(0);
  });

  it("is a no-op for an unknown id", () => {
    openOverlay({ kind: "command-palette" });
    closeOverlay("no-such-id");
    expect(__getStackForTest()).toHaveLength(1);
  });
});

describe("closeOverlayKind", () => {
  it("removes all instances of the given kind", () => {
    openOverlay({ kind: "session-details", sessionId: "s-1" });
    openOverlay({ kind: "session-details", sessionId: "s-2" });
    openOverlay({ kind: "command-palette" });
    closeOverlayKind("session-details");
    const stack = __getStackForTest();
    expect(stack).toHaveLength(1);
    expect(stack[0]!.ref.kind).toBe("command-palette");
  });

  it("is a no-op when no instances of that kind exist", () => {
    openOverlay({ kind: "command-palette" });
    closeOverlayKind("create-project");
    expect(__getStackForTest()).toHaveLength(1);
  });
});

describe("closeTopModalOverlay", () => {
  it("removes the top-most modal overlay and returns true", () => {
    openOverlay({ kind: "command-palette" });
    openOverlay({ kind: "create-project" });
    const removed = closeTopModalOverlay();
    expect(removed).toBe(true);
    const stack = __getStackForTest();
    expect(stack).toHaveLength(1);
    expect(stack[0]!.ref.kind).toBe("command-palette");
  });

  it("returns false when no overlays are open", () => {
    expect(closeTopModalOverlay()).toBe(false);
  });

  it("does not remove the bottom modal when the top is also modal", () => {
    openOverlay({ kind: "command-palette" });
    openOverlay({ kind: "create-project" });
    closeTopModalOverlay();
    // "command-palette" (pushed first = bottom) should still be open
    const stack = __getStackForTest();
    expect(stack[0]!.ref.kind).toBe("command-palette");
  });

  // The floating-band guard (closeTopModalOverlay skips floating instances) will
  // be covered once a floating kind is added to OverlayRef (overlayBand returns
  // "floating" for it). All current variants return "modal", so the floating-skip
  // path cannot be exercised without a real floating kind. Attempting to manually
  // inject a floating instance would require exposing an internal setter; we
  // document this as a deferred coverage gap and verify the guard exists in the
  // implementation (it checks `inst.band === "modal"` in the loop).
});

describe("isOverlayKindOpen", () => {
  it("returns false when the stack is empty", () => {
    expect(isOverlayKindOpen("command-palette")).toBe(false);
  });

  it("returns true when the given kind is open", () => {
    openOverlay({ kind: "command-palette" });
    expect(isOverlayKindOpen("command-palette")).toBe(true);
  });

  it("returns false for a kind that is not open (other kinds may be open)", () => {
    openOverlay({ kind: "create-project" });
    expect(isOverlayKindOpen("command-palette")).toBe(false);
  });

  it("returns false after the kind is closed", () => {
    openOverlay({ kind: "command-palette" });
    closeOverlayKind("command-palette");
    expect(isOverlayKindOpen("command-palette")).toBe(false);
  });
});
