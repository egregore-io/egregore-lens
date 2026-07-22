// @vitest-environment jsdom

import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import {
  WorkbenchEngineProvider,
  useWorkbenchEngine,
} from "@/stores/workbench/engine";
import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import {
  registerPaneContribution,
  type SurfaceInstanceStateDefinition,
} from "@/ui/workbench/protocol";
import { LayoutStoreProvider, useLayoutPort } from "../layoutStore";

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
});
