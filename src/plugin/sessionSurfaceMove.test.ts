import { describe, expect, it } from "vitest";
import {
  closeSurface,
  createDefaultLayout,
  createIdFactory,
  dockFloatingSurface,
  findSurfaceRegion,
  floatSurface,
  focusSurface,
  moveSurface,
  openSurface,
  restoreMaximizedSurface,
  restoreRegion,
  splitSurface,
  surfaceIdsInTree,
  updateSurfaceParams,
  type SurfaceOpenInput,
  type WorkbenchLayoutState,
} from "@/ui/workbench/protocol";
import { markNavDriven } from "@/ui/workbench/contracts/conformanceGate";
import { openOrMoveBoundChatSurface } from "./sessionSurfaceMove";

function makeLayoutHarness() {
  const ids = createIdFactory();
  let state: WorkbenchLayoutState = createDefaultLayout(ids);
  return {
    get state() {
      return state;
    },
    openSurface(input: SurfaceOpenInput) {
      const res = openSurface(state, input, ids);
      state = res.state;
      return res.surfaceId;
    },
    moveSurface(surfaceId: string, targetRegion: "main" | "right" | "bottom") {
      state = moveSurface(state, surfaceId, targetRegion, ids);
    },
    focusSurface(surfaceId: string) {
      state = focusSurface(state, surfaceId);
    },
    closeSurface(surfaceId: string) {
      state = closeSurface(state, surfaceId, ids);
    },
    updateSurfaceParams(surfaceId: string, params: Record<string, unknown>, options?: { title?: string }) {
      state = updateSurfaceParams(state, surfaceId, params, options);
    },
    restoreRegion(regionId: "right" | "bottom" | "left") {
      state = restoreRegion(state, regionId, ids);
    },
    restoreMaximizedSurface() {
      state = restoreMaximizedSurface(state);
    },
    dockFloatingSurface(overlayId: string, regionId: "main" | "right" | "bottom") {
      state = dockFloatingSurface(state, overlayId, regionId, ids);
    },
    float(surfaceId: string) {
      state = floatSurface(state, surfaceId, ids, { x: 40, y: 40, width: 420, height: 320 });
    },
    split(surfaceId: string, input: SurfaceOpenInput) {
      const res = splitSurface(state, surfaceId, "row", input, ids);
      state = res.state;
      return res.surfaceId;
    },
  };
}

const binding = {
  resolverId: "lens.nexus.conversation",
  target: {
    mode: "session",
    gatewayUrl: "http://127.0.0.1:4100",
    agentId: "a_ada",
    sessionId: "s_ada",
  },
  bindingRef: {
    subject: { kind: "lens.plugins.nexus.agent", id: "a_ada", label: "ada" },
    title: "ada",
  },
};

const sideChatInput: SurfaceOpenInput = {
  kind: "extension",
  extensionId: "lens.nexus",
  extensionSurfaceId: "nexus-side-chat",
  surfaceId: "extension:lens.nexus:nexus-side-chat:right:chat-ada",
  title: "ada",
  placement: "tab",
  regionAffinity: "right",
  params: {
    mode: "session",
    target: "ada",
    agentId: "a_ada",
    sessionId: "s_ada",
    gatewayUrl: "http://127.0.0.1:4100",
  },
  chatBinding: binding,
};

function allSurfaceIdsForAda(state: WorkbenchLayoutState): string[] {
  return Object.values(state.surfaces)
    .filter(
      (s) =>
        s.kind === "extension" &&
        s.extensionId === "lens.nexus" &&
        (s.extensionSurfaceId === "nexus-side-chat" ||
          s.extensionSurfaceId === "nexus-conversation"),
    )
    .map((s) => s.id);
}

describe("T-638 openOrMoveBoundChatSurface", () => {
  it("moves an open right-rail agent session into main and back to right with zero duplicates", () => {
    const layout = makeLayoutHarness();
    const sideId = layout.openSurface(sideChatInput);
    expect(findSurfaceRegion(layout.state, sideId)).toBe("right");

    // Open in main -> REAL move from right to main.
    const movedToMain = openOrMoveBoundChatSurface({
      layout,
      extensionId: "lens.nexus",
      targetRegion: "main",
      params: { ...sideChatInput.params, target: "ada-renamed" },
      chatBinding: binding,
      title: "ada-renamed",
    });
    expect(movedToMain).toBe(true);
    expect(findSurfaceRegion(layout.state, sideId)).toBe("main");
    expect(layout.state.regions.main.activeSurfaceId).toBe(sideId);
    expect(surfaceIdsInTree(layout.state.regions.right.tree)).not.toContain(sideId);
    expect(layout.state.surfaces[sideId]?.title).toBe("ada-renamed");
    expect(allSurfaceIdsForAda(layout.state)).toEqual([sideId]);

    // Open in rail -> REAL move back from main to right.
    const movedToRail = openOrMoveBoundChatSurface({
      layout,
      extensionId: "lens.nexus",
      targetRegion: "right",
      params: { ...sideChatInput.params, target: "ada-renamed" },
      chatBinding: binding,
      title: "ada-renamed",
      openInputs: [sideChatInput],
    });
    expect(movedToRail).toBe(true);
    expect(findSurfaceRegion(layout.state, sideId)).toBe("right");
    expect(layout.state.regions.right.activeSurfaceId).toBe(sideId);
    expect(surfaceIdsInTree(layout.state.regions.main.tree)).not.toContain(sideId);
    expect(allSurfaceIdsForAda(layout.state)).toEqual([sideId]);
  });

  it("moves a main singleton nexus-conversation into a bound right-rail tab without leaving a duplicate in main", () => {
    const layout = makeLayoutHarness();
    const mainConvId = layout.openSurface({
      kind: "extension",
      extensionId: "lens.nexus",
      extensionSurfaceId: "nexus-conversation",
      surfaceId: "extension:lens.nexus:nexus-conversation:main",
      title: "ada",
      placement: "tab",
      regionAffinity: "main",
      navProvenance: markNavDriven("to"),
      params: {
        mode: "session",
        target: "ada",
        agentId: "a_ada",
        sessionId: "s_ada",
        gatewayUrl: "http://127.0.0.1:4100",
      },
    });
    expect(findSurfaceRegion(layout.state, mainConvId)).toBe("main");

    const handled = openOrMoveBoundChatSurface({
      layout,
      extensionId: "lens.nexus",
      targetRegion: "right",
      params: { ...sideChatInput.params },
      chatBinding: binding,
      title: "ada",
      openInputs: [sideChatInput],
    });
    expect(handled).toBe(true);
    expect(layout.state.surfaces[mainConvId]).toBeUndefined();
    expect(findSurfaceRegion(layout.state, sideChatInput.surfaceId!)).toBe("right");
    expect(layout.state.regions.right.activeSurfaceId).toBe(sideChatInput.surfaceId);
    expect(allSurfaceIdsForAda(layout.state)).toEqual([sideChatInput.surfaceId]);
  });

  it("docks a floating session into main or right without creating duplicates", () => {
    const layout = makeLayoutHarness();
    const sideId = layout.openSurface(sideChatInput);
    layout.float(sideId);
    expect(layout.state.floating.some((f) => f.ref.surfaceId === sideId)).toBe(true);

    const movedToMain = openOrMoveBoundChatSurface({
      layout,
      extensionId: "lens.nexus",
      targetRegion: "main",
      params: { ...sideChatInput.params },
      chatBinding: binding,
      title: "ada",
    });
    expect(movedToMain).toBe(true);
    expect(layout.state.floating).toHaveLength(0);
    expect(findSurfaceRegion(layout.state, sideId)).toBe("main");
    expect(allSurfaceIdsForAda(layout.state)).toEqual([sideId]);
  });

  it("returns false when the session is not open anywhere so callers perform a normal fresh open", () => {
    const layout = makeLayoutHarness();
    expect(
      openOrMoveBoundChatSurface({
        layout,
        extensionId: "lens.nexus",
        targetRegion: "main",
        params: { ...sideChatInput.params },
        chatBinding: binding,
        title: "ada",
      }),
    ).toBe(false);
    expect(
      openOrMoveBoundChatSurface({
        layout,
        extensionId: "lens.nexus",
        targetRegion: "right",
        params: { ...sideChatInput.params },
        chatBinding: binding,
        title: "ada",
        openInputs: [sideChatInput],
      }),
    ).toBe(false);
  });

  it("refuses moving into an exclusive right rail without closing other splits or main singletons (T-638 R2)", () => {
    const layout = makeLayoutHarness();
    const exclusiveId = layout.openSurface({
      kind: "extension",
      extensionId: "lens.other",
      extensionSurfaceId: "exclusive-inspector",
      surfaceId: "extension:lens.other:exclusive-inspector:right",
      title: "Exclusive",
      placement: "tab",
      regionAffinity: "right",
      regionClaim: "exclusive",
      exit: {
        kind: "close-surface",
        surfaceId: "extension:lens.other:exclusive-inspector:right",
      },
    });
    expect(findSurfaceRegion(layout.state, exclusiveId)).toBe("right");

    const splitA = layout.openSurface({
      ...sideChatInput,
      surfaceId: "extension:lens.nexus:nexus-side-chat:main:split-a",
      regionAffinity: "main",
      navProvenance: markNavDriven("to"),
    });
    const splitB = layout.split(splitA, {
      ...sideChatInput,
      surfaceId: "extension:lens.nexus:nexus-side-chat:main:split-b",
      regionAffinity: "main",
    });
    expect(splitB).not.toBe(splitA);
    expect(findSurfaceRegion(layout.state, splitA)).toBe("main");
    expect(findSurfaceRegion(layout.state, splitB)).toBe("main");

    const moved = openOrMoveBoundChatSurface({
      layout,
      extensionId: "lens.nexus",
      targetRegion: "right",
      params: { ...sideChatInput.params },
      chatBinding: binding,
      title: "ada",
      openInputs: [sideChatInput],
    });
    expect(moved).toBe(false);
    expect(findSurfaceRegion(layout.state, splitA)).toBe("main");
    expect(findSurfaceRegion(layout.state, splitB)).toBe("main");
    expect(findSurfaceRegion(layout.state, exclusiveId)).toBe("right");
  });

  it("preserves an intentional second bound split when moving one bound pane to right rail (T-638 R2)", () => {
    const layout = makeLayoutHarness();
    const splitA = layout.openSurface({
      ...sideChatInput,
      surfaceId: "extension:lens.nexus:nexus-side-chat:main:split-a",
      regionAffinity: "main",
      navProvenance: markNavDriven("to"),
    });
    const splitB = layout.split(splitA, {
      ...sideChatInput,
      surfaceId: "extension:lens.nexus:nexus-side-chat:main:split-b",
      regionAffinity: "main",
    });
    expect(splitB).not.toBe(splitA);

    const moved = openOrMoveBoundChatSurface({
      layout,
      extensionId: "lens.nexus",
      targetRegion: "right",
      params: { ...sideChatInput.params },
      chatBinding: binding,
      title: "ada",
      openInputs: [sideChatInput],
    });
    expect(moved).toBe(true);
    expect(findSurfaceRegion(layout.state, splitA)).toBe("right");
    expect(findSurfaceRegion(layout.state, splitB)).toBe("main");
  });

  it("refuses moving an unbound main singleton into an exclusive right rail without closing main (T-638 R2)", () => {
    const layout = makeLayoutHarness();
    layout.openSurface({
      kind: "extension",
      extensionId: "lens.other",
      extensionSurfaceId: "exclusive-inspector",
      surfaceId: "extension:lens.other:exclusive-inspector:right",
      title: "Exclusive",
      placement: "tab",
      regionAffinity: "right",
      regionClaim: "exclusive",
      exit: {
        kind: "close-surface",
        surfaceId: "extension:lens.other:exclusive-inspector:right",
      },
    });
    const mainConvId = layout.openSurface({
      kind: "extension",
      extensionId: "lens.nexus",
      extensionSurfaceId: "nexus-conversation",
      surfaceId: "extension:lens.nexus:nexus-conversation:main",
      title: "ada",
      placement: "tab",
      regionAffinity: "main",
      navProvenance: markNavDriven("to"),
      params: {
        mode: "session",
        target: "ada",
        agentId: "a_ada",
        sessionId: "s_ada",
        gatewayUrl: "http://127.0.0.1:4100",
      },
    });

    const moved = openOrMoveBoundChatSurface({
      layout,
      extensionId: "lens.nexus",
      targetRegion: "right",
      params: { ...sideChatInput.params },
      chatBinding: binding,
      title: "ada",
      openInputs: [sideChatInput],
    });
    expect(moved).toBe(false);
    expect(findSurfaceRegion(layout.state, mainConvId)).toBe("main");
  });
});
