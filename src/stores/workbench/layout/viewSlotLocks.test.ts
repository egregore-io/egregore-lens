import { afterEach, describe, expect, it, vi } from "vitest";
import {
  closeRegion,
  createDefaultLayout,
  restoreRegion,
  type IdFactory,
  type WorkbenchLayoutState,
} from "@/ui/workbench/protocol";
import {
  enforceViewSlotLocks,
  isSlotStateAllowed,
  setActiveViewSlotLocks,
} from "./viewSlotLocks";

// Regression guard for the settings-takeover contract: a region the active
// view locks closed must NEVER come back open, no matter which operation
// produced the layout state (header toggle, surface open with a right
// affinity, per-session layout restore, …).

let counter = 0;
const ids: IdFactory = (prefix) => `${prefix}-${(counter += 1)}`;

function layoutWithRightOpen(): WorkbenchLayoutState {
  return restoreRegion(createDefaultLayout(ids), "right", ids);
}

afterEach(() => {
  setActiveViewSlotLocks({});
  vi.restoreAllMocks();
});

describe("enforceViewSlotLocks", () => {
  it("forces a locked-closed region closed even when a transition reopened it", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    setActiveViewSlotLocks({ right: { mode: "locked-closed" } });
    const reopened = layoutWithRightOpen();
    expect(reopened.regions.right.mode).toBe("open");

    const enforced = enforceViewSlotLocks(reopened, ids);
    expect(enforced.regions.right.mode).not.toBe("open");
  });

  it("restores a locked-open region that a transition closed", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    setActiveViewSlotLocks({ right: { mode: "locked-open" } });
    const closed = closeRegion(layoutWithRightOpen(), "right");
    expect(closed.regions.right.mode).not.toBe("open");

    const enforced = enforceViewSlotLocks(closed, ids);
    expect(enforced.regions.right.mode).toBe("open");
  });

  it("returns the state untouched when no locks are active", () => {
    const state = layoutWithRightOpen();
    expect(enforceViewSlotLocks(state, ids)).toBe(state);
  });

  it("ignores 'available' slot policies", () => {
    setActiveViewSlotLocks({ right: { mode: "available" } });
    const state = layoutWithRightOpen();
    expect(enforceViewSlotLocks(state, ids)).toBe(state);
  });
});

describe("isSlotStateAllowed", () => {
  it("blocks opening a locked-closed slot and closing a locked-open slot", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    setActiveViewSlotLocks({
      left: { mode: "locked-open" },
      right: { mode: "locked-closed" },
    });
    expect(isSlotStateAllowed("right", true)).toBe(false);
    expect(isSlotStateAllowed("right", false)).toBe(true);
    expect(isSlotStateAllowed("left", false)).toBe(false);
    expect(isSlotStateAllowed("left", true)).toBe(true);
  });

  it("allows everything when no locks are active", () => {
    expect(isSlotStateAllowed("right", true)).toBe(true);
    expect(isSlotStateAllowed("bottom", false)).toBe(true);
  });
});
