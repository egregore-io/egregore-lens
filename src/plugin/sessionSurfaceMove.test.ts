// @vitest-environment jsdom
import { createElement } from "react";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import { registerBundledExtension, unregisterExtension } from "@/stores/extensions/extensionHost";
import { SessionStoreProvider } from "@/stores/session/sessions";
import { SettingsProvider } from "@/stores/workbench/appChrome";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import {
  LayoutMaxProvider,
  LayoutStoreProvider,
  setActiveViewSlotLocks,
  useLayoutPort,
} from "@/stores/workbench/layout";
import {
  NavigationProvider,
  useNavigation,
  type Navigation,
} from "@/stores/workbench/navigation/NavigationProvider";
import { WindowStoreProvider } from "@/stores/workbench/windows";
import {
  closeFloatingSurface,
  closeSurface,
  createDefaultLayout,
  createIdFactory,
  defaultExit,
  dockFloatingSurface,
  findSurfaceRegion,
  floatSurface,
  focusSurface,
  moveSurface,
  openSurface,
  registerChatPaneBindingResolver,
  restoreMaximizedSurface,
  restoreRegion,
  splitSurface,
  surfaceIdsInTree,
  updateSurfaceParams,
  type SurfaceOpenInput,
  type WorkbenchLayoutState,
} from "@/ui/workbench/protocol";
import { markNavDriven } from "@/ui/workbench/contracts/conformanceGate";
import type { LayoutPort } from "@/ports/layout/LayoutPort";
import { PluginNavBridge } from "./registerManifestPlugins";
import { openOrMoveBoundChatSurface } from "./sessionSurfaceMove";

afterEach(() => {
  cleanup();
  setActiveViewSlotLocks({});
  unregisterExtension("lens.nexus");
});

function makeLayoutHarness() {
  const ids = createIdFactory();
  let state: WorkbenchLayoutState = createDefaultLayout(ids);
  return {
    get state() {
      return state;
    },
    getState() {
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
    closeFloatingSurface(overlayId: string) {
      state = closeFloatingSurface(state, overlayId, ids);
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
    agentId: "a_alpha",
    sessionId: "s_alpha",
  },
  bindingRef: {
    subject: { kind: "lens.plugins.nexus.agent", id: "a_alpha", label: "alpha" },
    title: "alpha",
  },
};

const sideChatInput: SurfaceOpenInput = {
  kind: "extension",
  extensionId: "lens.nexus",
  extensionSurfaceId: "nexus-side-chat",
  surfaceId: "extension:lens.nexus:nexus-side-chat:right:chat-alpha",
  title: "alpha",
  placement: "tab",
  regionAffinity: "right",
  params: {
    mode: "session",
    target: "alpha",
    agentId: "a_alpha",
    sessionId: "s_alpha",
    gatewayUrl: "http://127.0.0.1:4100",
  },
  chatBinding: binding,
};

function allSurfaceIdsForSpecialist(state: WorkbenchLayoutState): string[] {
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

describe("openOrMoveBoundChatSurface", () => {
  it("moves an open right-rail agent session into main and back to right with zero duplicates", () => {
    const layout = makeLayoutHarness();
    const sideId = layout.openSurface(sideChatInput);
    expect(findSurfaceRegion(layout.state, sideId)).toBe("right");

    // Open in main -> REAL move from right to main.
    const movedToMain = openOrMoveBoundChatSurface({
      layout,
      extensionId: "lens.nexus",
      targetRegion: "main",
      params: { ...sideChatInput.params, target: "alpha-renamed" },
      chatBinding: binding,
      title: "alpha-renamed",
    });
    expect(movedToMain).toBe("moved");
    expect(findSurfaceRegion(layout.state, sideId)).toBe("main");
    expect(layout.state.regions.main.activeSurfaceId).toBe(sideId);
    expect(surfaceIdsInTree(layout.state.regions.right.tree)).not.toContain(sideId);
    expect(layout.state.surfaces[sideId]?.title).toBe("alpha-renamed");
    expect(allSurfaceIdsForSpecialist(layout.state)).toEqual([sideId]);

    // Open in rail -> REAL move back from main to right.
    const movedToRail = openOrMoveBoundChatSurface({
      layout,
      extensionId: "lens.nexus",
      targetRegion: "right",
      params: { ...sideChatInput.params, target: "alpha-renamed" },
      chatBinding: binding,
      title: "alpha-renamed",
      openInputs: [sideChatInput],
    });
    expect(movedToRail).toBe("moved");
    expect(findSurfaceRegion(layout.state, sideId)).toBe("right");
    expect(layout.state.regions.right.activeSurfaceId).toBe(sideId);
    expect(surfaceIdsInTree(layout.state.regions.main.tree)).not.toContain(sideId);
    expect(allSurfaceIdsForSpecialist(layout.state)).toEqual([sideId]);
  });

  it("moves a main singleton nexus-conversation into a bound right-rail tab without leaving a duplicate in main", () => {
    const layout = makeLayoutHarness();
    const mainConvId = layout.openSurface({
      kind: "extension",
      extensionId: "lens.nexus",
      extensionSurfaceId: "nexus-conversation",
      surfaceId: "extension:lens.nexus:nexus-conversation:main",
      title: "alpha",
      placement: "tab",
      regionAffinity: "main",
      navProvenance: markNavDriven("to"),
      params: {
        mode: "session",
        target: "alpha",
        agentId: "a_alpha",
        sessionId: "s_alpha",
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
      title: "alpha",
      openInputs: [sideChatInput],
    });
    expect(handled).toBe("moved");
    expect(layout.state.surfaces[mainConvId]).toBeUndefined();
    expect(findSurfaceRegion(layout.state, sideChatInput.surfaceId!)).toBe("right");
    expect(layout.state.regions.right.activeSurfaceId).toBe(sideChatInput.surfaceId);
    expect(allSurfaceIdsForSpecialist(layout.state)).toEqual([sideChatInput.surfaceId]);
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
      title: "alpha",
    });
    expect(movedToMain).toBe("moved");
    expect(layout.state.floating).toHaveLength(0);
    expect(findSurfaceRegion(layout.state, sideId)).toBe("main");
    expect(allSurfaceIdsForSpecialist(layout.state)).toEqual([sideId]);
  });

  it("returns not-found when the session is not open anywhere so callers perform a normal fresh open", () => {
    const layout = makeLayoutHarness();
    expect(
      openOrMoveBoundChatSurface({
        layout,
        extensionId: "lens.nexus",
        targetRegion: "main",
        params: { ...sideChatInput.params },
        chatBinding: binding,
        title: "alpha",
      }),
    ).toBe("not-found");
    expect(
      openOrMoveBoundChatSurface({
        layout,
        extensionId: "lens.nexus",
        targetRegion: "right",
        params: { ...sideChatInput.params },
        chatBinding: binding,
        title: "alpha",
        openInputs: [sideChatInput],
      }),
    ).toBe("not-found");
  });

  it("refuses moving into an exclusive right rail without closing other splits or main singletons", () => {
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
      title: "alpha",
      openInputs: [sideChatInput],
    });
    expect(moved).toBe("refused");
    expect(findSurfaceRegion(layout.state, splitA)).toBe("main");
    expect(findSurfaceRegion(layout.state, splitB)).toBe("main");
    expect(findSurfaceRegion(layout.state, exclusiveId)).toBe("right");
  });

  it("preserves an intentional second bound split when moving one bound pane to right rail", () => {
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
      title: "alpha",
      openInputs: [sideChatInput],
    });
    expect(moved).toBe("moved");
    expect(findSurfaceRegion(layout.state, splitA)).toBe("right");
    expect(findSurfaceRegion(layout.state, splitB)).toBe("main");
  });

  it("refuses moving an unbound main singleton into an exclusive right rail without closing main", () => {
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
      title: "alpha",
      placement: "tab",
      regionAffinity: "main",
      navProvenance: markNavDriven("to"),
      params: {
        mode: "session",
        target: "alpha",
        agentId: "a_alpha",
        sessionId: "s_alpha",
        gatewayUrl: "http://127.0.0.1:4100",
      },
    });

    const moved = openOrMoveBoundChatSurface({
      layout,
      extensionId: "lens.nexus",
      targetRegion: "right",
      params: { ...sideChatInput.params },
      chatBinding: binding,
      title: "alpha",
      openInputs: [sideChatInput],
    });
    expect(moved).toBe("refused");
    expect(findSurfaceRegion(layout.state, mainConvId)).toBe("main");
  });

  it("verifies refused moves via getState() on a snapshot-shaped LayoutPort without mutating or focusing source (Hold 1)", () => {
    const ids = createIdFactory();
    let liveState = createDefaultLayout(ids);
    const opened = openSurface(
      liveState,
      {
        ...sideChatInput,
        surfaceId: "extension:lens.nexus:nexus-side-chat:main:bound-a",
        regionAffinity: "main",
        navProvenance: markNavDriven("to"),
      },
      ids,
    );
    liveState = opened.state;
    const frozenSnapshot = liveState; // Frozen React render snapshot: NEVER changes synchronously.

    const updateSurfaceParamsSpy = vi.fn((surfaceId: string, params: Record<string, unknown>, options?: { title?: string }) => {
      liveState = updateSurfaceParams(liveState, surfaceId, params, options);
    });
    const closeSurfaceSpy = vi.fn((surfaceId: string) => {
      liveState = closeSurface(liveState, surfaceId, ids);
    });
    const closeFloatingSurfaceSpy = vi.fn((overlayId: string) => {
      liveState = closeFloatingSurface(liveState, overlayId, ids);
    });
    const focusSurfaceSpy = vi.fn((surfaceId: string) => {
      liveState = focusSurface(liveState, surfaceId);
    });

    const snapshotPort = {
      state: frozenSnapshot,
      getState: () => liveState,
      openSurface: vi.fn(() => ""),
      moveSurface: vi.fn((_surfaceId: string, _targetRegion: "main" | "right" | "bottom") => {
        // Simulate locked-closed right rail refusal in layoutStore.tsx: no-op on liveState!
      }),
      focusSurface: focusSurfaceSpy,
      closeSurface: closeSurfaceSpy,
      closeFloatingSurface: closeFloatingSurfaceSpy,
      updateSurfaceParams: updateSurfaceParamsSpy,
      restoreRegion: vi.fn(),
      restoreMaximizedSurface: vi.fn(),
      dockFloatingSurface: vi.fn(),
    } as unknown as Pick<
      LayoutPort,
      | "state"
      | "getState"
      | "openSurface"
      | "moveSurface"
      | "focusSurface"
      | "closeSurface"
      | "closeFloatingSurface"
      | "updateSurfaceParams"
      | "restoreRegion"
      | "restoreMaximizedSurface"
      | "dockFloatingSurface"
    >;

    const outcome = openOrMoveBoundChatSurface({
      layout: snapshotPort,
      extensionId: "lens.nexus",
      targetRegion: "right",
      params: { ...sideChatInput.params, target: "alpha-renamed" },
      chatBinding: binding,
      title: "alpha-renamed",
      openInputs: [sideChatInput],
    });

    expect(outcome).toBe("refused");
    expect(updateSurfaceParamsSpy).not.toHaveBeenCalled();
    expect(closeSurfaceSpy).not.toHaveBeenCalled();
    expect(focusSurfaceSpy).not.toHaveBeenCalled();
    expect(liveState.surfaces[opened.surfaceId]?.title).toBe("alpha");
    expect(findSurfaceRegion(liveState, opened.surfaceId)).toBe("main");
  });

  it("PluginNavBridge refuses right-rail moves into an exclusive or locked-closed rail without falling through to openSurface (Hold 1)", () => {
    const disposeResolver = registerChatPaneBindingResolver({
      id: "lens.nexus.conversation",
      resolve: (b) => ({ binding: b, chatId: "a_alpha/s_alpha" }),
    });
    registerBundledExtension(
      {
        id: "lens.nexus",
        name: "Nexus",
        description: "Test Nexus",
        status: "installed",
        Icon: () => null,
      },
      (host) => {
        host.surfaces.register({
          id: "nexus-side-chat",
          label: "Thread",
          description: "Side chat",
          preferredSlot: "right",
          preferredChrome: "inspector",
          restorableParams: ["mode", "target", "agentId", "sessionId", "gatewayUrl"],
          Render: () => null,
        });
      },
    );

    let layout!: LayoutPort;
    function Probe() {
      layout = useLayoutPort();
      return null;
    }

    const runtime = createTestRuntime();
    try {
      render(
        createElement(LensRuntimeProvider, {
          runtime,
          children: createElement(
            WorkbenchEngineProvider,
            null,
            createElement(
              WindowStoreProvider,
              null,
              createElement(
                SessionStoreProvider,
                null,
                createElement(LayoutStoreProvider, {
                  ephemeral: true,
                  children: createElement(
                    LayoutMaxProvider,
                    null,
                    createElement(
                      SettingsProvider,
                      null,
                      createElement(
                        NavigationProvider,
                        null,
                        createElement(PluginNavBridge),
                        createElement(Probe),
                      ),
                    ),
                  ),
                }),
              ),
            ),
          ),
        }),
      );

      let exclusiveRightId = "";
      let mainConvId = "";
      act(() => {
        exclusiveRightId = layout.openSurface({
          kind: "page",
          title: "Exclusive Right",
          regionAffinity: "right",
          closePolicy: "close-leaf",
          regionClaim: "exclusive",
          exit: defaultExit({ claimKind: "takeover-view", viewId: "exclusive-right" }),
        });
        mainConvId = layout.openSurface({
          kind: "extension",
          extensionId: "lens.nexus",
          extensionSurfaceId: "nexus-conversation",
          surfaceId: "extension:lens.nexus:nexus-conversation:main",
          title: "alpha",
          placement: "tab",
          regionAffinity: "main",
          navProvenance: markNavDriven("to"),
          params: { ...sideChatInput.params },
        });
      });

      // Open in rail when right rail holds an exclusive occupant: MUST NOT replace exclusiveRightId or close mainConvId.
      act(() => {
        window.dispatchEvent(
          new CustomEvent("lens:plugin-nav-open-surface", {
            detail: {
              extensionId: "lens.nexus",
              surfaceId: "nexus-side-chat",
              params: { ...sideChatInput.params },
              placement: {
                title: "alpha",
                chatBinding: binding,
                moveToRegion: true,
              },
            },
          }),
        );
      });

      const afterExclusive = layout.getState!();
      expect(findSurfaceRegion(afterExclusive, exclusiveRightId)).toBe("right");
      expect(findSurfaceRegion(afterExclusive, mainConvId)).toBe("main");
      expect(afterExclusive.surfaces[sideChatInput.surfaceId!]).toBeUndefined();

      // Locked-closed right rail: MUST NOT open side-chat or close mainConvId.
      act(() => {
        layout.closeSurface(exclusiveRightId);
        setActiveViewSlotLocks({ right: { mode: "locked-closed" } });
        window.dispatchEvent(
          new CustomEvent("lens:plugin-nav-open-surface", {
            detail: {
              extensionId: "lens.nexus",
              surfaceId: "nexus-side-chat",
              params: { ...sideChatInput.params },
              placement: {
                title: "alpha",
                chatBinding: binding,
                moveToRegion: true,
              },
            },
          }),
        );
      });

      const afterLocked = layout.getState!();
      expect(afterLocked.regions.right.mode).toBe("closed");
      expect(findSurfaceRegion(afterLocked, mainConvId)).toBe("main");
      expect(afterLocked.surfaces[sideChatInput.surfaceId!]).toBeUndefined();
    } finally {
      disposeResolver();
    }
  });

  it("moves only the active unbound main pane into right rail and keeps an intentional unbound split intact (Hold 2)", () => {
    const layout = makeLayoutHarness();
    const unboundParams = {
      mode: "session",
      target: "alpha",
      agentId: "a_alpha",
      sessionId: "s_alpha",
      gatewayUrl: "http://127.0.0.1:4100",
    };
    const mainSingletonId = layout.openSurface({
      kind: "extension",
      extensionId: "lens.nexus",
      extensionSurfaceId: "nexus-conversation",
      surfaceId: "extension:lens.nexus:nexus-conversation:main",
      title: "alpha",
      placement: "tab",
      regionAffinity: "main",
      navProvenance: markNavDriven("to"),
      params: unboundParams,
    });
    const splitUnboundId = layout.split(mainSingletonId, {
      kind: "extension",
      extensionId: "lens.nexus",
      extensionSurfaceId: "nexus-conversation",
      title: "alpha",
      placement: "tab",
      regionAffinity: "main",
      params: unboundParams,
    });
    expect(layout.state.activeSurfaceId).toBe(splitUnboundId);

    const outcome = openOrMoveBoundChatSurface({
      layout,
      extensionId: "lens.nexus",
      targetRegion: "right",
      params: { ...sideChatInput.params },
      chatBinding: binding,
      title: "alpha",
      openInputs: [sideChatInput],
    });

    expect(outcome).toBe("moved");
    // Only the active split was replaced; the independent main singleton split remains intact!
    expect(layout.state.surfaces[splitUnboundId]).toBeUndefined();
    expect(findSurfaceRegion(layout.state, mainSingletonId)).toBe("main");
    expect(findSurfaceRegion(layout.state, sideChatInput.surfaceId!)).toBe("right");
    expect(layout.state.surfaces[sideChatInput.surfaceId!]?.params?.sourceSurfaceId).toBe(
      splitUnboundId,
    );
  });

  it("moves a popped-out originally unbound main nexus-conversation into right rail without leaving a duplicate float", () => {
    const layout = makeLayoutHarness();
    const mainConvId = layout.openSurface({
      kind: "extension",
      extensionId: "lens.nexus",
      extensionSurfaceId: "nexus-conversation",
      surfaceId: "extension:lens.nexus:nexus-conversation:main",
      title: "alpha",
      placement: "tab",
      regionAffinity: "main",
      navProvenance: markNavDriven("to"),
      params: { ...sideChatInput.params },
    });
    layout.float(mainConvId);
    expect(layout.state.floating.map((f) => f.ref.surfaceId)).toEqual([mainConvId]);

    const outcome = openOrMoveBoundChatSurface({
      layout,
      extensionId: "lens.nexus",
      targetRegion: "right",
      params: { ...sideChatInput.params },
      chatBinding: binding,
      title: "alpha",
      openInputs: [sideChatInput],
    });

    expect(outcome).toBe("moved");
    expect(layout.state.floating).toHaveLength(0);
    expect(layout.state.surfaces[mainConvId]).toBeUndefined();
    expect(findSurfaceRegion(layout.state, sideChatInput.surfaceId!)).toBe("right");
    expect(layout.state.regions.right.activeSurfaceId).toBe(sideChatInput.surfaceId);
    expect(allSurfaceIdsForSpecialist(layout.state)).toEqual([sideChatInput.surfaceId]);
    expect(layout.state.surfaces[sideChatInput.surfaceId!]?.params?.sourceSurfaceId).toBe(
      mainConvId,
    );
  });

  it("refuses moving a popped-out originally unbound nexus-conversation to right rail when locked-closed or exclusive without closing the float", () => {
    // 1) Exclusive right occupant refuses and keeps floating overlay intact.
    const layoutExclusive = makeLayoutHarness();
    const exclusiveId = layoutExclusive.openSurface({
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
    const floatingConvExclusive = layoutExclusive.openSurface({
      kind: "extension",
      extensionId: "lens.nexus",
      extensionSurfaceId: "nexus-conversation",
      surfaceId: "extension:lens.nexus:nexus-conversation:main",
      title: "alpha",
      placement: "tab",
      regionAffinity: "main",
      navProvenance: markNavDriven("to"),
      params: { ...sideChatInput.params },
    });
    layoutExclusive.float(floatingConvExclusive);

    const exclusiveOutcome = openOrMoveBoundChatSurface({
      layout: layoutExclusive,
      extensionId: "lens.nexus",
      targetRegion: "right",
      params: { ...sideChatInput.params },
      chatBinding: binding,
      title: "alpha",
      openInputs: [sideChatInput],
    });
    expect(exclusiveOutcome).toBe("refused");
    expect(layoutExclusive.state.floating.map((f) => f.ref.surfaceId)).toEqual([
      floatingConvExclusive,
    ]);
    expect(findSurfaceRegion(layoutExclusive.state, exclusiveId)).toBe("right");
    expect(allSurfaceIdsForSpecialist(layoutExclusive.state)).toEqual([floatingConvExclusive]);

    // 2) Locked-closed right rail refuses and keeps floating overlay intact.
    const layoutLocked = makeLayoutHarness();
    const floatingConvLocked = layoutLocked.openSurface({
      kind: "extension",
      extensionId: "lens.nexus",
      extensionSurfaceId: "nexus-conversation",
      surfaceId: "extension:lens.nexus:nexus-conversation:main",
      title: "alpha",
      placement: "tab",
      regionAffinity: "main",
      navProvenance: markNavDriven("to"),
      params: { ...sideChatInput.params },
    });
    layoutLocked.float(floatingConvLocked);
    setActiveViewSlotLocks({ right: { mode: "locked-closed" } });

    const lockedOutcome = openOrMoveBoundChatSurface({
      layout: layoutLocked,
      extensionId: "lens.nexus",
      targetRegion: "right",
      params: { ...sideChatInput.params },
      chatBinding: binding,
      title: "alpha",
      openInputs: [sideChatInput],
    });
    expect(lockedOutcome).toBe("refused");
    expect(layoutLocked.state.floating.map((f) => f.ref.surfaceId)).toEqual([
      floatingConvLocked,
    ]);
    expect(allSurfaceIdsForSpecialist(layoutLocked.state)).toEqual([floatingConvLocked]);
  });

  it("docks a popped-out already-bound nexus-side-chat into right rail and main preserving surfaceId with zero duplicates", () => {
    // 1) Floating bound nexus-side-chat -> Open in rail
    const railLayout = makeLayoutHarness();
    const sideIdRail = railLayout.openSurface(sideChatInput);
    railLayout.float(sideIdRail);
    expect(railLayout.state.floating.map((f) => f.ref.surfaceId)).toEqual([sideIdRail]);

    const movedToRail = openOrMoveBoundChatSurface({
      layout: railLayout,
      extensionId: "lens.nexus",
      targetRegion: "right",
      params: { ...sideChatInput.params, target: "alpha-rail" },
      chatBinding: binding,
      title: "alpha-rail",
      openInputs: [sideChatInput],
    });
    expect(movedToRail).toBe("moved");
    expect(railLayout.state.floating).toHaveLength(0);
    expect(findSurfaceRegion(railLayout.state, sideIdRail)).toBe("right");
    expect(railLayout.state.surfaces[sideIdRail]?.title).toBe("alpha-rail");
    expect(allSurfaceIdsForSpecialist(railLayout.state)).toEqual([sideIdRail]);

    // 2) Floating bound nexus-side-chat -> Open in main
    const mainLayout = makeLayoutHarness();
    const sideIdMain = mainLayout.openSurface(sideChatInput);
    mainLayout.float(sideIdMain);
    expect(mainLayout.state.floating.map((f) => f.ref.surfaceId)).toEqual([sideIdMain]);

    const movedToMain = openOrMoveBoundChatSurface({
      layout: mainLayout,
      extensionId: "lens.nexus",
      targetRegion: "main",
      params: { ...sideChatInput.params, target: "alpha-main" },
      chatBinding: binding,
      title: "alpha-main",
    });
    expect(movedToMain).toBe("moved");
    expect(mainLayout.state.floating).toHaveLength(0);
    expect(findSurfaceRegion(mainLayout.state, sideIdMain)).toBe("main");
    expect(mainLayout.state.surfaces[sideIdMain]?.title).toBe("alpha-main");
    expect(allSurfaceIdsForSpecialist(mainLayout.state)).toEqual([sideIdMain]);
  });

  it("docks a popped-out originally unbound main nexus-conversation into main with no duplicate float left behind", () => {
    const layout = makeLayoutHarness();
    const mainConvId = layout.openSurface({
      kind: "extension",
      extensionId: "lens.nexus",
      extensionSurfaceId: "nexus-conversation",
      surfaceId: "extension:lens.nexus:nexus-conversation:main",
      title: "alpha",
      placement: "tab",
      regionAffinity: "main",
      navProvenance: markNavDriven("to"),
      params: { ...sideChatInput.params },
    });
    layout.float(mainConvId);
    expect(layout.state.floating.map((f) => f.ref.surfaceId)).toEqual([mainConvId]);

    const movedToMain = openOrMoveBoundChatSurface({
      layout,
      extensionId: "lens.nexus",
      targetRegion: "main",
      params: { ...sideChatInput.params, target: "alpha-docked" },
      chatBinding: binding,
      title: "alpha-docked",
    });

    expect(movedToMain).toBe("moved");
    expect(layout.state.floating).toHaveLength(0);
    expect(findSurfaceRegion(layout.state, mainConvId)).toBe("main");
    expect(layout.state.surfaces[mainConvId]?.title).toBe("alpha-docked");
    expect(allSurfaceIdsForSpecialist(layout.state)).toEqual([mainConvId]);
  });

  it.each(["unbound-conversation", "bound-side-chat"] as const)(
    "records Back/Forward navigation history when docking a floating %s into main through PluginNavBridge (regression P2)",
    async (variant) => {
      const nextAnimationFrame = () =>
        new Promise<void>((resolve) => {
          window.requestAnimationFrame(() => resolve());
        });

      const disposeResolver = registerChatPaneBindingResolver({
        id: "lens.nexus.conversation",
        resolve: (b) => ({ binding: b, chatId: "a_alpha/s_alpha" }),
      });
      registerBundledExtension(
        {
          id: "lens.nexus",
          name: "Nexus",
          description: "Test Nexus",
          status: "installed",
          Icon: () => null,
        },
        (host) => {
          host.surfaces.register({
            id: "nexus",
            label: "Nexus",
            description: "Dashboard",
            preferredSlot: "main",
            preferredChrome: "main",
            headerInset: "offset",
            restorableParams: ["view"],
            Render: () => null,
          });
          host.surfaces.register({
            id: "nexus-conversation",
            label: "Conversation",
            description: "Main chat",
            preferredSlot: "main",
            preferredChrome: "main",
            headerInset: "offset",
            restorableParams: ["mode", "target", "agentId", "sessionId", "gatewayUrl"],
            Render: () => null,
          });
          host.surfaces.register({
            id: "nexus-side-chat",
            label: "Thread",
            description: "Side chat",
            preferredSlot: "right",
            preferredChrome: "inspector",
            restorableParams: ["mode", "target", "agentId", "sessionId", "gatewayUrl"],
            Render: () => null,
          });
        },
        { source: "manifest" },
      );

      let layout!: LayoutPort;
      let navigation!: Navigation;
      function Probe() {
        layout = useLayoutPort();
        navigation = useNavigation();
        return null;
      }

      const runtime = createTestRuntime();
      try {
        render(
          createElement(LensRuntimeProvider, {
            runtime,
            children: createElement(
              WorkbenchEngineProvider,
              null,
              createElement(
                WindowStoreProvider,
                null,
                createElement(
                  SessionStoreProvider,
                  null,
                  createElement(LayoutStoreProvider, {
                    ephemeral: true,
                    children: createElement(
                      LayoutMaxProvider,
                      null,
                      createElement(
                        SettingsProvider,
                        null,
                        createElement(
                          NavigationProvider,
                          null,
                          createElement(PluginNavBridge),
                          createElement(Probe),
                        ),
                      ),
                    ),
                  }),
                ),
              ),
            ),
          }),
        );

        let dashboardId = "";
        let poppedChatId = "";
        act(() => {
          navigation.to({
            kind: "extension-surface",
            extensionId: "lens.nexus",
            extensionSurfaceId: "nexus",
            params: { view: "dashboard" },
            title: "Nexus",
          });
        });
        dashboardId = layout.getState!().regions.main.activeSurfaceId ?? "";
        expect(dashboardId).toBeTruthy();

        act(() => {
          if (variant === "unbound-conversation") {
            poppedChatId = layout.openSurface({
              kind: "extension",
              extensionId: "lens.nexus",
              extensionSurfaceId: "nexus-conversation",
              surfaceId: "extension:lens.nexus:nexus-conversation:main",
              title: "alpha",
              placement: "tab",
              regionAffinity: "main",
              navProvenance: markNavDriven("to"),
              params: { ...sideChatInput.params },
            });
          } else {
            poppedChatId = layout.openSurface(sideChatInput);
          }
          layout.floatSurface(poppedChatId);
          layout.focusSurface(dashboardId);
        });
        await act(async () => {
          await nextAnimationFrame();
        });

        expect(layout.getState!().floating.map((f) => f.ref.surfaceId)).toEqual([poppedChatId]);
        expect(layout.getState!().regions.main.activeSurfaceId).toBe(dashboardId);
        expect(navigation.canGoBack).toBe(false);

        const updatedParams = { ...sideChatInput.params, target: `alpha-${variant}` };
        const updatedTitle = `alpha-${variant}`;
        act(() => {
          window.dispatchEvent(
            new CustomEvent("lens:plugin-nav-open-surface", {
              detail: {
                extensionId: "lens.nexus",
                surfaceId: "nexus-conversation",
                params: updatedParams,
                placement: {
                  title: updatedTitle,
                  chatBinding: binding,
                  moveToRegion: true,
                },
              },
            }),
          );
        });
        await act(async () => {
          await nextAnimationFrame();
        });

        const afterDock = layout.getState!();
        expect(afterDock.floating).toHaveLength(0);
        expect(findSurfaceRegion(afterDock, poppedChatId)).toBe("main");
        expect(afterDock.regions.main.activeSurfaceId).toBe(poppedChatId);
        expect(afterDock.surfaces[poppedChatId]?.title).toBe(updatedTitle);
        expect(afterDock.surfaces[poppedChatId]?.params).toMatchObject(updatedParams);
        expect(allSurfaceIdsForSpecialist(afterDock)).toEqual([poppedChatId]);
        expect(navigation.canGoBack).toBe(true);

        // Back returns to Dashboard.
        act(() => {
          navigation.back();
        });
        await act(async () => {
          await nextAnimationFrame();
        });
        expect(layout.getState!().regions.main.activeSurfaceId).toBe(dashboardId);
        expect(navigation.canGoForward).toBe(true);

        // Forward returns to the docked chat with its updated params and title.
        act(() => {
          navigation.forward();
        });
        await act(async () => {
          await nextAnimationFrame();
        });
        const afterForward = layout.getState!();
        expect(afterForward.regions.main.activeSurfaceId).toBe(poppedChatId);
        expect(afterForward.surfaces[poppedChatId]?.title).toBe(updatedTitle);
        expect(afterForward.surfaces[poppedChatId]?.params).toMatchObject(updatedParams);
      } finally {
        disposeResolver();
        unregisterExtension("lens.nexus");
      }
    },
  );
});
