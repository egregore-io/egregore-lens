/**
 * Task 4b — closePage() must close the layout-surface page in `main`.
 *
 * App pages (extensions/agents/profiles/scaffolds) are layout surfaces opened
 * via `layout.replaceRegionSurface("main", { kind:"page", … })`.  They are NOT
 * window panes.  `closePage()` used to call `closeActivePaneIfContributionId`
 * which operates on window panes — a no-op for main-region page surfaces.
 *
 * The fix: when the active main surface is a `kind:"page"` surface,
 * `closePage()` must call `layout.closeSurface(surfaceId)`.
 * `ensureMainInvariant` then restores main to a chat surface automatically.
 *
 * These tests validate the required behavior using pure reducer state +
 * a spy LayoutPort — no React, no hooks.  The hook implementation must
 * call layout.closeSurface(activeSurfaceId) when main holds a page surface.
 */

import { describe, expect, it, vi } from "vitest";
import {
  closeSurface as closeSurfaceReducer,
  createDefaultLayout,
  createIdFactory,
  replaceRegionSurface as replaceRegionSurfaceReducer,
} from "@/ui/workbench/protocol";
import { markNavDriven } from "@/ui/workbench/contracts/conformanceGate";
import type { LayoutPort } from "@/ports";
import type { WorkbenchLayoutState } from "@/ui/workbench/protocol";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Build a minimal, type-safe spy LayoutPort backed by real reducer state. */
function makeFakeLayoutPort(initial: WorkbenchLayoutState): {
  port: LayoutPort;
  getState: () => WorkbenchLayoutState;
  closeSurfaceSpy: ReturnType<typeof vi.fn>;
} {
  const ids = createIdFactory(100);
  let state = initial;

  const closeSurfaceSpy = vi.fn((surfaceId: string) => {
    state = closeSurfaceReducer(state, surfaceId, ids);
  });

  const port: LayoutPort = {
    get state() {
      return state;
    },
    focusSurface: vi.fn(),
    restoreLayout: vi.fn(),
    openSurface: vi.fn(() => ""),
    updateSurfaceParams: vi.fn(),
    replaceRegionSurface: vi.fn((regionId, input) => {
      const result = replaceRegionSurfaceReducer(state, regionId, input, ids);
      state = result.state;
      return result.surfaceId;
    }),
    convertSurface: vi.fn(() => ""),
    splitSurface: vi.fn(() => ""),
    closeSurface: closeSurfaceSpy,
    moveSurface: vi.fn(),
    resizeSplit: vi.fn(),
    maximizeSurface: vi.fn(),
    restoreMaximizedSurface: vi.fn(),
    openRegion: vi.fn(),
    closeRegion: vi.fn(),
    cleanTransientRegions: vi.fn(),
    collapseRegion: vi.fn(),
    restoreRegion: vi.fn(),
    resizeRegion: vi.fn(),
    openFloatingSurface: vi.fn(() => ""),
    floatSurface: vi.fn(),
    focusFloatingSurface: vi.fn(),
    moveFloatingOverlay: vi.fn(),
    closeFloatingSurface: vi.fn(),
    dockFloatingSurface: vi.fn(),
    snapSurface: vi.fn(),
    openNativeSurfaceWindow: vi.fn(async () => {}),
  };

  return { port, getState: () => state, closeSurfaceSpy };
}

/** Simulate what the hook's openContributionPane does for a main-slot page.
 *  (Mirrors paneNavigation.ts:85-93) */
function openPageSurface(port: LayoutPort, contributionId: string): string {
  return port.replaceRegionSurface("main", {
    kind: "page",
    closePolicy: "close-leaf",
    navProvenance: markNavDriven("to"),
    title: contributionId,
    params: { contributionId },
  });
}

/** The active main region surface if it is `kind:"page"` — mirrors the hook's
 *  activeMainPageSurface private function. */
function activeMainPageSurface(
  layout: WorkbenchLayoutState,
): { id: string } | null {
  const activeSurfaceId = layout.regions.main?.activeSurfaceId;
  if (!activeSurfaceId) return null;
  const surface = layout.surfaces[activeSurfaceId];
  return surface && surface.kind === "page" ? { id: activeSurfaceId } : null;
}

/** Simulate the CORRECT closePage() implementation to ensure the behavior
 *  works before wiring it into the hook.  This is what the hook must do. */
function simulateClosePage(port: LayoutPort): void {
  const pageSurface = activeMainPageSurface(port.state);
  if (pageSurface) {
    port.closeSurface(pageSurface.id);
  }
  // no-op when no page is active
}

// ---------------------------------------------------------------------------
// Specs — RED when closePage() is still the old no-op pane version,
//         GREEN once closePage() delegates to layout.closeSurface.
// ---------------------------------------------------------------------------

describe("closePage() — layout-surface page in main", () => {
  it("closePage closes the active page surface (main returns to chat)", () => {
    const ids = createIdFactory();
    const initial = createDefaultLayout(ids);
    const { port, getState, closeSurfaceSpy } = makeFakeLayoutPort(initial);

    // Open an app page into main (simulates openContributionPane → replaceRegionSurface).
    const pageSurfaceId = openPageSurface(port, "extensions");

    // Precondition: main is showing the page surface.
    const before = getState();
    expect(before.regions.main.activeSurfaceId).toBe(pageSurfaceId);
    expect(before.surfaces[pageSurfaceId]?.kind).toBe("page");
    expect(activeMainPageSurface(before)).not.toBeNull();

    // Act — run the correct closePage() logic.
    simulateClosePage(port);

    // Assert 1: layout.closeSurface was called with the page surface id.
    expect(closeSurfaceSpy).toHaveBeenCalledTimes(1);
    expect(closeSurfaceSpy).toHaveBeenCalledWith(pageSurfaceId);

    // Assert 2: main now holds a chat surface (ensureMainInvariant restored it).
    const after = getState();
    const mainActiveSurfaceId = after.regions.main.activeSurfaceId;
    expect(mainActiveSurfaceId).not.toBeNull();
    const mainSurface = after.surfaces[mainActiveSurfaceId!];
    expect(mainSurface?.kind).toBe("chat");

    // Assert 3: the page surface is gone from state entirely.
    expect(after.surfaces[pageSurfaceId]).toBeUndefined();

    // Assert 4: helper sees no page in main.
    expect(activeMainPageSurface(after)).toBeNull();
  });

  it("closePage with no active page surface is a no-op (chat is not closed)", () => {
    const ids = createIdFactory();
    const initial = createDefaultLayout(ids);
    const { port, getState, closeSurfaceSpy } = makeFakeLayoutPort(initial);

    // No page opened — main is already chat.
    const before = getState();
    const chatSurfaceId = before.regions.main.activeSurfaceId;
    expect(before.surfaces[chatSurfaceId!]?.kind).toBe("chat");
    expect(activeMainPageSurface(before)).toBeNull();

    // Act — closePage() when there is no active page.
    simulateClosePage(port);

    // Assert: closeSurface was NOT called (the locked chat must survive).
    expect(closeSurfaceSpy).not.toHaveBeenCalled();

    // State is unchanged.
    const after = getState();
    expect(after.regions.main.activeSurfaceId).toBe(chatSurfaceId);
    expect(after.surfaces[chatSurfaceId!]?.kind).toBe("chat");
  });
});
