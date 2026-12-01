// @vitest-environment jsdom
// T-648: Verify layout drag/resize perf invariants (GPU translate3d drag with
// pointerup commit, focusFloatingSurface no-op guard, panelDragSignals).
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
});
