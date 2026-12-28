// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  beginMovement,
  clearMovements,
  clearPanelDrags,
  clearWindowResize,
  isLayoutResizeActive,
  isMovementActive,
  setPanelDragActive,
  subscribeMovementActive,
} from "./panelDragSignals";

afterEach(() => {
  clearMovements();
  clearPanelDrags();
  clearWindowResize();
});

describe("movement active signal", () => {
  it("tracks overlapping movements without widening isLayoutResizeActive", () => {
    const seen: boolean[] = [];
    const unsubscribe = subscribeMovementActive((active) => seen.push(active));
    try {
      expect(isMovementActive()).toBe(false);
      expect(isLayoutResizeActive()).toBe(false);

      const endA = beginMovement();
      expect(isMovementActive()).toBe(true);
      expect(isLayoutResizeActive()).toBe(false);

      const endB = beginMovement();
      expect(isMovementActive()).toBe(true);
      expect(seen).toEqual([true]);

      // Calling the same release callback twice is idempotent.
      endA();
      endA();
      expect(isMovementActive()).toBe(true);
      expect(seen).toEqual([true]);

      endB();
      expect(isMovementActive()).toBe(false);
      expect(seen).toEqual([true, false]);
    } finally {
      unsubscribe();
    }
  });

  it("clears tracked movements when the document becomes hidden", () => {
    const seen: boolean[] = [];
    const unsubscribe = subscribeMovementActive((active) => seen.push(active));
    const original = Object.getOwnPropertyDescriptor(document, "visibilityState");
    try {
      beginMovement();
      expect(isMovementActive()).toBe(true);
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => "hidden",
      });
      document.dispatchEvent(new Event("visibilitychange"));
      expect(isMovementActive()).toBe(false);
      expect(seen).toEqual([true, false]);
    } finally {
      if (original) Object.defineProperty(document, "visibilityState", original);
      else delete (document as { visibilityState?: string }).visibilityState;
      unsubscribe();
    }
  });

  it("reports true during panel drags and waits for settle before releasing", () => {
    const rafCallbacks: FrameRequestCallback[] = [];
    const origRaf = window.requestAnimationFrame;
    const origCancel = window.cancelAnimationFrame;
    window.requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });
    window.cancelAnimationFrame = vi.fn();
    const seen: boolean[] = [];
    const unsubscribe = subscribeMovementActive((active) => seen.push(active));
    try {
      setPanelDragActive(true, "vertical");
      expect(isLayoutResizeActive()).toBe(true);
      expect(isMovementActive()).toBe(true);
      expect(seen).toEqual([true]);

      setPanelDragActive(false, "vertical");
      expect(isLayoutResizeActive()).toBe(false);
      expect(isMovementActive()).toBe(false);
      while (rafCallbacks.length > 0) rafCallbacks.shift()!(0);
      expect(seen).toEqual([true, false]);
    } finally {
      window.requestAnimationFrame = origRaf;
      window.cancelAnimationFrame = origCancel;
      unsubscribe();
    }
  });
});
