// @vitest-environment jsdom

import { afterEach, describe, expect, it } from "vitest";
import { markNavDriven } from "@/ui/workbench/contracts/conformanceGate";
import type { LayoutPort } from "@/ports";
import { setActiveViewSlotLocks } from "@/stores/workbench/layout";
import {
  closeRegion,
  createDefaultLayout,
  createIdFactory,
  defaultExit,
  dockFloatingSurface,
  floatSurface,
  focusSurface,
  maximizeSurface,
  moveSurface,
  openSurface,
  replaceRegionSurface,
  restoreMaximizedSurface,
  restoreRegion,
  surfaceIdsInTree,
  type WorkbenchLayoutState,
} from "@/ui/workbench/protocol";
import {
  dockFloatingChatRightForLayout,
  dockFloatingSurfaceRightForLayout,
} from "./WorkbenchShell";

afterEach(() => {
  setActiveViewSlotLocks({});
});

function makeRealLayoutPort(initialState: WorkbenchLayoutState): LayoutPort & {
  getState(): WorkbenchLayoutState;
} {
  const ids = createIdFactory(500);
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
    moveSurface(surfaceId, regionId, placement) {
      state = moveSurface(state, surfaceId, regionId, ids, placement);
    },
    floatSurface(surfaceId) {
      state = floatSurface(state, surfaceId, ids);
    },
    dockFloatingSurface(overlayId, targetRegion) {
      state = dockFloatingSurface(state, overlayId, targetRegion, ids);
    },
    restoreRegion(regionId) {
      state = restoreRegion(state, regionId, ids);
    },
    closeRegion(regionId) {
      state = closeRegion(state, regionId);
    },
    restoreLayout(s) {
      state = s;
    },
    updateSurfaceParams() {},
    convertSurface() {
      return "";
    },
    splitSurface() {
      return "";
    },
    closeSurface() {},
    resizeSplit() {},
    maximizeSurface(surfaceId) {
      state = maximizeSurface(state, surfaceId);
    },
    restoreMaximizedSurface() {
      state = restoreMaximizedSurface(state);
    },
    openRegion() {},
    cleanTransientRegions() {},
    collapseRegion() {},
    resizeRegion() {},
    openFloatingSurface() {
      return "";
    },
    focusFloatingSurface() {},
    moveFloatingOverlay() {},
    closeFloatingSurface() {},
    snapSurface() {},
  };
}

describe("WorkbenchShell dock-right helpers", () => {
  it("dockFloatingChatRightForLayout moves an already-open locked main session chat to right without duplicating", () => {
    const ids = createIdFactory();
    const base = createDefaultLayout(ids);
    const inMain = replaceRegionSurface(
      base,
      "main",
      {
        kind: "chat",
        navProvenance: markNavDriven("to"),
        sessionId: "s-42",
        title: "Session 42",
        chatBinding: {
          resolverId: "egregore.session",
          target: { sessionId: "s-42" },
        },
      },
      ids,
    );
    expect(inMain.state.surfaces[inMain.surfaceId]?.closePolicy).toBe("locked");
    const layout = makeRealLayoutPort(inMain.state);

    dockFloatingChatRightForLayout(layout, { id: "s-42", title: "Session 42" });

    const next = layout.getState();
    expect(surfaceIdsInTree(next.regions.right.tree)).toContain(inMain.surfaceId);
    expect(surfaceIdsInTree(next.regions.main.tree)).not.toContain(inMain.surfaceId);
    expect(next.regions.right.activeSurfaceId).toBe(inMain.surfaceId);
    expect(next.surfaces[inMain.surfaceId]?.closePolicy).toBe("close-region-if-last");
    // main remains safe via ensureMainInvariant with an empty root chat.
    expect(surfaceIdsInTree(next.regions.main.tree)).toHaveLength(1);
    expect(
      Object.values(next.surfaces).filter(
        (s) => s.kind === "chat" && s.sessionId === "s-42",
      ),
    ).toHaveLength(1);
  });

  it("dockFloatingChatRightForLayout docks a floating session chat overlay into right without duplicating", () => {
    const ids = createIdFactory();
    const base = createDefaultLayout(ids);
    const opened = openSurface(
      base,
      {
        kind: "chat",
        navProvenance: markNavDriven("to"),
        placement: "tab",
        regionAffinity: "main",
        sessionId: "s-42",
        title: "Session 42",
      },
      ids,
    );
    const floated = floatSurface(opened.state, opened.surfaceId, ids);
    expect(floated.floating.map((f) => f.ref.surfaceId)).toContain(opened.surfaceId);

    const layout = makeRealLayoutPort(floated);
    dockFloatingChatRightForLayout(layout, { id: "s-42", title: "Session 42" });

    const next = layout.getState();
    expect(next.floating).toEqual([]);
    expect(surfaceIdsInTree(next.regions.right.tree)).toContain(opened.surfaceId);
    expect(
      Object.values(next.surfaces).filter(
        (s) => s.kind === "chat" && s.sessionId === "s-42",
      ),
    ).toHaveLength(1);
  });

  it("dockFloatingSurfaceRightForLayout moves an existing main-tab Nexus conversation to right and docks floating pop-outs cleanly", () => {
    const ids = createIdFactory();
    const base = createDefaultLayout(ids);
    const specialistBinding = {
      resolverId: "lens.nexus.conversation",
      target: {
        mode: "session",
        gatewayUrl: "http://127.0.0.1:4100",
        agentId: "a_alpha",
        sessionId: "s_1",
      },
    } as const;
    const opened = openSurface(
      base,
      {
        kind: "extension",
        navProvenance: markNavDriven("to"),
        placement: "tab",
        regionAffinity: "main",
        extensionId: "lens.nexus",
        extensionSurfaceId: "nexus-conversation",
        title: "alpha",
        params: {
          mode: "session",
          target: "alpha",
          gatewayUrl: "http://127.0.0.1:4100",
          agentId: "a_alpha",
          sessionId: "s_1",
        },
        chatBinding: specialistBinding,
      },
      ids,
    );
    const specialistSurface = opened.state.surfaces[opened.surfaceId]!;
    const layout = makeRealLayoutPort(opened.state);

    // 1. Existing in main (behind another tab) -> moves to right with zero duplicates.
    dockFloatingSurfaceRightForLayout(layout, {
      key: `surface:${specialistSurface.id}`,
      title: "alpha",
      subtitle: null,
      surface: specialistSurface,
    });

    let next = layout.getState();
    expect(surfaceIdsInTree(next.regions.right.tree)).toContain(specialistSurface.id);
    expect(surfaceIdsInTree(next.regions.main.tree)).not.toContain(specialistSurface.id);
    expect(
      Object.values(next.surfaces).filter(
        (s) => s.extensionSurfaceId === "nexus-conversation" && s.params?.agentId === "a_alpha",
      ),
    ).toHaveLength(1);

    // 2. Preserved in closed right region -> restores right and focuses it.
    layout.closeRegion("right");
    expect(layout.getState().regions.right.mode).toBe("closed");
    dockFloatingSurfaceRightForLayout(layout, {
      key: `surface:${specialistSurface.id}`,
      title: "alpha",
      subtitle: null,
      surface: specialistSurface,
    });
    next = layout.getState();
    expect(next.regions.right.mode).toBe("open");
    expect(next.regions.right.activeSurfaceId).toBe(specialistSurface.id);

    // 3. Popped out to floating -> docks back into right with zero duplicates.
    layout.floatSurface(specialistSurface.id);
    expect(layout.getState().floating.map((f) => f.ref.surfaceId)).toContain(specialistSurface.id);
    dockFloatingSurfaceRightForLayout(layout, {
      key: `surface:${specialistSurface.id}`,
      title: "alpha",
      subtitle: null,
      surface: specialistSurface,
    });
    next = layout.getState();
    expect(next.floating).toEqual([]);
    expect(surfaceIdsInTree(next.regions.right.tree)).toContain(specialistSurface.id);
    expect(
      Object.values(next.surfaces).filter(
        (s) => s.extensionSurfaceId === "nexus-conversation" && s.params?.agentId === "a_alpha",
      ),
    ).toHaveLength(1);
  });

  it("returns false and leaves layout untouched when right rail is locked-closed or holds an exclusive occupant", () => {
    const ids = createIdFactory();
    const base = createDefaultLayout(ids);
    const inMain = openSurface(
      base,
      {
        kind: "chat",
        navProvenance: markNavDriven("to"),
        placement: "tab",
        regionAffinity: "main",
        sessionId: "s-42",
        title: "Session 42",
      },
      ids,
    );

    // (a) locked-closed right rail: returns false, nothing moved or opened.
    setActiveViewSlotLocks({ right: { mode: "locked-closed" } });
    const lockedLayout = makeRealLayoutPort(inMain.state);
    expect(
      dockFloatingChatRightForLayout(lockedLayout, { id: "s-42", title: "Session 42" }),
    ).toBe(false);
    expect(lockedLayout.getState().regions.right.mode).toBe("closed");
    expect(lockedLayout.getState().regions.right.previousTree ?? null).toBeNull();
    expect(surfaceIdsInTree(lockedLayout.getState().regions.main.tree)).toContain(inMain.surfaceId);

    // Floating overlay must also refuse without stashing into right.previousTree.
    const floated = floatSurface(inMain.state, inMain.surfaceId, ids);
    const lockedFloatLayout = makeRealLayoutPort(floated);
    expect(
      dockFloatingChatRightForLayout(lockedFloatLayout, { id: "s-42", title: "Session 42" }),
    ).toBe(false);
    expect(lockedFloatLayout.getState().floating).toHaveLength(1);
    expect(lockedFloatLayout.getState().regions.right.mode).toBe("closed");

    // (b) exclusive occupant in right rail: returns false, exclusive occupant untouched.
    setActiveViewSlotLocks({});
    const withExclusiveRight = openSurface(
      inMain.state,
      {
        kind: "page",
        title: "Exclusive Inspector",
        regionAffinity: "right",
        regionClaim: "exclusive",
        exit: defaultExit({ claimKind: "takeover-view", viewId: "excl" }),
      },
      ids,
    );
    const exclusiveLayout = makeRealLayoutPort(withExclusiveRight.state);
    expect(
      dockFloatingChatRightForLayout(exclusiveLayout, { id: "s-42", title: "Session 42" }),
    ).toBe(false);
    expect(surfaceIdsInTree(exclusiveLayout.getState().regions.right.tree)).toEqual([
      withExclusiveRight.surfaceId,
    ]);
    expect(surfaceIdsInTree(exclusiveLayout.getState().regions.main.tree)).toContain(
      inMain.surfaceId,
    );
  });

  it("clears state.maximized when docking and reuses unbound extension surface despite synthetic floating-last-chat id", () => {
    const ids = createIdFactory();
    const base = createDefaultLayout(ids);
    const otherMain = openSurface(
      base,
      {
        kind: "logs",
        navProvenance: markNavDriven("to"),
        placement: "tab",
        regionAffinity: "main",
        title: "Logs",
      },
      ids,
    );
    const unboundOps = openSurface(
      otherMain.state,
      {
        kind: "extension",
        navProvenance: markNavDriven("to"),
        placement: "tab",
        regionAffinity: "main",
        extensionId: "lens.nexus",
        extensionSurfaceId: "nexus-conversation",
        title: "# ops",
        params: { mode: "thread", target: "ops" },
      },
      ids,
    );
    const maxedState = maximizeSurface(unboundOps.state, otherMain.surfaceId);
    expect(maxedState.maximized?.surfaceId).toBe(otherMain.surfaceId);
    const layout = makeRealLayoutPort(maxedState);

    // Dock using a synthetic floating-last-chat id (as fallbackLastChatTarget builds).
    const opsSurface = maxedState.surfaces[unboundOps.surfaceId]!;
    const ok = dockFloatingSurfaceRightForLayout(layout, {
      key: "extension:lens.nexus:nexus-conversation:ops",
      title: "# ops",
      subtitle: null,
      surface: {
        ...opsSurface,
        id: "floating-last-chat:ops",
      },
    });

    expect(ok).toBe(true);
    const next = layout.getState();
    expect(next.maximized).toBeNull();
    expect(surfaceIdsInTree(next.regions.right.tree)).toContain(unboundOps.surfaceId);
    expect(surfaceIdsInTree(next.regions.main.tree)).not.toContain(unboundOps.surfaceId);
    expect(
      Object.values(next.surfaces).filter(
        (s) => s.extensionSurfaceId === "nexus-conversation" && s.params?.target === "ops",
      ),
    ).toHaveLength(1);
  });
});
