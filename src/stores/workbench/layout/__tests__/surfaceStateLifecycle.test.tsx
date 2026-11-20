// @vitest-environment jsdom

import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import {
  WorkbenchEngineProvider,
  useWorkbenchEngine,
} from "@/stores/workbench/engine";
import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import { browserPaneContribution } from "@/ui/features/browser/BrowserSurface";
import { browserTabFromSource } from "@/ui/features/explorer/browserTabs";
import { filesSurfaceState } from "@/ui/features/files/filesSurfaceState";
import {
  registerPaneContribution,
  type SurfaceInstanceStateDefinition,
} from "@/ui/workbench/protocol";
import { LayoutStoreProvider, useLayoutPort } from "../layoutStore";
import { serializeLayout } from "../persistence";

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
  it("exports the current Browser state separately from structural params for native handoff", async () => {
    const runtime = createTestRuntime({ capabilities: { ...createTestRuntime().capabilities, supportsNativePaneWindows: true } });
    let finishOpen!: () => void;
    const open = vi.spyOn(runtime.windows, "openNativePaneWindow").mockImplementation(() => new Promise<void>((resolve) => { finishOpen = resolve; }));
    let engine!: ReturnType<typeof useWorkbenchEngine>;
    let layout!: ReturnType<typeof useLayoutPort>;
    function Controller() {
      engine = useWorkbenchEngine();
      layout = useLayoutPort();
      return null;
    }
    render(<LensRuntimeProvider runtime={runtime}><WorkbenchEngineProvider><LayoutStoreProvider ephemeral><Controller /></LayoutStoreProvider></WorkbenchEngineProvider></LensRuntimeProvider>);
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
    const pending = layout.openNativeSurfaceWindow({ surfaceId });
    await expect(layout.openNativeSurfaceWindow({ surfaceId })).rejects.toThrow("already being detached");
    expect(open).toHaveBeenCalledTimes(1);
    finishOpen();
    await pending;
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ paneId: "browser", surfaceState: { surfaceId, snapshot } }));
    expect(open.mock.calls[0]![0].params ?? {}).not.toHaveProperty("tabs");
    expect(serializeLayout(layout.state)).not.toContain('"draftOpen"');
    expect(engine.stores.surfaceState.getState().records[surfaceId]?.snapshot).toEqual(snapshot);
  });

  it("rejects unsupported native windows without pretending opening succeeded", async () => {
    let layout!: ReturnType<typeof useLayoutPort>;
    function Controller() { layout = useLayoutPort(); return null; }
    render(<Controller />, { wrapper: Wrapper });
    await expect(layout.openNativeSurfaceWindow({ surfaceId: layout.state.activeSurfaceId })).rejects.toThrow("unavailable");
  });

  it("keeps newer source state if it changes while the detached document is loading", async () => {
    const runtime = createTestRuntime({ capabilities: { ...createTestRuntime().capabilities, supportsNativePaneWindows: true } });
    let finishOpen!: () => void;
    vi.spyOn(runtime.windows, "openNativePaneWindow").mockImplementation(() => new Promise<void>((resolve) => { finishOpen = resolve; }));
    let engine!: ReturnType<typeof useWorkbenchEngine>;
    let layout!: ReturnType<typeof useLayoutPort>;
    function Controller() { engine = useWorkbenchEngine(); layout = useLayoutPort(); return null; }
    render(<LensRuntimeProvider runtime={runtime}><WorkbenchEngineProvider><LayoutStoreProvider ephemeral><Controller /></LayoutStoreProvider></WorkbenchEngineProvider></LensRuntimeProvider>);
    let surfaceId = "";
    act(() => { surfaceId = layout.openSurface({ kind: "browser", regionAffinity: "right" }); });
    const pending = layout.openNativeSurfaceWindow({ surfaceId });
    act(() => engine.stores.surfaceState.getState().patch(surfaceId, { draftOpen: true }));
    finishOpen();
    await expect(pending).rejects.toThrow("original remains open");
    expect(layout.state.surfaces[surfaceId]).toBeDefined();
    expect(engine.stores.surfaceState.getState().records[surfaceId]?.snapshot.draftOpen).toBe(true);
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
