// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import {
  resetSurfaceHeadersForTest,
  useSurfaceHeader,
  type SurfaceHeaderDeclaration,
} from "@/ui/workbench/frame/surfaceHeader";
import {
  adoptTab,
  createDefaultLayout,
  createIdFactory,
  findSurfaceRegion,
  openSurface,
  resizeRegion,
  type SurfaceOpenInput,
} from "@/ui/workbench/protocol";
import { tabTransferFor } from "@/ui/workbench/windows/tabTransfer";
import { TiledLayout } from "../TiledLayout";

const HALF_RAIL: SurfaceHeaderDeclaration = { preferredRailShare: 0.5 };

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
});

afterEach(() => {
  cleanup();
  resetSurfaceHeadersForTest();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function PreferredPane({ wide }: { wide: boolean }) {
  useSurfaceHeader(wide ? HALF_RAIL : null);
  return <div>{wide ? "Wide right pane" : "Plain right pane"}</div>;
}

function mountLayout(initialRightSize: number) {
  const ids = createIdFactory();
  let state = createDefaultLayout(ids);
  const plain = openSurface(
    state,
    { kind: "browser", title: "Plain", regionAffinity: "right", placement: "tab", cardinality: 1 },
    ids,
  );
  state = resizeRegion(plain.state, "right", initialRightSize);
  const wide = openSurface(
    state,
    { kind: "files", title: "Wide", regionAffinity: "right", placement: "tab", cardinality: 1 },
    ids,
  );
  state = wide.state;

  let layout!: ReturnType<typeof useLayoutPort>;
  function Workbench() {
    layout = useLayoutPort();
    return (
      <TiledLayout
        port={layout}
        renderSurface={(surface) =>
          surface.id === wide.surfaceId ? (
            <PreferredPane wide />
          ) : surface.id === plain.surfaceId ? (
            <PreferredPane wide={false} />
          ) : null
        }
      />
    );
  }

  const { container } = render(
    <LensRuntimeProvider runtime={createTestRuntime()}>
      <WorkbenchEngineProvider>
        <LayoutStoreProvider ephemeral initialLayout={state}>
          <Workbench />
        </LayoutStoreProvider>
      </WorkbenchEngineProvider>
    </LensRuntimeProvider>,
  );

  const sideWrap = () => container.querySelector<HTMLElement>('[data-region="right-wrap"]')!;
  const splitHandle = () =>
    container.querySelector<HTMLElement>(".lens-tiled-content-row > .lens-tile-split-handle")!;

  return {
    container,
    sideWrap,
    splitHandle,
    wideId: wide.surfaceId,
    plainId: plain.surfaceId,
    get layout() {
      return layout;
    },
  };
}

describe("right rail preferredRailShare", () => {
  it("widens a narrower right rail to preferredRailShare and gives the saved width back on close", () => {
    const view = mountLayout(0.3);
    expect(view.sideWrap().style.flex).toBe("0 0 50%");
    expect(view.layout.state.regions.right.size).toBeCloseTo(0.3, 4);

    act(() => {
      view.layout.closeSurface(view.wideId);
    });
    expect(view.sideWrap().style.flex).toBe("0 0 30%");
  });

  it("keeps a right rail that is already wider than preferredRailShare", () => {
    // The width of another kind of tab does not count here, only one that this kind was given.
    const view = mountLayout(0.7);
    expect(view.sideWrap().style.flex).toBe("0 0 50%");
    act(() => view.layout.resizeRegion("right", 0.6));
    expect(view.sideWrap().style.flex).toBe("0 0 60%");
  });

  it("lets the user dragging the right rail win over preferredRailShare", () => {
    const view = mountLayout(0.3);
    expect(view.sideWrap().style.flex).toBe("0 0 50%");

    const row = view.container.querySelector<HTMLElement>(".lens-tiled-content-row")!;
    vi.spyOn(row, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      width: 1000,
      height: 800,
      right: 1000,
      bottom: 800,
      x: 0,
      y: 0,
      toJSON() {},
    } as DOMRect);

    const handle = view.splitHandle();
    handle.setPointerCapture = vi.fn();
    handle.releasePointerCapture = vi.fn();

    fireEvent.pointerDown(handle, { pointerId: 1, button: 0, clientX: 500 });
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 625 });
    fireEvent.pointerUp(handle, { pointerId: 1, clientX: 625 });

    // Dragged handle to 625/1000 -> right rail is 37.5%, overriding the 50% preferred share.
    expect(view.sideWrap().style.flex).toBe("0 0 37.5%");
    expect(view.layout.state.regions.right.size).toBeCloseTo(0.375, 3);
  });

  it("returns a right-rail extension tab back to the right rail when its detached window closes", () => {
    const ids = createIdFactory();
    const mainBase = createDefaultLayout(ids);
    const opened = openSurface(
      mainBase,
      {
        kind: "extension",
        extensionId: "lens.activity",
        extensionSurfaceId: "change-diff",
        title: "Diff",
        regionAffinity: "right",
        placement: "tab",
      },
      ids,
    );
    expect(findSurfaceRegion(opened.state, opened.surfaceId)).toBe("right");

    // Pop out into a detached OS window (takes main's seat inside the pop-out).
    const toPopout = tabTransferFor(opened.state, opened.surfaceId, { withState: false });
    expect(toPopout).not.toBeNull();
    const popIds = createIdFactory();
    const popState = adoptTab(
      createDefaultLayout(popIds),
      toPopout!.input as unknown as SurfaceOpenInput,
      popIds,
      { replaceFiller: true },
    );
    expect(findSurfaceRegion(popState.state, popState.surfaceId)).toBe("main");
    expect(popState.state.surfaces[popState.surfaceId]?.homeRegion).toBe("right");

    // Closing the detached window transfers the tab back to the main window -> lands in right rail, not middle.
    const backToMain = tabTransferFor(popState.state, popState.surfaceId, { withState: false });
    expect(backToMain).not.toBeNull();
    const returned = adoptTab(
      mainBase,
      backToMain!.input as unknown as SurfaceOpenInput,
      ids,
      { replaceFiller: false },
    );
    expect(findSurfaceRegion(returned.state, returned.surfaceId)).toBe("right");
  });
});
