// @vitest-environment jsdom
// T-648: Verify layout drag/resize perf invariants (GPU translate3d drag with
// pointerup commit, focusFloatingSurface no-op guard, panelDragSignals).
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { useState } from "react";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LayoutPort } from "@/ports";
import { buildChromeContract } from "@/ui/workbench/contracts";
import {
  createDefaultLayout,
  createIdFactory,
  floatSurface,
  focusFloatingSurface,
  openSurface,
  type WorkbenchLayoutState,
} from "@/ui/workbench/protocol";
import {
  isAnySurfaceDragActive,
  isPanelDragActive,
  setFloatingDragActive,
  setPanelDragActive,
  subscribePanelDragActive,
} from "@/ui/workbench/routing/panelDragSignals";
import { FloatingSurfaceLayer } from "./FloatingSurfaceLayer";
import { SplitHandle } from "./SplitHandle";

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  cleanup();
  // Ensure drag flags reset cleanly between tests.
  while (isPanelDragActive()) setPanelDragActive(false, "vertical");
  setFloatingDragActive(false);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function mockPort(
  state: WorkbenchLayoutState,
  overrides: Partial<LayoutPort> = {},
): LayoutPort {
  const noop = () => {};
  return {
    state,
    focusSurface: vi.fn(),
    restoreLayout: noop,
    openSurface: () => "",
    updateSurfaceParams: noop,
    convertSurface: () => "",
    replaceRegionSurface: () => "",
    splitSurface: vi.fn(() => ""),
    closeSurface: vi.fn(),
    moveSurface: vi.fn(),
    resizeSplit: noop,
    maximizeSurface: vi.fn(),
    restoreMaximizedSurface: noop,
    floatSurface: vi.fn(),
    dockFloatingSurface: vi.fn(),
    moveFloatingOverlay: vi.fn(),
    focusFloatingSurface: vi.fn(),
    closeFloatingSurface: vi.fn(),
    toggleRegion: noop,
    restoreRegion: noop,
    resizeRegion: noop,
    closeRegion: noop,
    openTakeover: noop,
    closeTakeover: noop,
    openNativeSurfaceWindow: vi.fn(async () => {}),
    ...overrides,
  } as unknown as LayoutPort;
}

describe("T-648 drag/resize/floating-chat perf invariants", () => {
  it("focusFloatingSurface is a referential no-op when the overlay is already topmost and active", () => {
    const ids = createIdFactory();
    let state = createDefaultLayout(ids);
    const opened = openSurface(
      state,
      { kind: "files", title: "Files", regionAffinity: "right", placement: "tab" },
      ids,
    );
    state = floatSurface(opened.state, opened.surfaceId, ids, {
      x: 120,
      y: 100,
      width: 480,
      height: 360,
    });
    const overlayId = state.floating[0]!.id;
    const focusedOnce = focusFloatingSurface(state, overlayId);
    const focusedTwice = focusFloatingSurface(focusedOnce, overlayId);
    expect(focusedTwice).toBe(focusedOnce);
  });

  it("FloatingSurfaceLayer drags via rAF transform and commits moveFloatingOverlay only once on pointerup", () => {
    let scheduledFrame: FrameRequestCallback | null = null;
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      scheduledFrame = cb;
      return 42;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {
      scheduledFrame = null;
    });

    const ids = createIdFactory();
    let state = createDefaultLayout(ids);
    const opened = openSurface(
      state,
      { kind: "files", title: "Files", regionAffinity: "right", placement: "tab" },
      ids,
    );
    state = floatSurface(opened.state, opened.surfaceId, ids, {
      x: 120,
      y: 100,
      width: 480,
      height: 360,
    });
    const overlay = state.floating[0]!;
    const moveFloatingOverlay = vi.fn();
    const port = mockPort(state, { moveFloatingOverlay });
    const chrome = buildChromeContract({ layout: state });

    const { container } = render(
      <FloatingSurfaceLayer
        chrome={chrome}
        port={port}
        renderSurface={() => <div data-testid="float-body">Body</div>}
      />,
    );

    const frameEl = container.querySelector<HTMLElement>(
      `[data-floating-overlay="${overlay.id}"]`,
    )!;
    const barEl = frameEl.querySelector<HTMLElement>(".lens-floating-surface-bar")!;
    barEl.setPointerCapture = vi.fn();
    barEl.hasPointerCapture = vi.fn(() => true);
    barEl.releasePointerCapture = vi.fn();

    moveFloatingOverlay.mockClear();
    fireEvent.pointerDown(barEl, { button: 0, pointerId: 1, clientX: 200, clientY: 140 });
    expect(document.documentElement.dataset.lensFloatingDragActive).toBe("true");
    expect(isAnySurfaceDragActive()).toBe(true);

    // Rapid pointermoves must NOT call moveFloatingOverlay (no per-pixel LayoutPort re-render).
    fireEvent.pointerMove(barEl, { pointerId: 1, clientX: 240, clientY: 160 });
    fireEvent.pointerMove(barEl, { pointerId: 1, clientX: 280, clientY: 190 });
    expect(moveFloatingOverlay).not.toHaveBeenCalled();

    // Flushing rAF applies GPU translate3d directly on DOM.
    act(() => {
      scheduledFrame?.(16);
    });
    expect(frameEl.style.transform).toBe("translate3d(80px, 50px, 0)");
    expect(moveFloatingOverlay).not.toHaveBeenCalled();

    // Pointerup clears transform + drag flag and commits bounds ONCE.
    fireEvent.pointerUp(barEl, { pointerId: 1, clientX: 280, clientY: 190 });
    expect(frameEl.style.transform).toBe("");
    expect(document.documentElement.dataset.lensFloatingDragActive).toBeUndefined();
    expect(moveFloatingOverlay).toHaveBeenCalledTimes(1);
    expect(moveFloatingOverlay).toHaveBeenCalledWith(overlay.id, {
      ...overlay.bounds,
      x: 200,
      y: 150,
    });
  });

  it("titlebar pointerdown raises a background FloatingWindow while topmost drag stays zero-churn mid-drag", () => {
    vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => 1);
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});

    const ids = createIdFactory();
    let initialState = createDefaultLayout(ids);
    const first = openSurface(
      initialState,
      { kind: "files", title: "Files", regionAffinity: "right", placement: "tab" },
      ids,
    );
    initialState = floatSurface(first.state, first.surfaceId, ids, {
      x: 80,
      y: 80,
      width: 400,
      height: 300,
    });
    const second = openSurface(
      initialState,
      { kind: "terminal", title: "Terminal", regionAffinity: "right", placement: "tab" },
      ids,
    );
    initialState = floatSurface(second.state, second.surfaceId, ids, {
      x: 160,
      y: 120,
      width: 400,
      height: 300,
    });

    const bgOverlayId = initialState.floating[0]!.id;
    const fgOverlayId = initialState.floating[1]!.id;
    expect(initialState.floating[0]!.zIndex).toBeLessThan(initialState.floating[1]!.zIndex);

    const focusSpy = vi.fn();
    const moveSpy = vi.fn();
    let renderCount = 0;
    let surfaceRenderCount = 0;
    let latestLayout = initialState;

    function Harness() {
      const [layout, setLayout] = useState(initialState);
      latestLayout = layout;
      renderCount += 1;
      const port = mockPort(layout, {
        focusFloatingSurface: (overlayId: string) => {
          focusSpy(overlayId);
          const next = focusFloatingSurface(latestLayout, overlayId);
          if (next !== latestLayout) {
            latestLayout = next;
            setLayout(next);
          }
        },
        moveFloatingOverlay: moveSpy,
      });
      const chrome = buildChromeContract({ layout });
      return (
        <FloatingSurfaceLayer
          chrome={chrome}
          port={port}
          renderSurface={(surface) => {
            surfaceRenderCount += 1;
            return <div>{surface.title}</div>;
          }}
        />
      );
    }

    const { container } = render(<Harness />);
    expect(renderCount).toBe(1);
    expect(surfaceRenderCount).toBe(2);

    const bgFrame = container.querySelector<HTMLElement>(
      `[data-floating-overlay="${bgOverlayId}"]`,
    )!;
    const fgFrame = container.querySelector<HTMLElement>(
      `[data-floating-overlay="${fgOverlayId}"]`,
    )!;
    const bgBar = bgFrame.querySelector<HTMLElement>(".lens-floating-surface-bar")!;
    bgBar.setPointerCapture = vi.fn();
    bgBar.hasPointerCapture = vi.fn(() => true);
    bgBar.releasePointerCapture = vi.fn();

    // Grabbing the background window's titlebar via pointerdown raises it
    // without needing compatibility mousedown (which preventDefault suppresses).
    fireEvent.pointerDown(bgBar, { button: 0, pointerId: 1, clientX: 120, clientY: 100 });
    expect(focusSpy).toHaveBeenCalledWith(bgOverlayId);
    expect(renderCount).toBe(2);
    expect(Number(bgFrame.style.zIndex)).toBeGreaterThan(Number(fgFrame.style.zIndex));

    fireEvent.pointerUp(bgBar, { pointerId: 1, clientX: 120, clientY: 100 });
    expect(renderCount).toBe(2);

    // Dragging the now-topmost focused window via pointerdown + pointermove
    // must be a referential no-op in focusFloatingSurface with zero React
    // re-renders and zero moveFloatingOverlay calls mid-drag.
    focusSpy.mockClear();
    const layoutBeforeTopmostDrag = latestLayout;
    const rendersBeforeTopmostDrag = renderCount;
    const surfaceRendersBeforeTopmostDrag = surfaceRenderCount;
    fireEvent.pointerDown(bgBar, { button: 0, pointerId: 2, clientX: 120, clientY: 100 });
    expect(focusSpy).toHaveBeenCalledWith(bgOverlayId);
    expect(focusFloatingSurface(layoutBeforeTopmostDrag, bgOverlayId)).toBe(
      layoutBeforeTopmostDrag,
    );
    fireEvent.pointerMove(bgBar, { pointerId: 2, clientX: 170, clientY: 140 });
    fireEvent.pointerMove(bgBar, { pointerId: 2, clientX: 210, clientY: 170 });
    expect(renderCount).toBe(rendersBeforeTopmostDrag);
    expect(surfaceRenderCount).toBe(surfaceRendersBeforeTopmostDrag);
    expect(moveSpy).not.toHaveBeenCalled();

    fireEvent.pointerUp(bgBar, { pointerId: 2, clientX: 210, clientY: 170 });
    expect(moveSpy).toHaveBeenCalledTimes(1);
  });

  it("panelDragSignals notifies subscribers cleanly on drag start and end", () => {
    const events: boolean[] = [];
    const unsub = subscribePanelDragActive((active) => events.push(active));
    setPanelDragActive(true, "vertical");
    expect(isPanelDragActive()).toBe(true);
    setPanelDragActive(false, "vertical");
    expect(isPanelDragActive()).toBe(false);
    expect(events).toEqual([true, false]);
    unsub();
  });

  describe("SplitHandle P2 #1 capture loss, cancel, blur, pointerId filtering, and release coords", () => {
    function renderSplitHandleHarness(onResizeRatio = vi.fn()) {
      const utils = render(
        <div data-testid="split-container" style={{ width: "1000px", height: "400px" }}>
          <div data-testid="prev-pane" style={{ flex: "0.4 1 0%" }} />
          <SplitHandle axis="row" onResizeRatio={onResizeRatio} />
          <div data-testid="next-pane" style={{ flex: "0.6 1 0%" }} />
        </div>,
      );
      const container = utils.getByTestId("split-container");
      const prevPane = utils.getByTestId("prev-pane");
      const nextPane = utils.getByTestId("next-pane");
      const handle = utils.getByRole("separator");
      vi.spyOn(container, "getBoundingClientRect").mockReturnValue({
        left: 0,
        top: 0,
        width: 1000,
        height: 400,
        right: 1000,
        bottom: 400,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      });
      let capturedPointerId: number | null = null;
      handle.setPointerCapture = vi.fn((id: number) => {
        capturedPointerId = id;
      });
      handle.hasPointerCapture = vi.fn((id: number) => capturedPointerId === id);
      handle.releasePointerCapture = vi.fn((id: number) => {
        if (capturedPointerId === id) capturedPointerId = null;
      });
      return { ...utils, container, prevPane, nextPane, handle, onResizeRatio };
    }

    it("lostpointercapture clears drag shield, restores pre-drag inline flex, and does not commit", () => {
      let scheduledFrame: FrameRequestCallback | null = null;
      vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
        scheduledFrame = cb;
        return 11;
      });
      vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {
        scheduledFrame = null;
      });

      const onResizeRatio = vi.fn();
      const { prevPane, nextPane, handle } = renderSplitHandleHarness(onResizeRatio);

      fireEvent.pointerDown(handle, { button: 0, pointerId: 1, clientX: 400, clientY: 100 });
      expect(isPanelDragActive()).toBe(true);
      expect(document.documentElement.dataset.lensPanelDragActive).toBe("true");
      expect(document.body.dataset.lensPanelDragging).toBe("vertical");

      fireEvent.pointerMove(window, { pointerId: 1, buttons: 1, clientX: 750, clientY: 100 });
      act(() => {
        scheduledFrame?.(16);
      });
      expect(prevPane.style.flex).toBe("0.75 1 0%");
      expect(nextPane.style.flex).toBe("0.25 1 0%");

      fireEvent(handle, new Event("lostpointercapture", { bubbles: true }));

      expect(isPanelDragActive()).toBe(false);
      expect(document.documentElement.dataset.lensPanelDragActive).toBeUndefined();
      expect(document.body.dataset.lensPanelDragging).toBeUndefined();
      expect(prevPane.style.flex).toBe("0.4 1 0%");
      expect(nextPane.style.flex).toBe("0.6 1 0%");
      expect(onResizeRatio).not.toHaveBeenCalled();
    });

    it("window blur and pointercancel clear drag shield cleanly and restore pre-drag pane sizing", () => {
      vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
        cb(16);
        return 12;
      });
      vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});

      const onResizeRatio = vi.fn();
      const { prevPane, nextPane, handle } = renderSplitHandleHarness(onResizeRatio);

      // Cancel via window blur
      fireEvent.pointerDown(handle, { button: 0, pointerId: 1, clientX: 400, clientY: 100 });
      fireEvent.pointerMove(window, { pointerId: 1, buttons: 1, clientX: 600, clientY: 100 });
      expect(prevPane.style.flex).toBe("0.6 1 0%");
      fireEvent.blur(window);
      expect(isPanelDragActive()).toBe(false);
      expect(document.documentElement.dataset.lensPanelDragActive).toBeUndefined();
      expect(document.body.dataset.lensPanelDragging).toBeUndefined();
      expect(prevPane.style.flex).toBe("0.4 1 0%");
      expect(nextPane.style.flex).toBe("0.6 1 0%");
      expect(onResizeRatio).not.toHaveBeenCalled();

      // Cancel via pointercancel
      fireEvent.pointerDown(handle, { button: 0, pointerId: 2, clientX: 400, clientY: 100 });
      fireEvent.pointerMove(window, { pointerId: 2, buttons: 1, clientX: 800, clientY: 100 });
      expect(prevPane.style.flex).toBe("0.8 1 0%");
      fireEvent.pointerCancel(window, { pointerId: 2 });
      expect(isPanelDragActive()).toBe(false);
      expect(document.documentElement.dataset.lensPanelDragActive).toBeUndefined();
      expect(document.body.dataset.lensPanelDragging).toBeUndefined();
      expect(prevPane.style.flex).toBe("0.4 1 0%");
      expect(nextPane.style.flex).toBe("0.6 1 0%");
      expect(onResizeRatio).not.toHaveBeenCalled();
    });

    it("pointerup commits actual release coordinate and ignores unrelated pointerIds mid-drag", () => {
      vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => 13);
      vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});

      const onResizeRatio = vi.fn();
      const { prevPane, nextPane, handle } = renderSplitHandleHarness(onResizeRatio);

      fireEvent.pointerDown(handle, { button: 0, pointerId: 1, clientX: 400, clientY: 100 });
      fireEvent.pointerMove(window, { pointerId: 1, buttons: 1, clientX: 500, clientY: 100 });

      // Unrelated pointerId=99 must NOT move, cancel, or release active pointerId=1 drag.
      fireEvent.pointerMove(window, { pointerId: 99, buttons: 1, clientX: 900, clientY: 100 });
      fireEvent.pointerUp(window, { pointerId: 99, clientX: 900, clientY: 100 });
      fireEvent.pointerCancel(window, { pointerId: 99 });
      expect(isPanelDragActive()).toBe(true);
      expect(onResizeRatio).not.toHaveBeenCalled();

      // Actual pointerup at a DIFFERENT coordinate (750) than last pointermove (500)
      fireEvent.pointerUp(window, { pointerId: 1, clientX: 750, clientY: 100 });
      expect(isPanelDragActive()).toBe(false);
      expect(document.documentElement.dataset.lensPanelDragActive).toBeUndefined();
      expect(prevPane.style.flex).toBe("0.75 1 0%");
      expect(nextPane.style.flex).toBe("0.25 1 0%");
      expect(onResizeRatio).toHaveBeenCalledTimes(1);
      expect(onResizeRatio).toHaveBeenCalledWith(0.75);
    });
  });

  describe("FloatingSurfaceLayer P2 #2 viewport-shrink, release coords, and cancel", () => {
    function setupFloatingHarness(initialBounds = { x: 800, y: 100, width: 320, height: 240 }) {
      const ids = createIdFactory();
      let state = createDefaultLayout(ids);
      const opened = openSurface(
        state,
        { kind: "files", title: "Files", regionAffinity: "right", placement: "tab" },
        ids,
      );
      state = floatSurface(opened.state, opened.surfaceId, ids, initialBounds);
      const overlay = state.floating[0]!;
      const moveFloatingOverlay = vi.fn();
      const port = mockPort(state, { moveFloatingOverlay });
      const chrome = buildChromeContract({ layout: state });
      return { state, overlay, moveFloatingOverlay, port, chrome };
    }

    it("clamps release to shrunk current viewport (1200 -> 700) and commits actual pointerup coords", () => {
      vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => 21);
      vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
      vi.spyOn(window, "innerWidth", "get").mockReturnValue(1200);
      vi.spyOn(window, "innerHeight", "get").mockReturnValue(800);

      const innerWidthSpy = vi.spyOn(window, "innerWidth", "get").mockReturnValue(1200);
      const { overlay, moveFloatingOverlay, port, chrome } = setupFloatingHarness({
        x: 800,
        y: 100,
        width: 320,
        height: 240,
      });

      const { container } = render(
        <FloatingSurfaceLayer
          chrome={chrome}
          port={port}
          renderSurface={() => <div>Body</div>}
        />,
      );
      const frameEl = container.querySelector<HTMLElement>(
        `[data-floating-overlay="${overlay.id}"]`,
      )!;
      const barEl = frameEl.querySelector<HTMLElement>(".lens-floating-surface-bar")!;
      barEl.setPointerCapture = vi.fn();
      barEl.hasPointerCapture = vi.fn(() => true);
      barEl.releasePointerCapture = vi.fn();

      moveFloatingOverlay.mockClear();
      fireEvent.pointerDown(barEl, { button: 0, pointerId: 1, clientX: 820, clientY: 120 });
      fireEvent.pointerMove(barEl, { pointerId: 1, clientX: 900, clientY: 130 });

      // Shrink viewport mid-drag from 1200px to 700px, then release at clientX=1020
      // (which would be x=1000 under stale 1200px viewport, but must clamp to 700-80=620).
      innerWidthSpy.mockReturnValue(700);
      fireEvent.pointerUp(barEl, { pointerId: 1, clientX: 1020, clientY: 160 });

      expect(moveFloatingOverlay).toHaveBeenCalledTimes(1);
      expect(moveFloatingOverlay).toHaveBeenCalledWith(overlay.id, {
        ...overlay.bounds,
        x: 620,
        y: 140,
      });
    });

    it("pointerup at a different coordinate than last pointermove commits the pointerup coordinate", () => {
      vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => 22);
      vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
      vi.spyOn(window, "innerWidth", "get").mockReturnValue(1200);
      vi.spyOn(window, "innerHeight", "get").mockReturnValue(800);

      const { overlay, moveFloatingOverlay, port, chrome } = setupFloatingHarness({
        x: 120,
        y: 100,
        width: 320,
        height: 240,
      });

      const { container } = render(
        <FloatingSurfaceLayer
          chrome={chrome}
          port={port}
          renderSurface={() => <div>Body</div>}
        />,
      );
      const frameEl = container.querySelector<HTMLElement>(
        `[data-floating-overlay="${overlay.id}"]`,
      )!;
      const barEl = frameEl.querySelector<HTMLElement>(".lens-floating-surface-bar")!;
      barEl.setPointerCapture = vi.fn();
      barEl.hasPointerCapture = vi.fn(() => true);
      barEl.releasePointerCapture = vi.fn();

      moveFloatingOverlay.mockClear();
      fireEvent.pointerDown(barEl, { button: 0, pointerId: 1, clientX: 200, clientY: 140 });
      fireEvent.pointerMove(barEl, { pointerId: 1, clientX: 240, clientY: 160 });
      // Release jumps to (310, 210) -> delta (+110, +70) -> (230, 170)
      fireEvent.pointerUp(barEl, { pointerId: 1, clientX: 310, clientY: 210 });

      expect(moveFloatingOverlay).toHaveBeenCalledTimes(1);
      expect(moveFloatingOverlay).toHaveBeenCalledWith(overlay.id, {
        ...overlay.bounds,
        x: 230,
        y: 170,
      });
    });

    it("lostpointercapture, window blur, and overlay state change cancel drag cleanly without committing", () => {
      let scheduledFrame: FrameRequestCallback | null = null;
      vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
        scheduledFrame = cb;
        return 23;
      });
      vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {
        scheduledFrame = null;
      });
      vi.spyOn(window, "innerWidth", "get").mockReturnValue(1200);
      vi.spyOn(window, "innerHeight", "get").mockReturnValue(800);

      const { state, overlay, moveFloatingOverlay, port, chrome } = setupFloatingHarness({
        x: 120,
        y: 100,
        width: 320,
        height: 240,
      });

      const { container, rerender } = render(
        <FloatingSurfaceLayer
          chrome={chrome}
          port={port}
          renderSurface={() => <div>Body</div>}
        />,
      );
      const frameEl = container.querySelector<HTMLElement>(
        `[data-floating-overlay="${overlay.id}"]`,
      )!;
      const barEl = frameEl.querySelector<HTMLElement>(".lens-floating-surface-bar")!;
      barEl.setPointerCapture = vi.fn();
      barEl.hasPointerCapture = vi.fn(() => true);
      barEl.releasePointerCapture = vi.fn();

      moveFloatingOverlay.mockClear();

      // 1. lostpointercapture cancels without commit
      fireEvent.pointerDown(barEl, { button: 0, pointerId: 1, clientX: 200, clientY: 140 });
      fireEvent.pointerMove(barEl, { pointerId: 1, clientX: 300, clientY: 200 });
      act(() => {
        scheduledFrame?.(16);
      });
      expect(frameEl.style.transform).toBe("translate3d(100px, 60px, 0)");
      expect(document.documentElement.dataset.lensFloatingDragActive).toBe("true");

      fireEvent.lostPointerCapture(barEl, { pointerId: 1 });
      expect(frameEl.style.transform).toBe("");
      expect(document.documentElement.dataset.lensFloatingDragActive).toBeUndefined();
      expect(moveFloatingOverlay).not.toHaveBeenCalled();

      // 2. window blur cancels without commit
      fireEvent.pointerDown(barEl, { button: 0, pointerId: 2, clientX: 200, clientY: 140 });
      fireEvent.pointerMove(barEl, { pointerId: 2, clientX: 260, clientY: 180 });
      act(() => {
        scheduledFrame?.(16);
      });
      expect(frameEl.style.transform).toBe("translate3d(60px, 40px, 0)");
      fireEvent.blur(window);
      expect(frameEl.style.transform).toBe("");
      expect(document.documentElement.dataset.lensFloatingDragActive).toBeUndefined();
      expect(moveFloatingOverlay).not.toHaveBeenCalled();

      // 3. overlay.state changing away from "normal" cancels without commit
      fireEvent.pointerDown(barEl, { button: 0, pointerId: 3, clientX: 200, clientY: 140 });
      fireEvent.pointerMove(barEl, { pointerId: 3, clientX: 280, clientY: 190 });
      act(() => {
        scheduledFrame?.(16);
      });
      expect(frameEl.style.transform).toBe("translate3d(80px, 50px, 0)");

      const maximizedState: WorkbenchLayoutState = {
        ...state,
        floating: [{ ...overlay, state: "maximized" }],
      };
      rerender(
        <FloatingSurfaceLayer
          chrome={chrome}
          port={mockPort(maximizedState, { moveFloatingOverlay })}
          renderSurface={() => <div>Body</div>}
        />,
      );
      expect(frameEl.style.transform).toBe("");
      expect(document.documentElement.dataset.lensFloatingDragActive).toBeUndefined();
      expect(moveFloatingOverlay).not.toHaveBeenCalled();
    });
  });

  describe("CSS cascade P2 #3 backdrop-filter drag override in @layer lens-features", () => {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");

    it("places drag-active backdrop-filter: none inside @layer lens-features after blur rules (not in patterns.css)", () => {
      const layerOrderCss = readFileSync(resolve(repoRoot, "src/app/layer-order.css"), "utf8");
      const patternsCss = readFileSync(resolve(repoRoot, "src/ui/design/patterns/patterns.css"), "utf8");
      const composerCss = readFileSync(
        resolve(repoRoot, "src/ui/features/chat/composer/composer.css"),
        "utf8",
      );
      const chatShellCss = readFileSync(
        resolve(repoRoot, "src/ui/features/chat/chat-shell.css"),
        "utf8",
      );

      // Verify layer order places lens-features after base & components
      const layerDecl = layerOrderCss.match(/^@layer\s+([^;]+);/m)?.[1] ?? "";
      const layers = layerDecl.split(",").map((entry) => entry.trim());
      expect(layers.indexOf("lens-features")).toBeGreaterThan(layers.indexOf("base"));
      expect(layers.indexOf("lens-features")).toBeGreaterThan(layers.indexOf("components"));

      // patterns.css must keep webview/iframe pointer-events shield and NOT contain backdrop-filter: none
      expect(patternsCss).toContain("pointer-events: none;");
      expect(patternsCss).not.toContain("backdrop-filter: none");

      // composer.css must place drag-active backdrop-filter: none inside @layer lens-features AFTER base blur
      const composerLayerStart = composerCss.indexOf("@layer lens-features");
      const composerBaseBlur = composerCss.indexOf("backdrop-filter: blur(24px)");
      const composerOverride = composerCss.indexOf(
        'html[data-lens-panel-drag-active="true"] .lens-composer-auxbar',
      );
      expect(composerLayerStart).toBeGreaterThan(-1);
      expect(composerBaseBlur).toBeGreaterThan(composerLayerStart);
      expect(composerOverride).toBeGreaterThan(composerBaseBlur);
      expect(composerCss.slice(composerOverride)).toContain("backdrop-filter: none;");

      // chat-shell.css must place drag-active backdrop-filter: none inside @layer lens-features AFTER .lens-floating-chat-window
      const chatShellLayerStart = chatShellCss.indexOf("@layer lens-features");
      const chatShellLayerEnd = chatShellCss.indexOf("\n}\n\n\n.lens-aux-lane-surface");
      const chatShellWindowRule = chatShellCss.indexOf(".lens-floating-chat-window {");
      const chatShellOverride = chatShellCss.indexOf(
        'html[data-lens-panel-drag-active="true"] .lens-floating-chat-window',
      );
      expect(chatShellLayerStart).toBeGreaterThan(-1);
      expect(chatShellWindowRule).toBeGreaterThan(chatShellLayerStart);
      expect(chatShellOverride).toBeGreaterThan(chatShellWindowRule);
      expect(chatShellOverride).toBeLessThan(chatShellLayerEnd);
      expect(chatShellCss.slice(chatShellOverride, chatShellLayerEnd)).toContain(
        "backdrop-filter: none;",
      );
    });

    it("computed backdrop-filter drops to none during active drag and restores after drag ends", () => {
      const layerOrderCss = readFileSync(resolve(repoRoot, "src/app/layer-order.css"), "utf8");
      const chatCss = readFileSync(resolve(repoRoot, "src/app/styles/chat.css"), "utf8");
      const patternsCss = readFileSync(resolve(repoRoot, "src/ui/design/patterns/patterns.css"), "utf8");
      const composerCss = readFileSync(
        resolve(repoRoot, "src/ui/features/chat/composer/composer.css"),
        "utf8",
      );
      const chatShellCss = readFileSync(
        resolve(repoRoot, "src/ui/features/chat/chat-shell.css"),
        "utf8",
      );

      // Parse real project CSS via CSSOM, verify layer rules, and flatten in the
      // exact @layer precedence order declared in layer-order.css so jsdom's
      // getComputedStyle evaluates cross-layer cascade accurately.
      const parseEl = document.createElement("style");
      parseEl.textContent = `
        ${layerOrderCss}
        ${chatCss}
        ${patternsCss}
        @layer base {
          .lens-floating-chat-window {
            backdrop-filter: blur(12px);
          }
        }
        ${composerCss}
        ${chatShellCss}
      `;
      document.head.appendChild(parseEl);

      const layerDecl = layerOrderCss.match(/^@layer\s+([^;]+);/m)?.[1] ?? "";
      const layerOrder = layerDecl.split(",").map((entry) => entry.trim());
      const byLayer = new Map<string, string[]>();
      const unlayered: string[] = [];
      const sheet = parseEl.sheet;
      expect(sheet).not.toBeNull();
      for (const rule of Array.from(sheet!.cssRules)) {
        const layerRule = rule as CSSRule & { name?: string; cssRules?: CSSRuleList };
        if (typeof layerRule.name === "string" && layerRule.cssRules) {
          const inner = Array.from(layerRule.cssRules)
            .map((child) => child.cssText)
            .join("\n");
          const bucket = byLayer.get(layerRule.name) ?? [];
          bucket.push(inner);
          byLayer.set(layerRule.name, bucket);
        } else if (!rule.cssText.startsWith("@layer")) {
          unlayered.push(rule.cssText);
        }
      }
      parseEl.remove();

      const flattenedCss = [
        ...layerOrder.flatMap((name) => byLayer.get(name) ?? []),
        ...unlayered,
      ].join("\n");

      const styleEl = document.createElement("style");
      styleEl.textContent = flattenedCss;
      document.head.appendChild(styleEl);

      const auxbar = document.createElement("div");
      auxbar.className = "lens-composer-auxbar";
      const floatingComposer = document.createElement("div");
      floatingComposer.className = "lens-floating-composer";
      const dockedComposer = document.createElement("div");
      dockedComposer.className = "lens-docked-composer";
      const floatingChat = document.createElement("div");
      floatingChat.className = "lens-floating-chat-window";
      document.body.append(auxbar, floatingComposer, dockedComposer, floatingChat);

      try {
        expect(getComputedStyle(auxbar).backdropFilter).toBe("blur(24px)");
        expect(getComputedStyle(floatingComposer).backdropFilter).toBe("blur(16px)");
        expect(getComputedStyle(dockedComposer).backdropFilter).toBe("blur(16px)");
        expect(getComputedStyle(floatingChat).backdropFilter).toBe("blur(12px)");

        // Start panel drag -> all drop backdrop-filter to none
        setPanelDragActive(true, "vertical");
        expect(getComputedStyle(auxbar).backdropFilter).toBe("none");
        expect(getComputedStyle(floatingComposer).backdropFilter).toBe("none");
        expect(getComputedStyle(dockedComposer).backdropFilter).toBe("none");
        expect(getComputedStyle(floatingChat).backdropFilter).toBe("none");

        // End panel drag -> restores original blur
        setPanelDragActive(false, "vertical");
        expect(getComputedStyle(auxbar).backdropFilter).toBe("blur(24px)");
        expect(getComputedStyle(floatingComposer).backdropFilter).toBe("blur(16px)");
        expect(getComputedStyle(dockedComposer).backdropFilter).toBe("blur(16px)");
        expect(getComputedStyle(floatingChat).backdropFilter).toBe("blur(12px)");

        // Start floating drag -> all drop backdrop-filter to none
        setFloatingDragActive(true);
        expect(getComputedStyle(auxbar).backdropFilter).toBe("none");
        expect(getComputedStyle(floatingComposer).backdropFilter).toBe("none");
        expect(getComputedStyle(dockedComposer).backdropFilter).toBe("none");
        expect(getComputedStyle(floatingChat).backdropFilter).toBe("none");

        // End floating drag -> restores original blur
        setFloatingDragActive(false);
        expect(getComputedStyle(auxbar).backdropFilter).toBe("blur(24px)");
        expect(getComputedStyle(floatingComposer).backdropFilter).toBe("blur(16px)");
        expect(getComputedStyle(dockedComposer).backdropFilter).toBe("blur(16px)");
        expect(getComputedStyle(floatingChat).backdropFilter).toBe("blur(12px)");
      } finally {
        styleEl.remove();
        auxbar.remove();
        floatingComposer.remove();
        dockedComposer.remove();
        floatingChat.remove();
      }
    });
  });
});
