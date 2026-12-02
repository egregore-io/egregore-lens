// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import { resetRailShellForTests, setRailShellNarrowForTests } from "@/stores/workbench/railShell";
import { createDefaultLayout, createIdFactory, openSurface } from "@/ui/workbench/protocol";
import { TiledLayout } from "../TiledLayout";

// X-001: a narrow window must collapse the rails instead of clipping them.
// The right rail steps aside while narrow and only comes back (as an overlay)
// when something new is opened into it; the saved layout is never changed.

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  resetRailShellForTests();
});
afterEach(() => {
  cleanup();
  resetRailShellForTests();
  vi.unstubAllGlobals();
});

function mount() {
  const ids = createIdFactory();
  const logs = openSurface(createDefaultLayout(ids), {
    kind: "logs", title: "Logs A", regionAffinity: "right", placement: "tab",
  }, ids);
  let layout!: ReturnType<typeof useLayoutPort>;
  function Workbench() {
    layout = useLayoutPort();
    return <TiledLayout port={layout} renderSurface={(surface) => <div>{surface.title}</div>} />;
  }
  const view = render(
    <LensRuntimeProvider runtime={createTestRuntime()}>
      <WorkbenchEngineProvider>
        <LayoutStoreProvider ephemeral initialLayout={logs.state}>
          <Workbench />
        </LayoutStoreProvider>
      </WorkbenchEngineProvider>
    </LensRuntimeProvider>,
  );
  return {
    view,
    get layout() { return layout; },
    side: () => view.container.querySelector<HTMLElement>(".lens-tiled-side"),
  };
}

it("shows the right rail in flow when the window is wide", () => {
  const { side } = mount();
  expect(side()).not.toBeNull();
  expect(side()?.dataset.narrowOverlay).toBeUndefined();
});

it("steps the right rail aside when the window turns narrow, and restores it after", () => {
  const harness = mount();
  act(() => setRailShellNarrowForTests(true));
  expect(harness.side()).toBeNull();
  expect(harness.layout.state.regions.right.mode).toBe("open");
  act(() => setRailShellNarrowForTests(false));
  expect(harness.side()).not.toBeNull();
  expect(harness.side()?.dataset.narrowOverlay).toBeUndefined();
});

it("brings the right rail back as an overlay when a pane is opened into it while narrow", () => {
  const harness = mount();
  act(() => setRailShellNarrowForTests(true));
  expect(harness.side()).toBeNull();
  act(() => {
    harness.layout.openSurface({ kind: "terminal", title: "Terminal B", regionAffinity: "right", placement: "tab" });
  });
  expect(harness.side()?.dataset.narrowOverlay).toBe("true");

  // Esc puts it aside again without closing the region.
  act(() => { fireEvent.keyDown(window, { key: "Escape" }); });
  expect(harness.side()).toBeNull();
  expect(harness.layout.state.regions.right.mode).toBe("open");
});

it("dismisses the right overlay on a press outside it", () => {
  const harness = mount();
  act(() => setRailShellNarrowForTests(true));
  act(() => {
    harness.layout.openSurface({ kind: "terminal", title: "Terminal B", regionAffinity: "right", placement: "tab" });
  });
  const overlay = harness.side();
  expect(overlay?.dataset.narrowOverlay).toBe("true");
  act(() => { fireEvent.pointerDown(overlay!); });
  expect(harness.side()?.dataset.narrowOverlay).toBe("true");
  act(() => { fireEvent.pointerDown(document.body); });
  expect(harness.side()).toBeNull();
});

it("widens the right rail while two of its panes sit side by side, and only then", () => {
  const harness = mount();
  const sideFlex = () => harness.side()?.style.flex ?? "";
  const base = sideFlex();
  const right = harness.layout.state.regions.right;
  expect(base).toBe(`0 0 ${right.size * 100}%`);
  act(() => {
    harness.layout.splitSurface(right.activeSurfaceId!, "row", { kind: "terminal", title: "Terminal B", regionAffinity: "right" });
  });
  expect(harness.side()?.dataset.railPair).toBe("row");
  expect(sideFlex()).toBe(`0 0 ${Math.min(right.size * 1.75, 0.58) * 100}%`);
  // The saved size is unchanged.
  expect(harness.layout.state.regions.right.size).toBe(right.size);
});

it("does not widen the right rail for panes stacked one above the other", () => {
  const harness = mount();
  const right = harness.layout.state.regions.right;
  act(() => {
    harness.layout.splitSurface(right.activeSurfaceId!, "column", { kind: "terminal", title: "Terminal B", regionAffinity: "right" });
  });
  expect(harness.side()?.dataset.railPair).toBeUndefined();
  expect(harness.side()?.style.flex).toBe(`0 0 ${right.size * 100}%`);
});
