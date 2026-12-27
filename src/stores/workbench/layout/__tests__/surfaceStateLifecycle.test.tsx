// @vitest-environment jsdom

import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import {
  WorkbenchEngineProvider,
  useWorkbenchEngine,
} from "@/stores/workbench/engine";
import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import { browserPaneContribution } from "@/ui/features/browser/BrowserSurfaceView";
import { browserTabFromSource } from "@/ui/features/explorer/browserTabs";
import { filesSurfaceState } from "@/ui/features/files/filesSurfaceState";
import {
  registerPaneContribution,
  type SurfaceInstanceStateDefinition,
} from "@/ui/workbench/protocol";
import { LayoutStoreProvider, useLayoutPort } from "../layoutStore";
import { deserializeLayout, serializeLayout, TILING_LAYOUT_STORAGE_KEY } from "../persistence";

const definitionId = "c31-state-lifecycle";
const dispose = vi.fn();
const definition: SurfaceInstanceStateDefinition = {
  create: ({ surface, regionId }) => ({
    owner: surface.id,
    regionId,
    count: 0,
  }),
  dispose,
};

beforeAll(() => {
  registerPaneContribution({
    id: definitionId,
    kind: "native",
    title: "State lifecycle",
    headerInset: "offset",
    instanceState: definition,
    Render: () => null,
  });
  registerPaneContribution({
    id: "files",
    kind: "native",
    title: "Files",
    cardinality: 1,
    instanceState: filesSurfaceState,
    Render: () => null,
  });
  registerPaneContribution(browserPaneContribution);
});

afterEach(() => {
  cleanup();
  dispose.mockClear();
});

function Wrapper({ children }: { children: React.ReactNode }) {
  return (
    <LensRuntimeProvider runtime={createTestRuntime()}>
      <WorkbenchEngineProvider>
        <LayoutStoreProvider ephemeral>{children}</LayoutStoreProvider>
      </WorkbenchEngineProvider>
    </LensRuntimeProvider>
  );
}

function InitialRecordProbe() {
  const engine = useWorkbenchEngine();
  const layout = useLayoutPort();
  const record =
    engine.stores.surfaceState.getState().records[layout.state.activeSurfaceId];
  return <output data-testid="initial-record">{record ? "ready" : "missing"}</output>;
}

describe("layout-owned surface state lifecycle", () => {
  it("flushes the selected surface before a mobile asset reload inside the debounce window", () => {
    let layout!: ReturnType<typeof useLayoutPort>;
    function Probe() { layout = useLayoutPort(); return null; }
    render(<LensRuntimeProvider runtime={createTestRuntime()}>
      <WorkbenchEngineProvider><LayoutStoreProvider><Probe /></LayoutStoreProvider></WorkbenchEngineProvider>
    </LensRuntimeProvider>);
    act(() => { layout.openSurface({ kind: "files", regionAffinity: "right" }); });
    window.dispatchEvent(new Event("lens:before-asset-reload"));
    const saved = localStorage.getItem(TILING_LAYOUT_STORAGE_KEY);
    const restored = deserializeLayout(saved, { resumeActivePage: true });
    // The rail restores as left, whether or not this is an asset reload.
    expect(deserializeLayout(saved)?.regions.right.mode).toBe("open");
    localStorage.removeItem(TILING_LAYOUT_STORAGE_KEY);
    expect(restored?.activeSurfaceId).toBe(layout.state.activeSurfaceId);
    expect(restored?.regions.right.activeSurfaceId).toBe(layout.state.regions.right.activeSurfaceId);
  });

  it("preserves live Browser surface state across floating pop-out and snap-back without persisting transient fields", () => {
    let engine!: ReturnType<typeof useWorkbenchEngine>;
    let layout!: ReturnType<typeof useLayoutPort>;
    function Controller() {
      engine = useWorkbenchEngine();
      layout = useLayoutPort();
      return null;
    }
    render(<Controller />, { wrapper: Wrapper });
    let surfaceId = "";
    const snapshot = {
      tabs: [browserTabFromSource("https://first.example/"), browserTabFromSource("https://second.example/")],
      activeTabId: "url:https://second.example/",
      draftOpen: true,
    };
    act(() => {
      surfaceId = layout.openSurface({ kind: "browser", regionAffinity: "right" });
      engine.stores.surfaceState.getState().patch(surfaceId, snapshot);
    });
    act(() => {
      layout.floatSurface(surfaceId);
    });
    expect(layout.state.floating.some((overlay) => overlay.ref.surfaceId === surfaceId)).toBe(true);
    expect(engine.stores.surfaceState.getState().records[surfaceId]?.snapshot).toEqual(snapshot);
    expect(serializeLayout(layout.state)).not.toContain('"draftOpen"');
    act(() => {
      layout.snapSurface(surfaceId, "right");
    });
    expect(layout.state.floating.some((overlay) => overlay.ref.surfaceId === surfaceId)).toBe(false);
    expect(engine.stores.surfaceState.getState().records[surfaceId]?.snapshot).toEqual(snapshot);
  });

  it("reconciles initial surface state before the first renderer observes layout", () => {
    render(<InitialRecordProbe />, { wrapper: Wrapper });

    expect(screen.getByTestId("initial-record").textContent).toBe("ready");
  });

  it("creates before synchronous open returns, retains through collapse, and disposes on close", () => {
    let openedId = "";
    let engineRef: ReturnType<typeof useWorkbenchEngine> | null = null;
    let layoutRef: ReturnType<typeof useLayoutPort> | null = null;

    function Controller() {
      engineRef = useWorkbenchEngine();
      layoutRef = useLayoutPort();
      return null;
    }

    render(<Controller />, { wrapper: Wrapper });

    act(() => {
      openedId = layoutRef!.openSurface({
        kind: "page",
        title: "State lifecycle",
        params: { contributionId: definitionId },
        regionAffinity: "right",
      });
    });
    const created = engineRef!.stores.surfaceState.getState().records[openedId];
    expect(created?.snapshot).toEqual({
      owner: openedId,
      regionId: "right",
      count: 0,
    });

    act(() => {
      engineRef!.stores.surfaceState.getState().patch(openedId, { count: 4 });
      layoutRef!.collapseRegion("right");
    });
    expect(
      engineRef!.stores.surfaceState.getState().records[openedId]?.snapshot,
    ).toEqual({ owner: openedId, regionId: "right", count: 4 });

    act(() => {
      layoutRef!.restoreRegion("right");
      layoutRef!.openSurface({
        kind: "context",
        title: "Context",
        placement: "tab",
        regionAffinity: "right",
      });
      layoutRef!.closeSurface(openedId);
    });
    expect(engineRef!.stores.surfaceState.getState().records[openedId]).toBeUndefined();
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledWith({
      owner: openedId,
      regionId: "right",
      count: 4,
    });
  });

  it("retains Files and Browser state by surface id across the complete layout lifecycle", () => {
    let engineRef: ReturnType<typeof useWorkbenchEngine> | null = null;
    let layoutRef: ReturnType<typeof useLayoutPort> | null = null;

    function Controller() {
      engineRef = useWorkbenchEngine();
      layoutRef = useLayoutPort();
      return null;
    }

    render(<Controller />, { wrapper: Wrapper });

    let filesId = "";
    let browserId = "";
    act(() => {
      filesId = layoutRef!.openSurface({
        kind: "files",
        title: "Files",
        regionAffinity: "right",
      });
      browserId = layoutRef!.openSurface({
        kind: "browser",
        title: "Browser",
        placement: "tab",
        regionAffinity: "right",
      });
      engineRef!.stores.surfaceState.getState().patch(filesId, {
        activePath: "/repo/a.ts",
        openPaths: ["/repo/a.ts", "/repo/b.ts"],
        treeOpen: true,
      });
      engineRef!.stores.surfaceState.getState().patch(browserId, {
        activeTabId: "url:https://docs.example/",
        tabs: [
          browserTabFromSource("https://example.com/"),
          browserTabFromSource("https://docs.example/"),
        ],
      });
      layoutRef!.focusSurface(filesId);
      layoutRef!.focusSurface(browserId);
    });

    act(() => {
      layoutRef!.collapseRegion("right");
      layoutRef!.restoreRegion("right");
      layoutRef!.moveSurface(browserId, "main");
    });

    expect(
      engineRef!.stores.surfaceState.getState().records[filesId]?.snapshot,
    ).toMatchObject({
      activePath: "/repo/a.ts",
      openPaths: ["/repo/a.ts", "/repo/b.ts"],
      treeOpen: true,
    });
    expect(
      engineRef!.stores.surfaceState.getState().records[browserId]?.snapshot,
    ).toMatchObject({
      activeTabId: "url:https://docs.example/",
      tabs: [
        browserTabFromSource("https://example.com/"),
        browserTabFromSource("https://docs.example/"),
      ],
    });
    expect(layoutRef!.state.surfaces[browserId]?.regionAffinity).toBe("main");

    act(() => layoutRef!.closeSurface(filesId));

    expect(
      engineRef!.stores.surfaceState.getState().records[filesId],
    ).toBeUndefined();
    expect(
      engineRef!.stores.surfaceState.getState().records[browserId],
    ).toBeDefined();
    const serialized = serializeLayout(layoutRef!.state);
    expect(serialized).not.toContain('"openPaths"');
    expect(serialized).not.toContain('"activePath"');
    expect(serialized).not.toContain('"tabs"');
    expect(serialized).not.toContain('"activeTabId"');
  });
});
