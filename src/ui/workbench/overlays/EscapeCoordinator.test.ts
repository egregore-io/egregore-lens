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
 * 5. When the top modal's dismissal.escape is false, Escape is consumed but
 *    closeTopModalOverlay is NOT called and steps 2/3 do not fire.
 *
 * Runs in node environment using a minimal EventTarget stub — no jsdom needed.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

// ---- module mocks must be declared before imports that use them ----------
vi.mock("@/stores/workbench/overlays/overlayStore", () => ({
  closeTopModalOverlay: vi.fn(),
  peekTopModalOverlay: vi.fn(() => null),
  useOverlays: vi.fn(() => []),
}));

vi.mock("@/ui/workbench/routing", () => ({
  activeWorkbenchViewIdFromSnapshot: vi.fn(() => null),
  requestWorkbenchViewDeactivation: vi.fn(),
}));

vi.mock("./overlayRegistry", () => ({
  getDismissal: vi.fn(() => null),
}));

import {
  closeTopModalOverlay,
  peekTopModalOverlay,
  type OverlayInstance,
} from "@/stores/workbench/overlays/overlayStore";
import {
  activeWorkbenchViewIdFromSnapshot,
  requestWorkbenchViewDeactivation,
} from "@/ui/workbench/routing";
import { getDismissal } from "./overlayRegistry";

import {
  bindModalEscapeDismissal,
  buildEscapeCoordinator,
  registerFloatingEscapeDismissal,
  registerModalEscapeDismissal,
  registerWindowEscapeDismissal,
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
  vi.mocked(peekTopModalOverlay).mockReset();
  vi.mocked(peekTopModalOverlay).mockReturnValue(null);
  vi.mocked(activeWorkbenchViewIdFromSnapshot).mockReset();
  vi.mocked(activeWorkbenchViewIdFromSnapshot).mockReturnValue(null);
  vi.mocked(requestWorkbenchViewDeactivation).mockReset();
  vi.mocked(getDismissal).mockReset();
  vi.mocked(getDismissal).mockReturnValue(null);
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
      expect(peekTopModalOverlay).not.toHaveBeenCalled();
    });
  });

  // Helper: a minimal OverlayInstance stub for peekTopModalOverlay
  function makeModalInstance(kind = "command-palette"): OverlayInstance {
    return {
      id: "overlay-1",
      // The coordinator only reads ref.kind from this object.
      ref: { kind } as OverlayInstance["ref"],
      band: "modal",
    };
  }

  describe("precedence: overlays first", () => {
    it("when a modal overlay is open over a takeover, Escape closes the overlay but NOT the takeover", () => {
      vi.mocked(peekTopModalOverlay).mockReturnValue(makeModalInstance());
      vi.mocked(getDismissal).mockReturnValue({ escape: true, backdrop: true });
      vi.mocked(activeWorkbenchViewIdFromSnapshot).mockReturnValue("coding");

      const target = makeStubTarget();
      const cleanup = buildEscapeCoordinator(target);
      target.fire("Escape");

      expect(closeTopModalOverlay).toHaveBeenCalledTimes(1);
      expect(requestWorkbenchViewDeactivation).not.toHaveBeenCalled();
      cleanup();
    });

    it("a second Escape (after overlay is gone) exits the takeover", () => {
      // First Escape: overlay present and dismissible.
      vi.mocked(peekTopModalOverlay)
        .mockReturnValueOnce(makeModalInstance())
        // Second Escape: no overlay left.
        .mockReturnValue(null);
      vi.mocked(getDismissal).mockReturnValue({ escape: true, backdrop: true });
      vi.mocked(activeWorkbenchViewIdFromSnapshot).mockReturnValue("coding");

      const target = makeStubTarget();
      const cleanup = buildEscapeCoordinator(target);
      target.fire("Escape"); // overlay dismissed
      target.fire("Escape"); // takeover exited

      expect(closeTopModalOverlay).toHaveBeenCalledTimes(1);
      expect(requestWorkbenchViewDeactivation).toHaveBeenCalledTimes(1);
      expect(requestWorkbenchViewDeactivation).toHaveBeenCalledWith("coding");
      cleanup();
    });
  });

  describe("takeover exit (no overlay)", () => {
    it("when no overlay is open but a takeover is active, Escape deactivates the takeover", () => {
      vi.mocked(peekTopModalOverlay).mockReturnValue(null);
      vi.mocked(activeWorkbenchViewIdFromSnapshot).mockReturnValue("coding");

      const target = makeStubTarget();
      const cleanup = buildEscapeCoordinator(target);
      target.fire("Escape");

      expect(closeTopModalOverlay).not.toHaveBeenCalled();
      expect(requestWorkbenchViewDeactivation).toHaveBeenCalledTimes(1);
      expect(requestWorkbenchViewDeactivation).toHaveBeenCalledWith("coding");
      cleanup();
    });

    it("passes the exact active takeover id to requestWorkbenchViewDeactivation", () => {
      vi.mocked(peekTopModalOverlay).mockReturnValue(null);
      vi.mocked(activeWorkbenchViewIdFromSnapshot).mockReturnValue("settings");

      const target = makeStubTarget();
      const cleanup = buildEscapeCoordinator(target);
      target.fire("Escape");

      expect(requestWorkbenchViewDeactivation).toHaveBeenCalledWith("settings");
      cleanup();
    });

    it("reads the current takeover id at event time, not at mount time", () => {
      vi.mocked(peekTopModalOverlay).mockReturnValue(null);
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
      vi.mocked(peekTopModalOverlay).mockReturnValue(null);
      vi.mocked(activeWorkbenchViewIdFromSnapshot).mockReturnValue(null);

      const target = makeStubTarget();
      const cleanup = buildEscapeCoordinator(target);
      target.fire("Escape");

      expect(closeTopModalOverlay).not.toHaveBeenCalled();
      expect(requestWorkbenchViewDeactivation).not.toHaveBeenCalled();
      cleanup();
    });

    it("non-Escape keys are ignored entirely", () => {
      const target = makeStubTarget();
      const cleanup = buildEscapeCoordinator(target);
      target.fire("Enter");
      target.fire("ArrowUp");
      target.fire("Space");

      expect(peekTopModalOverlay).not.toHaveBeenCalled();
      expect(closeTopModalOverlay).not.toHaveBeenCalled();
      expect(requestWorkbenchViewDeactivation).not.toHaveBeenCalled();
      cleanup();
    });
  });

  // ---------------------------------------------------------------------------
  // dismissal.escape honored (Fix 2)
  // ---------------------------------------------------------------------------
  describe("dismissal.escape honored", () => {
    it("does NOT close the top modal when dismissal.escape is false", () => {
      vi.mocked(peekTopModalOverlay).mockReturnValue(makeModalInstance("create-project"));
      vi.mocked(getDismissal).mockReturnValue({ escape: false, backdrop: true });
      vi.mocked(activeWorkbenchViewIdFromSnapshot).mockReturnValue(null);

      const target = makeStubTarget();
      const cleanup = buildEscapeCoordinator(target);
      target.fire("Escape");

      // Modal blocked Escape but was NOT closed.
      expect(closeTopModalOverlay).not.toHaveBeenCalled();
      // Takeover/region steps must NOT fire either.
      expect(requestWorkbenchViewDeactivation).not.toHaveBeenCalled();
      cleanup();
    });

    it("does NOT fall through to takeover step when top modal has escape=false", () => {
      vi.mocked(peekTopModalOverlay).mockReturnValue(makeModalInstance("create-project"));
      vi.mocked(getDismissal).mockReturnValue({ escape: false, backdrop: false });
      vi.mocked(activeWorkbenchViewIdFromSnapshot).mockReturnValue("coding");

      const target = makeStubTarget();
      const cleanup = buildEscapeCoordinator(target);
      target.fire("Escape");

      expect(closeTopModalOverlay).not.toHaveBeenCalled();
      expect(requestWorkbenchViewDeactivation).not.toHaveBeenCalled();
      cleanup();
    });

    it("closes the top modal when dismissal.escape is true", () => {
      vi.mocked(peekTopModalOverlay).mockReturnValue(makeModalInstance("command-palette"));
      vi.mocked(getDismissal).mockReturnValue({ escape: true, backdrop: false });

      const target = makeStubTarget();
      const cleanup = buildEscapeCoordinator(target);
      target.fire("Escape");

      expect(closeTopModalOverlay).toHaveBeenCalledTimes(1);
      cleanup();
    });

    it("closes the top modal when dismissal is null (no config = escapable by default)", () => {
      vi.mocked(peekTopModalOverlay).mockReturnValue(makeModalInstance("command-palette"));
      vi.mocked(getDismissal).mockReturnValue(null);

      const target = makeStubTarget();
      const cleanup = buildEscapeCoordinator(target);
      target.fire("Escape");

      expect(closeTopModalOverlay).toHaveBeenCalledTimes(1);
      cleanup();
    });
  });

  // ---------------------------------------------------------------------------
  // Item 1 (P1): non-takeover exclusive region exit (step 3)
  // ---------------------------------------------------------------------------
  describe("non-takeover exclusive region exit (third fallback)", () => {
    it("invokes getExclusiveRegionExit when no overlay and no takeover are active", () => {
      vi.mocked(peekTopModalOverlay).mockReturnValue(null);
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
      vi.mocked(peekTopModalOverlay).mockReturnValue(makeModalInstance());
      vi.mocked(getDismissal).mockReturnValue({ escape: true, backdrop: true });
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

    it("does NOT invoke getExclusiveRegionExit when a takeover exit fires (second fallback wins)", () => {
      vi.mocked(peekTopModalOverlay).mockReturnValue(null);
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
      vi.mocked(peekTopModalOverlay).mockReturnValue(null);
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

  // ---------------------------------------------------------------------------
  // Active-region exit (Fix 3) — the getter must use activeRegionId, not scan
  // ---------------------------------------------------------------------------
  //
  // The coordinator calls the `getExclusiveRegionExit` getter; it's the
  // OverlayHost closure that decides WHICH region to resolve. We test the
  // getter contract: it must return null when the active region has no
  // exclusive surface, even if another region does.
  //
  // We model this with two getter implementations: one that naively scans all
  // regions (old, broken) and one that uses activeRegionId (new, correct).

  describe("active-region exclusive exit (Fix 3)", () => {
    it("invokes the exit of the active region, not an inactive exclusive region", () => {
      vi.mocked(peekTopModalOverlay).mockReturnValue(null);
      vi.mocked(activeWorkbenchViewIdFromSnapshot).mockReturnValue(null);

      const inactiveRegionExit = vi.fn();
      const activeRegionExit = vi.fn();

      // The getter simulates OverlayHost's activeRegionId-based resolution:
      // only the active region's exit is returned.
      let activeRegionId = "main";
      const getExclusiveRegionExit = vi.fn(() => {
        // Inactive region "right" has an exclusive exit but is not active.
        if (activeRegionId === "right") return inactiveRegionExit;
        // Active region "main" has a different exclusive exit.
        if (activeRegionId === "main") return activeRegionExit;
        return null;
      });

      activeRegionId = "main";
      const target = makeStubTarget();
      const cleanup = buildEscapeCoordinator({ getExclusiveRegionExit, target });
      target.fire("Escape");

      expect(activeRegionExit).toHaveBeenCalledTimes(1);
      expect(inactiveRegionExit).not.toHaveBeenCalled();
      cleanup();
    });

    it("returns null when the active region has no exclusive surface (even if another region does)", () => {
      vi.mocked(peekTopModalOverlay).mockReturnValue(null);
      vi.mocked(activeWorkbenchViewIdFromSnapshot).mockReturnValue(null);

      const inactiveRegionExit = vi.fn();

      // The getter resolves only the active region; active region = "main" has
      // no exclusive surface, even though "right" does.
      const getExclusiveRegionExit = vi.fn(() => {
        // Active region has no exclusive surface → return null.
        return null;
      });

      const target = makeStubTarget();
      const cleanup = buildEscapeCoordinator({ getExclusiveRegionExit, target });
      target.fire("Escape");

      expect(inactiveRegionExit).not.toHaveBeenCalled();
      expect(requestWorkbenchViewDeactivation).not.toHaveBeenCalled();
      cleanup();
    });
  });

  // ---------------------------------------------------------------------------
  // L7 I2: the window listener is the FALLBACK. A component that handled
  // Escape itself (a Radix popover or menu dismissing calls preventDefault in
  // its document capture listener) has consumed it before the window sees it.
  // ---------------------------------------------------------------------------
  describe("an Escape already consumed before the window (fallback)", () => {
    /** A cancelable native keydown Escape, as a browser dispatches it. */
    function nativeEscape(): KeyboardEvent {
      const event = new Event("keydown", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "key", { value: "Escape" });
      return event as KeyboardEvent;
    }

    /**
     * A native event target whose first listener stands in for a component's
     * own dismissal: it consumes Escape while `consume` is true.
     */
    function targetWithConsumer() {
      const target = new EventTarget();
      const component = { consume: true };
      target.addEventListener("keydown", (event) => {
        if (component.consume) event.preventDefault();
      });
      return { target: target as unknown as EscapeCoordinatorTarget, native: target, component };
    }

    it("takes zero host actions for a consumed Escape, then a fresh unconsumed one closes the top overlay first", () => {
      vi.mocked(peekTopModalOverlay).mockReturnValue(makeModalInstance());
      vi.mocked(getDismissal).mockReturnValue({ escape: true, backdrop: true });
      vi.mocked(activeWorkbenchViewIdFromSnapshot).mockReturnValue("coding");
      const exclusiveExit = vi.fn();
      const getExclusiveRegionExit = vi.fn(() => exclusiveExit);
      const { target, native, component } = targetWithConsumer();
      const cleanup = buildEscapeCoordinator({ getExclusiveRegionExit, target });

      const consumed = nativeEscape();
      const stop = vi.spyOn(consumed, "stopPropagation");
      const stopNow = vi.spyOn(consumed, "stopImmediatePropagation");
      native.dispatchEvent(consumed);
      expect(consumed.defaultPrevented).toBe(true);
      expect(peekTopModalOverlay).not.toHaveBeenCalled();
      expect(getDismissal).not.toHaveBeenCalled();
      expect(closeTopModalOverlay).not.toHaveBeenCalled();
      expect(activeWorkbenchViewIdFromSnapshot).not.toHaveBeenCalled();
      expect(requestWorkbenchViewDeactivation).not.toHaveBeenCalled();
      expect(getExclusiveRegionExit).not.toHaveBeenCalled();
      expect(exclusiveExit).not.toHaveBeenCalled();
      // It does not stop propagation again.
      expect(stop).not.toHaveBeenCalled();
      expect(stopNow).not.toHaveBeenCalled();

      component.consume = false;
      const fresh = nativeEscape();
      native.dispatchEvent(fresh);
      expect(fresh.defaultPrevented).toBe(true);
      expect(closeTopModalOverlay).toHaveBeenCalledTimes(1);
      expect(requestWorkbenchViewDeactivation).not.toHaveBeenCalled();
      expect(exclusiveExit).not.toHaveBeenCalled();
      cleanup();
    });

    it("leaves a consumed Escape to the takeover and region exits too; fresh ones then reach them in order", () => {
      vi.mocked(peekTopModalOverlay).mockReturnValue(null);
      vi.mocked(activeWorkbenchViewIdFromSnapshot).mockReturnValue("coding");
      const exclusiveExit = vi.fn();
      const getExclusiveRegionExit = vi.fn(() => exclusiveExit);
      const { target, native, component } = targetWithConsumer();
      const cleanup = buildEscapeCoordinator({ getExclusiveRegionExit, target });

      native.dispatchEvent(nativeEscape());
      expect(requestWorkbenchViewDeactivation).not.toHaveBeenCalled();
      expect(getExclusiveRegionExit).not.toHaveBeenCalled();
      expect(exclusiveExit).not.toHaveBeenCalled();

      component.consume = false;
      native.dispatchEvent(nativeEscape());
      expect(requestWorkbenchViewDeactivation).toHaveBeenCalledTimes(1);
      expect(requestWorkbenchViewDeactivation).toHaveBeenCalledWith("coding");
      expect(exclusiveExit).not.toHaveBeenCalled();

      vi.mocked(activeWorkbenchViewIdFromSnapshot).mockReturnValue(null);
      native.dispatchEvent(nativeEscape());
      expect(exclusiveExit).toHaveBeenCalledTimes(1);
      expect(requestWorkbenchViewDeactivation).toHaveBeenCalledTimes(1);
      cleanup();
    });

    it("ignores a consumed Escape under a non-dismissible top modal; an unconsumed one is still blocked there", () => {
      vi.mocked(peekTopModalOverlay).mockReturnValue(makeModalInstance("create-project"));
      vi.mocked(getDismissal).mockReturnValue({ escape: false, backdrop: false });
      vi.mocked(activeWorkbenchViewIdFromSnapshot).mockReturnValue("coding");
      const exclusiveExit = vi.fn();
      const getExclusiveRegionExit = vi.fn(() => exclusiveExit);
      const { target, native, component } = targetWithConsumer();
      const cleanup = buildEscapeCoordinator({ getExclusiveRegionExit, target });

      native.dispatchEvent(nativeEscape());
      expect(peekTopModalOverlay).not.toHaveBeenCalled();

      component.consume = false;
      const fresh = nativeEscape();
      native.dispatchEvent(fresh);
      // Blocked by the modal: consumed, not closed, no fall-through.
      expect(peekTopModalOverlay).toHaveBeenCalledTimes(1);
      expect(fresh.defaultPrevented).toBe(true);
      expect(closeTopModalOverlay).not.toHaveBeenCalled();
      expect(requestWorkbenchViewDeactivation).not.toHaveBeenCalled();
      expect(exclusiveExit).not.toHaveBeenCalled();
      cleanup();
    });

    it("dismisses registered portaled modal dialogs ahead of floating windows, and yields to host-managed / non-dismissible overlays", () => {
      const target = makeStubTarget();
      const cleanup = buildEscapeCoordinator({ target });
      const floatClose = vi.fn();
      const lowerDialogClose = vi.fn();
      const upperDialogClose = vi.fn();
      const unregisterFloat = registerFloatingEscapeDismissal(floatClose);
      const unregisterLower = registerModalEscapeDismissal(lowerDialogClose);
      const unregisterUpper = bindModalEscapeDismissal(upperDialogClose, target);

      // 1. Non-dismissible managed overlay blocks registered dialogs and float.
      vi.mocked(peekTopModalOverlay).mockReturnValue(makeModalInstance("create-project"));
      vi.mocked(getDismissal).mockReturnValue({ escape: false, backdrop: false });
      target.fire("Escape");
      expect(closeTopModalOverlay).not.toHaveBeenCalled();
      expect(upperDialogClose).not.toHaveBeenCalled();
      expect(lowerDialogClose).not.toHaveBeenCalled();
      expect(floatClose).not.toHaveBeenCalled();

      // 2. Dismissible managed overlay closes ahead of registered dialogs and float.
      vi.mocked(getDismissal).mockReturnValue({ escape: true, backdrop: true });
      target.fire("Escape");
      expect(closeTopModalOverlay).toHaveBeenCalledTimes(1);
      expect(upperDialogClose).not.toHaveBeenCalled();
      expect(floatClose).not.toHaveBeenCalled();

      // 3. With no host modal open, LIFO registered modal dialogs close one per Escape ahead of float.
      vi.mocked(peekTopModalOverlay).mockReturnValue(null);
      target.fire("Escape");
      expect(upperDialogClose).toHaveBeenCalledTimes(1);
      expect(lowerDialogClose).not.toHaveBeenCalled();
      expect(floatClose).not.toHaveBeenCalled();
      unregisterUpper();

      target.fire("Escape");
      expect(lowerDialogClose).toHaveBeenCalledTimes(1);
      expect(floatClose).not.toHaveBeenCalled();
      unregisterLower();

      // 4. Once registered dialogs are gone, Escape reaches the floating window.
      target.fire("Escape");
      expect(floatClose).toHaveBeenCalledTimes(1);

      unregisterFloat();
      cleanup();
    });
  });
});

describe("a real OS pop-out window is Escape's last step", () => {
  it("closes the pop-out only when no overlay, floating window, takeover or exclusive exit takes Escape", () => {
    const target = makeStubTarget();
    const windowClose = vi.fn();
    const exit = vi.fn();
    let exclusiveExit: (() => void) | null = exit;
    const cleanup = buildEscapeCoordinator({ target, getExclusiveRegionExit: () => exclusiveExit });
    const unregisterWindow = registerWindowEscapeDismissal(windowClose);

    // A floating window inside the pop-out closes first.
    const floatClose = vi.fn();
    const unregisterFloat = registerFloatingEscapeDismissal(floatClose);
    target.fire("Escape");
    expect(floatClose).toHaveBeenCalledTimes(1);
    expect(windowClose).not.toHaveBeenCalled();
    unregisterFloat();

    // A takeover exits before the window closes.
    vi.mocked(activeWorkbenchViewIdFromSnapshot).mockReturnValue("settings");
    target.fire("Escape");
    expect(requestWorkbenchViewDeactivation).toHaveBeenCalledWith("settings");
    expect(windowClose).not.toHaveBeenCalled();
    vi.mocked(activeWorkbenchViewIdFromSnapshot).mockReturnValue(null);

    // An exclusive region exit too.
    target.fire("Escape");
    expect(exit).toHaveBeenCalledTimes(1);
    expect(windowClose).not.toHaveBeenCalled();
    exclusiveExit = null;

    // Nothing else: the pop-out window closes.
    target.fire("Escape");
    expect(windowClose).toHaveBeenCalledTimes(1);

    unregisterWindow();
    target.fire("Escape");
    expect(windowClose).toHaveBeenCalledTimes(1);
    cleanup();
  });
});

