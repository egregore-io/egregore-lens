// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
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
import { resetRailShellForTests, setRailShellNarrowForTests } from "@/stores/workbench/railShell";
import { openFileInApp } from "@/ui/features/references/chips/referenceSource";
import {
  consumeExplorerFileOpenRequest,
  useExplorerFileOpenRequest,
  type ExplorerFileOpenRequest,
} from "@/stores/workbench/explorer/explorerOpenRequests";
import { TiledLayout } from "@/ui/workbench/layout/TiledLayout";
import { browserSurfaceState } from "@/ui/features/browser/browserSurfaceState";
import { browserTabFromSource } from "@/ui/features/explorer/browserTabs";
import { filesSurfaceState } from "@/ui/features/files/filesSurfaceState";
import { readWorkspaceFilesMode } from "@/ui/features/files/filesSurface";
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
  resetRailShellForTests();
  vi.unstubAllGlobals();
});

function mountActivation(renderTiled = false) {
  let engine!: ReturnType<typeof useWorkbenchEngine>;
  let layout!: ReturnType<typeof useLayoutPort>;
  function Controller() {
    engine = useWorkbenchEngine();
    layout = useLayoutPort();
    usePaneActivationEvents();
    return renderTiled ? <TiledLayout port={layout} renderSurface={(surface) => <div>{surface.title}</div>} /> : null;
  }
  const view = render(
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
    view,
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

      it(`opens ${kind} in the requested ${slot} region, moving an existing Files pane without replacing it`, () => {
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
        if (kind === "files") expect(targetIds).toEqual([otherId]);
        else expect(targetIds[0]).not.toBe(otherId);
        expect(harness.layout.state.regions[slot].mode).toBe("open");
        expect(harness.layout.state.regions[slot].activeSurfaceId).toBe(targetIds[0]);
        expect(harness.layout.state.surfaces[otherId]?.contextScopeBinding).toEqual(binding);
        expect(harness.engine.stores.surfaceState.getState().records[otherId]!.snapshot).toEqual(snapshots[kind]);
      });
    }

    it(`ordinary activation preserves Files binding and retains Browser's unbound refresh`, () => {
      const harness = mountActivation();
      let surfaceId = "";
      act(() => {
        surfaceId = harness.layout.openSurface({ kind, regionAffinity: "right", contextScopeBinding: binding });
      });

      act(() => requestPaneActivation(kind));

      expect(harness.layout.state.surfaces[surfaceId]?.contextScopeBinding).toEqual(kind === "files" ? binding : undefined);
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
    expect(floatingFilesId).toBe(surfaceId);
    expect(harness.engine.stores.surfaceState.getState().records[surfaceId]!.snapshot).toEqual(snapshots.files);
    expect(surfaceIdsInTree(harness.layout.state.regions.right.previousTree ?? null)).not.toContain(surfaceId);
  });

  it("opens a clicked file in the right rail, reopening the rail's own Files tab, never as a floating window", () => {
    const harness = mountActivation();
    let filesId = "";
    act(() => {
      filesId = harness.layout.openSurface({ kind: "files", regionAffinity: "right" });
      harness.layout.closeRegion("right");
    });
    expect(harness.layout.state.regions.right.mode).toBe("closed");

    act(() => requestPaneActivation("files", { reveal: true }));

    expect(harness.layout.state.regions.right.mode).toBe("open");
    expect(harness.layout.state.floating).toHaveLength(0);
    expect(surfaceIdsInTree(harness.layout.state.regions.right.tree ?? null)).toContain(filesId);
    expect(harness.layout.state.activeSurfaceId).toBe(filesId);
  });

  // T-910 (main-v3; replaces "opens Files in the right rail when the rail never held one"):
  // with no Files tab anywhere, a file click opens the window's one Files tab in the top
  // (chat) pane of the work area, never floating and never in the rail.
  it("opens the Files tab in the top (chat) pane when no Files tab is open anywhere", () => {
    const harness = mountActivation();
    const chatId = harness.layout.state.regions.main.activeSurfaceId!;
    act(() => requestPaneActivation("files", { reveal: true }));
    expect(harness.layout.state.floating).toHaveLength(0);
    expect(harness.layout.state.regions.right.mode).not.toBe("open");
    const mainIds = surfaceIdsInTree(harness.layout.state.regions.main.tree ?? null);
    const filesIds = mainIds.filter((id) => harness.layout.state.surfaces[id]?.kind === "files");
    expect(filesIds).toHaveLength(1);
    expect(mainIds).toContain(chatId);
    expect(harness.layout.state.regions.main.activeSurfaceId).toBe(filesIds[0]);
    act(() => requestPaneActivation("files", { reveal: true }));
    expect(Object.values(harness.layout.state.surfaces).filter((s) => s.kind === "files")).toHaveLength(1);
  });

  it("does not create another Files instance when the rail reopens beside the centered Editor", () => {
    const harness = mountActivation();
    let filesId = "";
    act(() => {
      filesId = harness.layout.openSurface({ kind: "files", regionAffinity: "right", contextScopeBinding: binding });
      harness.engine.stores.surfaceState.getState().patch(filesId, snapshots.files);
      harness.layout.moveSurface(filesId, "main");
      harness.layout.openRegion("right");
    });
    const right = harness.layout.state.regions.right;
    expect(harness.layout.state.surfaces[right.activeSurfaceId!]?.kind).toBe("picker");
    act(() => requestPaneActivation("files", { reveal: true }));
    expect(harness.layout.state.regions.main.activeSurfaceId).toBe(filesId);
    expect(Object.values(harness.layout.state.surfaces).filter((surface) => surface.kind === "files").map((surface) => surface.id)).toEqual([filesId]);
    expect(harness.engine.stores.surfaceState.getState().records[filesId]!.snapshot).toEqual(snapshots.files);
  });

  it("moves a centered Files seat to the rail as Editor while keeping the exact center chat and file tabs", () => {
    const harness = mountActivation();
    const chatId = harness.layout.state.regions.main.activeSurfaceId!;
    let filesId = "";
    act(() => {
      filesId = harness.layout.openSurface({ kind: "files", regionAffinity: "right", contextScopeBinding: binding });
      harness.engine.stores.surfaceState.getState().patch(filesId, snapshots.files);
      harness.layout.moveSurface(filesId, "main");
      harness.layout.focusSurface(chatId);
    });
    expect(readWorkspaceFilesMode(harness.layout.state.surfaces[filesId])).toBe("browse");
    let opened: string | undefined;
    act(() => {
      opened = requestPaneActivation("files", { slot: "right", reveal: true, filesMode: "edit" });
    });
    expect(opened).toBe(filesId);
    expect(harness.layout.state.regions.main.activeSurfaceId).toBe(chatId);
    expect(harness.layout.state.regions.right.activeSurfaceId).toBe(filesId);
    expect(readWorkspaceFilesMode(harness.layout.state.surfaces[filesId])).toBe("edit");
    expect(harness.layout.state.surfaces[filesId]?.contextScopeBinding).toEqual(binding);
    expect(harness.engine.stores.surfaceState.getState().records[filesId]!.snapshot).toEqual(snapshots.files);
  });

  // T-910: needs rework (same property). The first file click now opens Files in the work
  // area, so the narrow-rail case is set up with the Files tab already in the rail (where a
  // user put it); a click there still reveals the stepped-aside rail.
  it("review: an ordinary second file click reopens the same narrow rail after Escape", () => {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    const harness = mountActivation(true);
    const side = () => harness.view.container.querySelector(".lens-tiled-side:not([hidden])");
    act(() => { harness.layout.openSurface({ kind: "files", regionAffinity: "right", placement: "tab" }); });
    act(() => setRailShellNarrowForTests(true));
    act(() => openFileInApp("/repo/first.md"));
    expect(side()).not.toBeNull();
    const filesId = harness.layout.state.regions.right.activeSurfaceId;
    expect(filesId).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(side()).toBeNull();
    act(() => openFileInApp("/repo/second.md"));
    expect(harness.layout.state.regions.right.activeSurfaceId).toBe(filesId);
    expect(harness.layout.state.floating).toHaveLength(0);
    expect(side()).not.toBeNull();
  });

  it("review: a file click does not replace the Coding view's exclusive Changes and Tasks rail", () => {
    const harness = mountActivation();
    let codingPanelsId = "";
    act(() => {
      codingPanelsId = harness.layout.openSurface({
        kind: "extension",
        regionAffinity: "right",
        regionClaim: "exclusive",
        extensionId: "lens.projects",
        extensionSurfaceId: "project-coding-panels",
        surfaceId: "extension:lens.projects:project-coding-panels:right",
        exit: { kind: "close-surface", surfaceId: "extension:lens.projects:project-coding-panels:right" },
        title: "Changes and Tasks",
      });
      setActiveViewSlotLocks({ right: { mode: "locked-open" } });
    });
    expect(harness.layout.state.regions.right.activeSurfaceId).toBe(codingPanelsId);
    act(() => openFileInApp("/repo/file.md"));
    expect(harness.layout.state.regions.right.activeSurfaceId).toBe(codingPanelsId);
    // T-910 (main-v3): the Files tab opens in the work area, so it needs no float to
    // stay out of the exclusive rail (was: a floating Files window).
    expect(harness.layout.state.floating).toHaveLength(0);
    expect(
      surfaceIdsInTree(harness.layout.state.regions.main.tree).some(
        (id) => harness.layout.state.surfaces[id]?.kind === "files",
      ),
    ).toBe(true);
  });

  it("review: a first Files click does not dock behind the visible maximized main pane", () => {
    const harness = mountActivation();
    const mainId = harness.layout.state.regions.main.activeSurfaceId!;
    act(() => harness.layout.maximizeSurface(mainId));
    expect(harness.layout.state.maximized?.surfaceId).toBe(mainId);
    act(() => openFileInApp("/repo/file.md"));
    // T-910 (main-v3): the Files tab opens in the top pane (was: the right rail); the
    // property stands: it is not left hidden behind the maximized pane.
    expect(
      surfaceIdsInTree(harness.layout.state.regions.main.tree).some(
        (id) => harness.layout.state.surfaces[id]?.kind === "files",
      ),
    ).toBe(true);
    expect(harness.layout.state.maximized).toBeNull();
  });

  it("review: openFileInApp on a narrow stashed rail reveals the rail AND addresses the selected Files surface", () => {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    const harness = mountActivation(true);
    let latestRequest: ExplorerFileOpenRequest | null = null;
    function RequestProbe() {
      latestRequest = useExplorerFileOpenRequest();
      return null;
    }
    const probe = render(<RequestProbe />);
    const side = () => harness.view.container.querySelector(".lens-tiled-side:not([hidden])");
    try {
      // T-910: needs rework (same property): the Files tab is set up in the rail, where a
      // user put it; the first click would otherwise open it in the work area.
      act(() => { harness.layout.openSurface({ kind: "files", regionAffinity: "right", placement: "tab" }); });
      act(() => setRailShellNarrowForTests(true));
      act(() => openFileInApp("/repo/first.md"));
      const filesId = harness.layout.state.regions.right.activeSurfaceId;
      expect(filesId).toBeTruthy();
      fireEvent.keyDown(window, { key: "Escape" });
      expect(side()).toBeNull();

      act(() => openFileInApp("/repo/stashed-reopen.ts", harness.layout));
      expect(side()).not.toBeNull();
      expect(harness.layout.state.regions.right.activeSurfaceId).toBe(filesId);
      expect(latestRequest).toMatchObject({
        path: "/repo/stashed-reopen.ts",
        targetSurfaceId: filesId!,
      });
    } finally {
      if (latestRequest) consumeExplorerFileOpenRequest((latestRequest as ExplorerFileOpenRequest).nonce);
      probe.unmount();
    }
  });

  it("explicit right-rail Files reveal clears a conflicting maximized pane, preserves same-seat maximize, and keeps refusals side-effect free (I7 P2)", () => {
    const harness = mountActivation();
    const mainId = harness.layout.state.regions.main.activeSurfaceId!;
    let rightFilesId = "";
    act(() => {
      rightFilesId = harness.layout.openSurface({
        kind: "files",
        title: "Files",
        regionAffinity: "right",
        placement: "tab",
      });
      harness.layout.maximizeSurface(mainId);
    });
    expect(harness.layout.state.maximized?.surfaceId).toBe(mainId);

    // Explicit addressed right-rail Files reveal clears the conflicting main maximize.
    act(() => {
      requestPaneActivation("files", { slot: "right", reveal: true });
    });
    expect(harness.layout.state.maximized).toBeNull();
    expect(harness.layout.state.regions.right.activeSurfaceId).toBe(rightFilesId);

    // Same-seat maximize is left untouched.
    act(() => {
      harness.layout.maximizeSurface(rightFilesId);
    });
    expect(harness.layout.state.maximized?.surfaceId).toBe(rightFilesId);
    act(() => {
      requestPaneActivation("files", { slot: "right", reveal: true });
    });
    expect(harness.layout.state.maximized?.surfaceId).toBe(rightFilesId);

    // Locked-closed right rail refusal leaves existing maximize side-effect free.
    act(() => {
      harness.layout.restoreMaximizedSurface();
      harness.layout.maximizeSurface(mainId);
      setActiveViewSlotLocks({ right: { mode: "locked-closed" } });
    });
    act(() => {
      requestPaneActivation("files", { slot: "right", reveal: true });
    });
    expect(harness.layout.state.maximized?.surfaceId).toBe(mainId);
  });
});
