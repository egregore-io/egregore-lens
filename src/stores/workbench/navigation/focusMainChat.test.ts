/**
 * Reducer-level tests for the page-eviction guard in focusMainChat.
 *
 * These tests use the REAL layoutReducer (not mocked ports) so that the
 * "page surface stays as a tab beside chat" regression is detectable without
 * React.  The pattern: build real WorkbenchLayoutState → run focusMainChat
 * against a thin LayoutPort shim that mutates `state` via the real reducer
 * functions → assert the resulting surfaces in main.
 *
 * The production function under test is exported from NavigationProvider.tsx
 * as `focusMainChatForLayout`.
 */
import { describe, expect, it } from "vitest";
import {
  createDefaultLayout,
  createIdFactory,
  dockFloatingSurface,
  floatSurface,
  maximizeSurface,
  moveSurface,
  openSurface,
  replaceRegionSurface,
  restoreMaximizedSurface,
  restoreRegion,
  focusSurface,
  leaves,
  surfaceIdsInTree,
} from "@/ui/workbench/protocol/layoutReducer";
import type { WorkbenchLayoutState } from "@/ui/workbench/protocol/tiling";
import type { LayoutPort } from "@/ports";
import { focusMainChatForLayout } from "./NavigationProvider";
import { markNavDriven } from "@/ui/workbench/contracts/conformanceGate";

// ---------------------------------------------------------------------------
// Thin LayoutPort shim backed by the real reducer.
// Only implements the methods focusMainChat calls.
// ---------------------------------------------------------------------------

function makeRealLayoutPort(initialState: WorkbenchLayoutState): LayoutPort & {
  getState(): WorkbenchLayoutState;
} {
  const ids = createIdFactory(100); // offset to avoid collisions with fixture ids
  let state = initialState;
  return {
    get state() {
      return state;
    },
    getState() {
      return state;
    },
    focusSurface(surfaceId) {
      state = focusSurface(state, surfaceId);
    },
    openSurface(input) {
      const result = openSurface(state, input, ids);
      state = result.state;
      return result.surfaceId;
    },
    replaceRegionSurface(regionId, input) {
      const result = replaceRegionSurface(state, regionId, input, ids);
      state = result.state;
      return result.surfaceId;
    },
    // Unused by focusMainChat — stubs to satisfy the LayoutPort type.
    restoreLayout(s) { state = s; },
    updateSurfaceParams() {},
    convertSurface() { return ""; },
    splitSurface() { return ""; },
    closeSurface() {},
    moveSurface(surfaceId, regionId, placement) {
      state = moveSurface(state, surfaceId, regionId, ids, placement);
    },
    resizeSplit() {},
    maximizeSurface(surfaceId) {
      state = maximizeSurface(state, surfaceId);
    },
    restoreMaximizedSurface() {
      state = restoreMaximizedSurface(state);
    },
    openRegion() {},
    closeRegion() {},
    cleanTransientRegions() {},
    collapseRegion() {},
    restoreRegion(regionId) {
      state = restoreRegion(state, regionId, ids);
    },
    resizeRegion() {},
    floatSurface(surfaceId) {
      state = floatSurface(state, surfaceId, ids);
    },
    openFloatingSurface() { return ""; },
    focusFloatingSurface() {},
    moveFloatingOverlay() {},
    closeFloatingSurface() {},
    dockFloatingSurface(surfaceId, regionId) {
      state = dockFloatingSurface(state, surfaceId, regionId, ids);
    },
    snapSurface() {},
    openNativeSurfaceWindow: async () => {},
  };
}

// ---------------------------------------------------------------------------
// Helper: build a layout where an app-page occupies main (Extensions scenario)
// ---------------------------------------------------------------------------

function makeLayoutWithPageInMain(): WorkbenchLayoutState {
  const ids = createIdFactory();
  const base = createDefaultLayout(ids);
  // Open a non-exclusive page surface into main (mirrors openAppPage doing
  // panes.openContributionPane which calls replaceRegionSurface under the hood).
  const result = replaceRegionSurface(
    base,
    "main",
    {
      kind: "page",
      navProvenance: markNavDriven("to"),
      title: "Extensions",
      params: { contributionId: "extensions" },
      // No regionClaim: "exclusive" — this is the non-exclusive page case
    },
    ids,
  );
  return result.state;
}

function surfaceKindsInMain(state: WorkbenchLayoutState): string[] {
  return surfaceIdsInTree(state.regions.main.tree).map(
    (id) => state.surfaces[id]?.kind ?? "?",
  );
}

function activeMainSurface(state: WorkbenchLayoutState) {
  const activeSurfaceId = state.regions.main.activeSurfaceId;
  return activeSurfaceId ? state.surfaces[activeSurfaceId] : null;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("focusMainChatForLayout page-eviction guard", () => {
  it("navigating to a session when main holds a non-exclusive page evicts the page, leaving only chat", () => {
    const state = makeLayoutWithPageInMain();
    const layout = makeRealLayoutPort(state);

    // Confirm precondition: main holds a page surface.
    expect(surfaceKindsInMain(layout.state)).toContain("page");

    // Simulate the session realize path: focusMainChat is called.
    focusMainChatForLayout(layout);

    const kindsAfter = surfaceKindsInMain(layout.getState());

    // The page must be gone.
    expect(kindsAfter).not.toContain("page");
    // Main must hold exactly one chat surface.
    expect(kindsAfter).toEqual(["chat"]);
    // Main is a single leaf (no split/tab remnant of the page).
    expect(leaves(layout.getState().regions.main.tree).length).toBe(1);
  });

  it("navigating to a session when main already holds a chat is unchanged (no eviction)", () => {
    const ids = createIdFactory();
    const state = createDefaultLayout(ids); // default: main has a single locked chat
    const layout = makeRealLayoutPort(state);

    const kindsBefore = surfaceKindsInMain(layout.state);
    expect(kindsBefore).toEqual(["chat"]);

    focusMainChatForLayout(layout);

    const kindsAfter = surfaceKindsInMain(layout.getState());
    // Still only one chat — no duplication.
    expect(kindsAfter).toEqual(["chat"]);
    expect(leaves(layout.getState().regions.main.tree).length).toBe(1);
  });

  it("binds the main chat surface to the target session before session details load", () => {
    const ids = createIdFactory();
    const state = createDefaultLayout(ids);
    const layout = makeRealLayoutPort(state);

    focusMainChatForLayout(layout, "s-existing");

    expect(activeMainSurface(layout.getState())?.kind).toBe("chat");
    expect(activeMainSurface(layout.getState())?.sessionId).toBe("s-existing");
  });

  it("navigating to a session when main holds an exclusive page does NOT evict it (takeover lifecycle owns its own exit)", () => {
    const ids = createIdFactory();
    const base = createDefaultLayout(ids);
    // Open an exclusive page (e.g. settings takeover).
    const { state: withExclusivePage } = replaceRegionSurface(
      base,
      "main",
      {
        kind: "page",
        navProvenance: markNavDriven("to"),
        title: "Settings",
        params: { contributionId: "settings" },
        regionClaim: "exclusive",
        exit: { kind: "close-surface", surfaceId: "settings-page" },
      },
      ids,
    );
    const layout = makeRealLayoutPort(withExclusivePage);

    // Confirm precondition: main has an exclusive page.
    const activeSurfaceId = layout.state.regions.main.activeSurfaceId!;
    expect(layout.state.surfaces[activeSurfaceId]?.regionClaim).toBe("exclusive");

    focusMainChatForLayout(layout);

    // Must NOT be evicted — exclusive surfaces own their own lifecycle.
    expect(surfaceKindsInMain(layout.getState())).toContain("page");
    expect(layout.getState().regions.main.activeSurfaceId).toBe(activeSurfaceId);
  });

  /**
   * Back/Forward into a session from a page: same eviction should apply.
   * The session realize path (enterView "session") calls focusMainChat regardless
   * of whether it's a forward nav or a Back into a session entry.
   */
  it("Back/Forward into a session from a page evicts the page (same code path)", () => {
    const state = makeLayoutWithPageInMain();
    const layout = makeRealLayoutPort(state);

    // The enterView "session" case calls focusMainChat then loadSession.
    // We test only the focusMainChat side here.
    focusMainChatForLayout(layout);

    expect(surfaceKindsInMain(layout.getState())).not.toContain("page");
    expect(surfaceKindsInMain(layout.getState())).toEqual(["chat"]);
  });

  it("T-639: attaches egregore.session chatBinding and moves existing right or floating session chat to main without duplicating", () => {
    const ids = createIdFactory();
    const base = createDefaultLayout(ids);
    const inRight = openSurface(
      base,
      { kind: "chat", sessionId: "s-42", title: "Session 42", placement: "tab", regionAffinity: "right" },
      ids,
    );
    const layoutFromRight = makeRealLayoutPort(inRight.state);

    focusMainChatForLayout(layoutFromRight, "s-42");

    const afterRightState = layoutFromRight.getState();
    expect(surfaceIdsInTree(afterRightState.regions.main.tree)).toContain(inRight.surfaceId);
    expect(surfaceIdsInTree(afterRightState.regions.right.tree)).not.toContain(inRight.surfaceId);
    expect(afterRightState.surfaces[inRight.surfaceId]?.chatBinding).toEqual({
      resolverId: "egregore.session",
      target: { sessionId: "s-42" },
    });
    expect(
      Object.values(afterRightState.surfaces).filter((s) => s.kind === "chat" && s.sessionId === "s-42"),
    ).toHaveLength(1);

    // Floating case: dock back to main instead of opening a second chat pane.
    const floatingState = floatSurface(afterRightState, inRight.surfaceId, ids);
    const layoutFromFloat = makeRealLayoutPort(floatingState);
    focusMainChatForLayout(layoutFromFloat, "s-42");

    const afterFloatState = layoutFromFloat.getState();
    expect(afterFloatState.floating).toEqual([]);
    expect(surfaceIdsInTree(afterFloatState.regions.main.tree)).toContain(inRight.surfaceId);
    expect(
      Object.values(afterFloatState.surfaces).filter((s) => s.kind === "chat" && s.sessionId === "s-42"),
    ).toHaveLength(1);
  });

  it("T-639 (Hold 4): clears state.maximized, preserves custom title in main, and docks/restores followActiveChat", () => {
    const ids = createIdFactory();
    const base = createDefaultLayout(ids);
    const rootFollowId = base.regions.main.activeSurfaceId!;
    const logs = openSurface(
      base,
      { kind: "logs", navProvenance: markNavDriven("to"), placement: "tab", regionAffinity: "main", title: "Logs" },
      ids,
    );
    const customMainChat = openSurface(
      logs.state,
      { kind: "chat", navProvenance: markNavDriven("to"), placement: "tab", regionAffinity: "main", sessionId: "s-custom", title: "My Custom Session" },
      ids,
    );
    const maximizedLogs = maximizeSurface(customMainChat.state, logs.surfaceId);
    const layout = makeRealLayoutPort(maximizedLogs);

    // 1. Focusing custom-titled session chat already in main clears maximize and preserves custom title.
    focusMainChatForLayout(layout, "s-custom");
    let next = layout.getState();
    expect(next.maximized).toBeNull();
    expect(next.regions.main.activeSurfaceId).toBe(customMainChat.surfaceId);
    expect(next.surfaces[customMainChat.surfaceId]?.title).toBe("My Custom Session");

    // 2. Focusing followActiveChat when maximized by another surface clears maximize too.
    layout.maximizeSurface(logs.surfaceId);
    focusMainChatForLayout(layout);
    next = layout.getState();
    expect(next.maximized).toBeNull();
    expect(next.regions.main.activeSurfaceId).toBe(rootFollowId);
  });
});
