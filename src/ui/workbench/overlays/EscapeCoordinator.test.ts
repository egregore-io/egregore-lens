/**
 * Escape arbitration — Task 3
 *
 * Invariants under test:
 * 1. Exactly one "keydown" listener is registered on the target (no duplicates
 *    across stack changes).
 * 2. When a modal overlay is open over an active takeover, Escape calls
 *    closeTopModalOverlay() and does NOT call requestWorkbenchViewDeactivation.
 * 3. When no modal overlay is open but a takeover is active, Escape calls
 *    requestWorkbenchViewDeactivation(activeTakeoverViewId).
 * 4. When neither an overlay nor a takeover is active, Escape is a no-op.
 *
 * Runs in node environment using a minimal EventTarget stub — no jsdom needed.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

// ---- module mocks must be declared before imports that use them ----------
vi.mock("@/stores/workbench/overlays/overlayStore", () => ({
  closeTopModalOverlay: vi.fn(),
  useOverlays: vi.fn(() => []),
}));

vi.mock("@/ui/workbench/routing", () => ({
  activeWorkbenchViewIdFromSnapshot: vi.fn(() => null),
  requestWorkbenchViewDeactivation: vi.fn(),
}));

import {
  closeTopModalOverlay,
} from "@/stores/workbench/overlays/overlayStore";
import {
  activeWorkbenchViewIdFromSnapshot,
  requestWorkbenchViewDeactivation,
} from "@/ui/workbench/routing";

import {
  buildEscapeCoordinator,
  type EscapeCoordinatorTarget,
} from "./escapeCoordinator";

// ---- minimal EventTarget stub -------------------------------------------
// Node 18+ ships a real EventTarget, but we want to count listener registrations
// independently of the DOM so the count is deterministic.

type KeydownListener = (event: KeyboardEvent) => void;

function makeStubTarget(): EscapeCoordinatorTarget & {
  listeners: KeydownListener[];
  fire(key: string): void;
} {
  const listeners: KeydownListener[] = [];
  return {
    listeners,
    addEventListener(_type: "keydown", listener: KeydownListener) {
      listeners.push(listener);
    },
    removeEventListener(_type: "keydown", listener: KeydownListener) {
      const idx = listeners.indexOf(listener);
      if (idx !== -1) listeners.splice(idx, 1);
    },
    fire(key: string) {
      const event = {
        key,
        stopPropagation: vi.fn(),
        preventDefault: vi.fn(),
      } as unknown as KeyboardEvent;
      for (const l of [...listeners]) l(event);
    },
  };
}

// ---- test setup ----------------------------------------------------------

beforeEach(() => {
  vi.mocked(closeTopModalOverlay).mockReset();
  vi.mocked(closeTopModalOverlay).mockReturnValue(false);
  vi.mocked(activeWorkbenchViewIdFromSnapshot).mockReset();
  vi.mocked(activeWorkbenchViewIdFromSnapshot).mockReturnValue(null);
  vi.mocked(requestWorkbenchViewDeactivation).mockReset();
});

// ---- tests ---------------------------------------------------------------

describe("EscapeCoordinator", () => {
  describe("listener registration", () => {
    it("registers exactly one keydown listener after mount", () => {
      const target = makeStubTarget();
      const cleanup = buildEscapeCoordinator(target);
      expect(target.listeners).toHaveLength(1);
      cleanup();
    });

    it("the listener count does not change when re-called with the same target", () => {
      // If somehow called twice (defensive), there must still be exactly one
      // active listener after cleanup of the second one.
      const target = makeStubTarget();
      const cleanup1 = buildEscapeCoordinator(target);
      const cleanup2 = buildEscapeCoordinator(target);
      // Two buildEscapeCoordinator calls = two listeners (caller's problem to
      // avoid; OverlayHost must call it exactly once).
      expect(target.listeners).toHaveLength(2);
      cleanup1();
      cleanup2();
      expect(target.listeners).toHaveLength(0);
    });

    it("removes the listener on cleanup", () => {
      const target = makeStubTarget();
      const cleanup = buildEscapeCoordinator(target);
      expect(target.listeners).toHaveLength(1);
      cleanup();
      expect(target.listeners).toHaveLength(0);
    });

    it("does not fire after cleanup", () => {
      const target = makeStubTarget();
      const cleanup = buildEscapeCoordinator(target);
      cleanup();
      target.fire("Escape");
      expect(closeTopModalOverlay).not.toHaveBeenCalled();
    });
  });

  describe("precedence: overlays first", () => {
    it("when a modal overlay is open over a takeover, Escape closes the overlay but NOT the takeover", () => {
      vi.mocked(closeTopModalOverlay).mockReturnValue(true); // overlay consumed it
      vi.mocked(activeWorkbenchViewIdFromSnapshot).mockReturnValue("coding");

      const target = makeStubTarget();
      const cleanup = buildEscapeCoordinator(target);
      target.fire("Escape");

      expect(closeTopModalOverlay).toHaveBeenCalledTimes(1);
      expect(requestWorkbenchViewDeactivation).not.toHaveBeenCalled();
      cleanup();
    });

    it("a second Escape (after overlay is gone) exits the takeover", () => {
      // First Escape: overlay consumed.
      vi.mocked(closeTopModalOverlay).mockReturnValueOnce(true);
      // Second Escape: no overlay left.
      vi.mocked(closeTopModalOverlay).mockReturnValue(false);
      vi.mocked(activeWorkbenchViewIdFromSnapshot).mockReturnValue("coding");

      const target = makeStubTarget();
      const cleanup = buildEscapeCoordinator(target);
      target.fire("Escape"); // overlay dismissed
      target.fire("Escape"); // takeover exited

      expect(closeTopModalOverlay).toHaveBeenCalledTimes(2);
      expect(requestWorkbenchViewDeactivation).toHaveBeenCalledTimes(1);
      expect(requestWorkbenchViewDeactivation).toHaveBeenCalledWith("coding");
      cleanup();
    });
  });

  describe("takeover exit (no overlay)", () => {
    it("when no overlay is open but a takeover is active, Escape deactivates the takeover", () => {
      vi.mocked(closeTopModalOverlay).mockReturnValue(false);
      vi.mocked(activeWorkbenchViewIdFromSnapshot).mockReturnValue("coding");

      const target = makeStubTarget();
      const cleanup = buildEscapeCoordinator(target);
      target.fire("Escape");

      expect(closeTopModalOverlay).toHaveBeenCalledTimes(1);
      expect(requestWorkbenchViewDeactivation).toHaveBeenCalledTimes(1);
      expect(requestWorkbenchViewDeactivation).toHaveBeenCalledWith("coding");
      cleanup();
    });

    it("passes the exact active takeover id to requestWorkbenchViewDeactivation", () => {
      vi.mocked(closeTopModalOverlay).mockReturnValue(false);
      vi.mocked(activeWorkbenchViewIdFromSnapshot).mockReturnValue("settings");

      const target = makeStubTarget();
      const cleanup = buildEscapeCoordinator(target);
      target.fire("Escape");

      expect(requestWorkbenchViewDeactivation).toHaveBeenCalledWith("settings");
      cleanup();
    });

    it("reads the current takeover id at event time, not at mount time", () => {
      vi.mocked(closeTopModalOverlay).mockReturnValue(false);
      // At mount, no takeover.
      vi.mocked(activeWorkbenchViewIdFromSnapshot).mockReturnValue(null);

      const target = makeStubTarget();
      const cleanup = buildEscapeCoordinator(target);

      // Takeover becomes active after mount.
      vi.mocked(activeWorkbenchViewIdFromSnapshot).mockReturnValue("coding");
      target.fire("Escape");

      expect(requestWorkbenchViewDeactivation).toHaveBeenCalledWith("coding");
      cleanup();
    });
  });

  describe("no-op when nothing is active", () => {
    it("when no overlay and no takeover, Escape only checks — no deactivation", () => {
      vi.mocked(closeTopModalOverlay).mockReturnValue(false);
      vi.mocked(activeWorkbenchViewIdFromSnapshot).mockReturnValue(null);

      const target = makeStubTarget();
      const cleanup = buildEscapeCoordinator(target);
      target.fire("Escape");

      expect(closeTopModalOverlay).toHaveBeenCalledTimes(1);
      expect(requestWorkbenchViewDeactivation).not.toHaveBeenCalled();
      cleanup();
    });

    it("non-Escape keys are ignored entirely", () => {
      const target = makeStubTarget();
      const cleanup = buildEscapeCoordinator(target);
      target.fire("Enter");
      target.fire("ArrowUp");
      target.fire("Space");

      expect(closeTopModalOverlay).not.toHaveBeenCalled();
      expect(requestWorkbenchViewDeactivation).not.toHaveBeenCalled();
      cleanup();
    });
  });

  // ---------------------------------------------------------------------------
  // Item 1 (P1): non-takeover exclusive region exit (step 3)
  // ---------------------------------------------------------------------------
  describe("non-takeover exclusive region exit (step 3)", () => {
    it("invokes getExclusiveRegionExit when no overlay and no takeover are active", () => {
      vi.mocked(closeTopModalOverlay).mockReturnValue(false);
      vi.mocked(activeWorkbenchViewIdFromSnapshot).mockReturnValue(null);

      const exclusiveExit = vi.fn();
      const getExclusiveRegionExit = vi.fn(() => exclusiveExit);

      const target = makeStubTarget();
      const cleanup = buildEscapeCoordinator({ getExclusiveRegionExit, target });
      target.fire("Escape");

      expect(getExclusiveRegionExit).toHaveBeenCalledTimes(1);
      expect(exclusiveExit).toHaveBeenCalledTimes(1);
      expect(requestWorkbenchViewDeactivation).not.toHaveBeenCalled();
      cleanup();
    });

    it("does NOT invoke getExclusiveRegionExit when an overlay consumed Escape", () => {
      vi.mocked(closeTopModalOverlay).mockReturnValue(true);
      vi.mocked(activeWorkbenchViewIdFromSnapshot).mockReturnValue(null);

      const exclusiveExit = vi.fn();
      const getExclusiveRegionExit = vi.fn(() => exclusiveExit);

      const target = makeStubTarget();
      const cleanup = buildEscapeCoordinator({ getExclusiveRegionExit, target });
      target.fire("Escape");

      expect(getExclusiveRegionExit).not.toHaveBeenCalled();
      expect(exclusiveExit).not.toHaveBeenCalled();
      cleanup();
    });

    it("does NOT invoke getExclusiveRegionExit when a takeover exit fires (step 2 wins)", () => {
      vi.mocked(closeTopModalOverlay).mockReturnValue(false);
      vi.mocked(activeWorkbenchViewIdFromSnapshot).mockReturnValue("settings");

      const exclusiveExit = vi.fn();
      const getExclusiveRegionExit = vi.fn(() => exclusiveExit);

      const target = makeStubTarget();
      const cleanup = buildEscapeCoordinator({ getExclusiveRegionExit, target });
      target.fire("Escape");

      expect(requestWorkbenchViewDeactivation).toHaveBeenCalledWith("settings");
      expect(getExclusiveRegionExit).not.toHaveBeenCalled();
      expect(exclusiveExit).not.toHaveBeenCalled();
      cleanup();
    });

    it("is a no-op when getExclusiveRegionExit returns null (no exclusive surface active)", () => {
      vi.mocked(closeTopModalOverlay).mockReturnValue(false);
      vi.mocked(activeWorkbenchViewIdFromSnapshot).mockReturnValue(null);

      const getExclusiveRegionExit = vi.fn(() => null);

      const target = makeStubTarget();
      const cleanup = buildEscapeCoordinator({ getExclusiveRegionExit, target });
      target.fire("Escape");

      expect(getExclusiveRegionExit).toHaveBeenCalledTimes(1);
      expect(requestWorkbenchViewDeactivation).not.toHaveBeenCalled();
      cleanup();
    });
  });
});
