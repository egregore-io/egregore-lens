// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import {
  WorkbenchEngineProvider,
  useWorkbenchEngine,
} from "@/stores/workbench/engine";
import {
  LayoutStoreProvider,
  setActiveViewSlotLocks,
  useLayoutPort,
} from "@/stores/workbench/layout";
import { WindowStoreProvider } from "@/stores/workbench/windows";
import { browserSurfaceState } from "@/ui/features/browser/browserSurfaceState";
import { browserTabFromSource } from "@/ui/features/explorer/browserTabs";
import { filesSurfaceState } from "@/ui/features/files/filesSurfaceState";
import {
  registerPaneContribution,
  surfaceIdsInTree,
} from "@/ui/workbench/protocol";
import { requestPaneActivation, usePaneActivationEvents } from "./paneActivation";

// Only session UI persistence is stubbed; activation, windows, layout reducers,
// region locks, and per-surface instance state use their real providers.
vi.mock("@/stores/workbench/layout/layoutStatePortAdapter", () => ({
  useLayoutStatePort: () => ({
    persistSessionLayout: vi.fn(),
    sessionId: null,
    sessionLayout: null,
    sessionLayoutHydrated: true,
  }),
}));

const binding = {
  mode: "fixed" as const,
  target: { kind: "egregore.session", id: "bound-session" },
};
const snapshots = {
  files: {
    openPaths: ["/repo/original.md", "/repo/other.md"],
    activePath: "/repo/original.md",
    newTabOpen: false,
    treeOpen: true,
  },
  browser: {
    tabs: [
      browserTabFromSource("https://original.example/"),
      browserTabFromSource("https://other.example/"),
    ],
    activeTabId: "url:https://original.example/",
    draftOpen: false,
  },
};

beforeAll(() => {
  for (const [id, instanceState] of [
    ["files", filesSurfaceState],
    ["browser", browserSurfaceState],
  ] as const) {
    registerPaneContribution({
      id,
      title: id,
      kind: "native",
      cardinality: 1,
      instanceState,
      Render: () => null,
    });
  }
});

beforeEach(() => {
  window.localStorage.clear();
  setActiveViewSlotLocks({});
});

afterEach(() => {
  cleanup();
  setActiveViewSlotLocks({});
});

function mountActivation() {
  let engine!: ReturnType<typeof useWorkbenchEngine>;
  let layout!: ReturnType<typeof useLayoutPort>;
  function Controller() {
    engine = useWorkbenchEngine();
    layout = useLayoutPort();
    usePaneActivationEvents();
    return null;
  }
  render(
    <LensRuntimeProvider runtime={createTestRuntime()}>
      <WorkbenchEngineProvider>
        <WindowStoreProvider>
          <LayoutStoreProvider ephemeral>
            <Controller />
          </LayoutStoreProvider>
        </WindowStoreProvider>
      </WorkbenchEngineProvider>
    </LensRuntimeProvider>,
  );
  return {
    get engine() { return engine; },
    get layout() { return layout; },
  };
}

describe("pane activation reveal", () => {
  for (const kind of ["files", "browser"] as const) {
    for (const slot of ["right", "bottom"] as const) {
      it.each(["open", "collapsed", "closed"] as const)(
        `reveals ${kind} in its %s ${slot} region without refreshing binding or tabs`,
        (mode) => {
          const harness = mountActivation();
          let surfaceId = "";
          act(() => {
            surfaceId = harness.layout.openSurface({
              kind,
              placement: "tab",
              regionAffinity: slot,
              contextScopeBinding: binding,
            });
            harness.engine.stores.surfaceState.getState().patch(surfaceId, snapshots[kind]);
            harness.layout.openSurface({ kind: "context", placement: "tab", regionAffinity: slot });
            if (mode === "collapsed") harness.layout.collapseRegion(slot);
            if (mode === "closed") harness.layout.closeRegion(slot);
          });
          const original = harness.layout.state.surfaces[surfaceId];
          const snapshot = harness.engine.stores.surfaceState.getState().records[surfaceId]!.snapshot;

          act(() => requestPaneActivation(kind, { reveal: true, slot }));

          expect(harness.layout.state.surfaces[surfaceId]?.contextScopeBinding).toEqual(binding);
          expect(harness.layout.state.surfaces[surfaceId]).toBe(original);
          expect(harness.layout.state.regions[slot].mode).toBe("open");
          expect(harness.layout.state.regions[slot].activeSurfaceId).toBe(surfaceId);
          expect(harness.layout.state.activeSurfaceId).toBe(surfaceId);
          expect(harness.engine.stores.surfaceState.getState().records[surfaceId]!.snapshot).toBe(snapshot);
          expect(snapshot).toEqual(snapshots[kind]);
        },
      );

      it(`cold-opens ${kind} only in the requested ${slot} region`, () => {
        const harness = mountActivation();
        const otherSlot = slot === "right" ? "bottom" : "right";
        let otherId = "";
        act(() => {
          otherId = harness.layout.openSurface({ kind, regionAffinity: otherSlot, contextScopeBinding: binding });
          harness.engine.stores.surfaceState.getState().patch(otherId, snapshots[kind]);
        });

        act(() => requestPaneActivation(kind, { reveal: true, slot }));

        const targetIds = surfaceIdsInTree(harness.layout.state.regions[slot].tree)
          .filter((id) => harness.layout.state.surfaces[id]?.kind === kind);
        expect(targetIds).toHaveLength(1);
        expect(targetIds[0]).not.toBe(otherId);
        expect(harness.layout.state.regions[slot].mode).toBe("open");
        expect(harness.layout.state.regions[slot].activeSurfaceId).toBe(targetIds[0]);
        expect(harness.layout.state.surfaces[otherId]?.contextScopeBinding).toEqual(binding);
        expect(harness.engine.stores.surfaceState.getState().records[otherId]!.snapshot).toEqual(snapshots[kind]);
      });
    }

    it(`keeps ordinary ${kind} activation's unbound refresh semantics`, () => {
      const harness = mountActivation();
      let surfaceId = "";
      act(() => {
        surfaceId = harness.layout.openSurface({ kind, regionAffinity: "right", contextScopeBinding: binding });
      });

      act(() => requestPaneActivation(kind));

      expect(harness.layout.state.surfaces[surfaceId]?.contextScopeBinding).toBeUndefined();
      expect(harness.layout.state.regions.right.activeSurfaceId).toBe(surfaceId);
    });
  }

  it("does not bypass a locked-closed region when revealing an explicit slot, and opens floating files while scrubbing closed previousTree", () => {
    const harness = mountActivation();
    let surfaceId = "";
    act(() => {
      surfaceId = harness.layout.openSurface({ kind: "files", regionAffinity: "right", contextScopeBinding: binding });
      harness.engine.stores.surfaceState.getState().patch(surfaceId, snapshots.files);
      harness.layout.closeRegion("right");
      setActiveViewSlotLocks({ right: { mode: "locked-closed" } });
    });

    // Explicit slot reveal respects locked-closed without opening or mutating.
    act(() => requestPaneActivation("files", { reveal: true, slot: "right" }));

    expect(harness.layout.state.regions.right.mode).toBe("closed");
    expect(harness.layout.state.floating).toHaveLength(0);
    expect(harness.layout.state.surfaces[surfaceId]?.contextScopeBinding).toEqual(binding);
    expect(harness.engine.stores.surfaceState.getState().records[surfaceId]!.snapshot).toEqual(snapshots.files);

    // Unslotted activation (chat file links) keeps right locked-closed, opens floating files, and scrubs stale previousTree.
    act(() => requestPaneActivation("files", { reveal: true }));

    expect(harness.layout.state.regions.right.mode).toBe("closed");
    expect(harness.layout.state.floating).toHaveLength(1);
    const floatingFilesId = harness.layout.state.floating[0]!.ref.surfaceId;
    expect(harness.layout.state.surfaces[floatingFilesId]?.kind).toBe("files");
    expect(surfaceIdsInTree(harness.layout.state.regions.right.previousTree ?? null)).not.toContain(surfaceId);
  });

  it("opens files as a floating window instead of reopening a closed right rail with stale previousTree", () => {
    const harness = mountActivation();
    let staleId = "";
    act(() => {
      staleId = harness.layout.openSurface({ kind: "files", regionAffinity: "right" });
      harness.layout.closeRegion("right");
    });
    expect(harness.layout.state.regions.right.mode).toBe("closed");
    expect(surfaceIdsInTree(harness.layout.state.regions.right.previousTree ?? null)).toContain(staleId);

    act(() => requestPaneActivation("files", { reveal: true }));

    expect(harness.layout.state.regions.right.mode).toBe("closed");
    expect(harness.layout.state.floating).toHaveLength(1);
    expect(surfaceIdsInTree(harness.layout.state.regions.right.previousTree ?? null)).not.toContain(staleId);
    expect(harness.layout.state.surfaces[staleId]).toBeUndefined();
  });
});
