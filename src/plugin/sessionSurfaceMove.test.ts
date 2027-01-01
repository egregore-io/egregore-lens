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
  closeRegion,
  closeSurface,
  convertSurface,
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
  replaceRegionSurface,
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
import { openPanePickerTarget } from "./openPanePickerTarget";
import { openOrMoveBoundChatSurface, floatBoundChatSurface } from "./sessionSurfaceMove";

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
    closeRegion(regionId: "right" | "bottom" | "left" = "right") {
      state = closeRegion(state, regionId);
    },
    closeFloatingSurface(overlayId: string) {
      state = closeFloatingSurface(state, overlayId, ids);
    },
    updateSurfaceParams(surfaceId: string, params: Record<string, unknown>, options?: { title?: string }) {
      state = updateSurfaceParams(state, surfaceId, params, options);
    },
    replaceRegionSurface(regionId: "main" | "right" | "bottom", input: SurfaceOpenInput) {
      const res = replaceRegionSurface(state, regionId, input, ids);
      state = res.state;
      return res.surfaceId;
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
    convertSurface(surfaceId: string, input: SurfaceOpenInput) {
      const res = convertSurface(state, surfaceId, input, ids);
      state = res.state;
      return res.surfaceId;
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
    agentId: "a_ace",
    sessionId: "s_ace",
  },
  bindingRef: {
    subject: { kind: "lens.plugins.nexus.agent", id: "a_ace", label: "ace" },
    title: "ace",
  },
};

const sideChatInput: SurfaceOpenInput = {
  kind: "extension",
  extensionId: "lens.nexus",
  extensionSurfaceId: "nexus-side-chat",
  surfaceId: "extension:lens.nexus:nexus-side-chat:right:chat-ace",
  title: "ace",
  placement: "tab",
  regionAffinity: "right",
  params: {
    mode: "session",
    target: "ace",
    agentId: "a_ace",
    sessionId: "s_ace",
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

describe("Float from a project or rail row", () => {
  it("floats the exact parked session, reuses it on repeat and docks back into the rail", () => {
    const layout = makeLayoutHarness();
    const id = layout.openSurface(sideChatInput);
    layout.closeRegion("right");
    const other = layout.openSurface({
      ...sideChatInput, surfaceId: "same-name", regionAffinity: "main", navProvenance: markNavDriven("to"),
      chatBinding: { ...binding, target: { ...binding.target, sessionId: "s_other", agentId: "a_other" } },
    });
    const floats = {
      ...layout,
      floatSurface: vi.fn(layout.float),
      focusFloatingSurface: vi.fn(),
      openFloatingSurface: vi.fn(),
    };
    floatBoundChatSurface(floats, sideChatInput);
    expect(layout.state.floating.map(f => f.ref.surfaceId)).toEqual([id]);
    expect(findSurfaceRegion(layout.state, other)).toBe("main");
    const overlay = layout.state.floating[0]!;
    floatBoundChatSurface(floats, sideChatInput);
    expect(floats.focusFloatingSurface).toHaveBeenCalledWith(overlay.id);
    expect(floats.openFloatingSurface).not.toHaveBeenCalled();
    expect(floats.floatSurface).toHaveBeenCalledTimes(1);
    layout.dockFloatingSurface(overlay.id, "right");
    expect(findSurfaceRegion(layout.state, id)).toBe("right");
  });

  it("opens one fresh float only for a bound conversation", () => {
    const floats = {
      ...makeLayoutHarness(), floatSurface: vi.fn(), focusFloatingSurface: vi.fn(), openFloatingSurface: vi.fn(),
    };
    const { chatBinding: _, ...unbound } = sideChatInput;
    floatBoundChatSurface(floats, unbound);
    expect(floats.openFloatingSurface).not.toHaveBeenCalled();
    floatBoundChatSurface(floats, sideChatInput);
    expect(floats.openFloatingSurface).toHaveBeenCalledWith(sideChatInput);
  });
});

describe("a chat chosen on New pane", () => {
  const register = () => registerBundledExtension(
    { id: "lens.nexus", name: "Nexus", description: "", status: "installed", Icon: () => null },
    (host) => host.surfaces.register({
      id: "nexus-conversation", label: "Chat", description: "", listed: false, preferredSlot: "right",
      preferredChrome: "inspector", Render: () => null,
    }),
  );
  const target = { surfaceId: "nexus-conversation", title: "ace", params: { mode: "session", target: "ace" }, chatBinding: binding };
  const newPane = { kind: "picker", surfaceId: "picker", regionAffinity: "right", placement: "tab" } as const;

  it("takes the place of the page, and comes from the main area instead of standing there twice", () => {
    register();
    const layout = makeLayoutHarness();
    layout.openSurface(newPane);
    expect(openPanePickerTarget(layout as unknown as LayoutPort, "picker", "lens.nexus", target)).toBe(true);
    const [chat] = allSurfaceIdsForSpecialist(layout.state);
    expect(layout.state.regions.right.activeSurfaceId).toBe(chat);
    expect(layout.state.surfaces.picker).toBeUndefined();

    layout.moveSurface(chat!, "main");
    layout.openSurface(newPane);
    openPanePickerTarget(layout as unknown as LayoutPort, "picker", "lens.nexus", target);
    expect(allSurfaceIdsForSpecialist(layout.state)).toHaveLength(1);
    expect(findSurfaceRegion(layout.state, allSurfaceIdsForSpecialist(layout.state)[0]!)).toBe("right");
    expect(layout.state.surfaces.picker).toBeUndefined();
  });
});

describe("openOrMoveBoundChatSurface", () => {
  // (replaces "moves an open right-rail agent session into main"):
  // the rule, clicking an agent opens its main session, focused if already
  // open. An open session is focused where it lives, never moved or copied.
  it("focuses an open right-rail agent session where it is (no move), and an explicit rail open moves a main one back, with zero duplicates", () => {
    const layout = makeLayoutHarness();
    const sideId = layout.openSurface(sideChatInput);
    expect(findSurfaceRegion(layout.state, sideId)).toBe("right");

    // Open in main -> the open tab is focused in the rail, params refreshed.
    const focused = openOrMoveBoundChatSurface({
      layout,
      extensionId: "lens.nexus",
      targetRegion: "main",
      params: { ...sideChatInput.params, target: "ace-renamed" },
      chatBinding: binding,
      title: "ace-renamed",
    });
    expect(focused).toBe("moved");
    expect(findSurfaceRegion(layout.state, sideId)).toBe("right");
    expect(layout.state.regions.right.activeSurfaceId).toBe(sideId);
    expect(layout.state.activeSurfaceId).toBe(sideId);
    expect(surfaceIdsInTree(layout.state.regions.main.tree)).not.toContain(sideId);
    expect(layout.state.surfaces[sideId]?.title).toBe("ace-renamed");
    expect(allSurfaceIdsForSpecialist(layout.state)).toEqual([sideId]);

    // The user drags it into main (a tab move), then an explicit rail open
    // moves it back.
    layout.moveSurface(sideId, "main");
    expect(findSurfaceRegion(layout.state, sideId)).toBe("main");

    // Open in rail -> REAL move back from main to right.
    const movedToRail = openOrMoveBoundChatSurface({
      layout,
      extensionId: "lens.nexus",
      targetRegion: "right",
      params: { ...sideChatInput.params, target: "ace-renamed" },
      chatBinding: binding,
      title: "ace-renamed",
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
      title: "ace",
      placement: "tab",
      regionAffinity: "main",
      navProvenance: markNavDriven("to"),
      params: {
        mode: "session",
        target: "ace",
        agentId: "a_ace",
        sessionId: "s_ace",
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
      title: "ace",
      openInputs: [sideChatInput],
    });
    expect(handled).toBe("moved");
    expect(layout.state.surfaces[mainConvId]).toBeUndefined();
    expect(findSurfaceRegion(layout.state, sideChatInput.surfaceId!)).toBe("right");
    expect(layout.state.regions.right.activeSurfaceId).toBe(sideChatInput.surfaceId);
    expect(allSurfaceIdsForSpecialist(layout.state)).toEqual([sideChatInput.surfaceId]);
  });

  it.each([
    { open: "west", wanted: "east", handled: "not-found" },
    { open: undefined, wanted: "east", handled: "not-found" },
    { open: "east", wanted: undefined, handled: "not-found" },
    { open: "east", wanted: "east", handled: "moved" },
    { open: "local", wanted: undefined, handled: "moved" },
  ])("takes an open chat on computer $open for one wanted on $wanted: $handled", ({ open, wanted, handled }) => {
    const layout = makeLayoutHarness();
    const on = (node: string | undefined) => (node ? { node } : {});
    const params = { ...sideChatInput.params, ...on(wanted) };
    const chatBinding = { ...binding, target: { ...binding.target, ...on(wanted) } };
    const standing = layout.openSurface({
      kind: "extension",
      extensionId: "lens.nexus",
      extensionSurfaceId: "nexus-conversation",
      surfaceId: "extension:lens.nexus:nexus-conversation:main",
      title: "ace",
      placement: "tab",
      regionAffinity: "main",
      navProvenance: markNavDriven("to"),
      params: { ...binding.target, ...on(open) },
    });
    expect(openOrMoveBoundChatSurface({
      layout,
      extensionId: "lens.nexus",
      targetRegion: "right",
      params,
      chatBinding,
      title: "ace",
      openInputs: [{ ...sideChatInput, params, chatBinding }],
    })).toBe(handled);
    expect(!!layout.state.surfaces[standing]).toBe(handled === "not-found");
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
      title: "ace",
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
        title: "ace",
      }),
    ).toBe("not-found");
    expect(
      openOrMoveBoundChatSurface({
        layout,
        extensionId: "lens.nexus",
        targetRegion: "right",
        params: { ...sideChatInput.params },
        chatBinding: binding,
        title: "ace",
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
      title: "ace",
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
      title: "ace",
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
      title: "ace",
      placement: "tab",
      regionAffinity: "main",
      navProvenance: markNavDriven("to"),
      params: {
        mode: "session",
        target: "ace",
        agentId: "a_ace",
        sessionId: "s_ace",
        gatewayUrl: "http://127.0.0.1:4100",
      },
    });

    const moved = openOrMoveBoundChatSurface({
      layout,
      extensionId: "lens.nexus",
      targetRegion: "right",
      params: { ...sideChatInput.params },
      chatBinding: binding,
      title: "ace",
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
      params: { ...sideChatInput.params, target: "ace-renamed" },
      chatBinding: binding,
      title: "ace-renamed",
      openInputs: [sideChatInput],
    });

    expect(outcome).toBe("refused");
    expect(updateSurfaceParamsSpy).not.toHaveBeenCalled();
    expect(closeSurfaceSpy).not.toHaveBeenCalled();
    expect(focusSurfaceSpy).not.toHaveBeenCalled();
    expect(liveState.surfaces[opened.surfaceId]?.title).toBe("ace");
    expect(findSurfaceRegion(liveState, opened.surfaceId)).toBe("main");
  });

  it("PluginNavBridge refuses right-rail moves into an exclusive or locked-closed rail without falling through to openSurface (Hold 1)", () => {
    const disposeResolver = registerChatPaneBindingResolver({
      id: "lens.nexus.conversation",
      resolve: (b) => ({ binding: b, chatId: "a_ace/s_ace" }),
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
                    SettingsProvider,
                    null,
                    createElement(
                      NavigationProvider,
                      null,
                      createElement(PluginNavBridge),
                      createElement(Probe),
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
          title: "ace",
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
                title: "ace",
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
                title: "ace",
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
      target: "ace",
      agentId: "a_ace",
      sessionId: "s_ace",
      gatewayUrl: "http://127.0.0.1:4100",
    };
    const mainSingletonId = layout.openSurface({
      kind: "extension",
      extensionId: "lens.nexus",
      extensionSurfaceId: "nexus-conversation",
      surfaceId: "extension:lens.nexus:nexus-conversation:main",
      title: "ace",
      placement: "tab",
      regionAffinity: "main",
      navProvenance: markNavDriven("to"),
      params: unboundParams,
    });
    const splitUnboundId = layout.split(mainSingletonId, {
      kind: "extension",
      extensionId: "lens.nexus",
      extensionSurfaceId: "nexus-conversation",
      title: "ace",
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
      title: "ace",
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
      title: "ace",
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
      title: "ace",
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
      title: "ace",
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
      title: "ace",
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
      title: "ace",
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
      title: "ace",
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
      params: { ...sideChatInput.params, target: "ace-rail" },
      chatBinding: binding,
      title: "ace-rail",
      openInputs: [sideChatInput],
    });
    expect(movedToRail).toBe("moved");
    expect(railLayout.state.floating).toHaveLength(0);
    expect(findSurfaceRegion(railLayout.state, sideIdRail)).toBe("right");
    expect(railLayout.state.surfaces[sideIdRail]?.title).toBe("ace-rail");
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
      params: { ...sideChatInput.params, target: "ace-main" },
      chatBinding: binding,
      title: "ace-main",
    });
    expect(movedToMain).toBe("moved");
    expect(mainLayout.state.floating).toHaveLength(0);
    expect(findSurfaceRegion(mainLayout.state, sideIdMain)).toBe("main");
    expect(mainLayout.state.surfaces[sideIdMain]?.title).toBe("ace-main");
    expect(allSurfaceIdsForSpecialist(mainLayout.state)).toEqual([sideIdMain]);
  });

  it("docks a popped-out originally unbound main nexus-conversation into main with no duplicate float left behind", () => {
    const layout = makeLayoutHarness();
    const mainConvId = layout.openSurface({
      kind: "extension",
      extensionId: "lens.nexus",
      extensionSurfaceId: "nexus-conversation",
      surfaceId: "extension:lens.nexus:nexus-conversation:main",
      title: "ace",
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
      params: { ...sideChatInput.params, target: "ace-docked" },
      chatBinding: binding,
      title: "ace-docked",
    });

    expect(movedToMain).toBe("moved");
    expect(layout.state.floating).toHaveLength(0);
    expect(findSurfaceRegion(layout.state, mainConvId)).toBe("main");
    expect(layout.state.surfaces[mainConvId]?.title).toBe("ace-docked");
    expect(allSurfaceIdsForSpecialist(layout.state)).toEqual([mainConvId]);
  });

  it.each(["unbound-conversation", "bound-side-chat"] as const)(
    // a floating BOUND chat is the same thing already open, so it is
    // focused where it floats (not docked; main and history unchanged). The
    // unbound legacy conversation still docks into main and records history.
    "opening a floating %s through PluginNavBridge: unbound docks into main and records Back/Forward; bound is focused in its float",
    async (variant) => {
      const nextAnimationFrame = () =>
        new Promise<void>((resolve) => {
          window.requestAnimationFrame(() => resolve());
        });

      const disposeResolver = registerChatPaneBindingResolver({
        id: "lens.nexus.conversation",
        resolve: (b) => ({ binding: b, chatId: "a_ace/s_ace" }),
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
                      SettingsProvider,
                      null,
                      createElement(
                        NavigationProvider,
                        null,
                        createElement(PluginNavBridge),
                        createElement(Probe),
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
              title: "ace",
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

        const updatedParams = { ...sideChatInput.params, target: `ace-${variant}` };
        const updatedTitle = `ace-${variant}`;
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
        if (variant === "bound-side-chat") {
          // Replaces the docking assertions for the bound chat.
          expect(afterDock.floating.map((f) => f.ref.surfaceId)).toEqual([poppedChatId]);
          expect(afterDock.activeSurfaceId).toBe(poppedChatId);
          expect(afterDock.regions.main.activeSurfaceId).toBe(dashboardId);
          expect(afterDock.surfaces[poppedChatId]?.title).toBe(updatedTitle);
          expect(afterDock.surfaces[poppedChatId]?.params).toMatchObject(updatedParams);
          expect(allSurfaceIdsForSpecialist(afterDock)).toEqual([poppedChatId]);
          expect(navigation.canGoBack).toBe(false);
          return;
        }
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

  it("replaces Nexus Home's exclusive nexus-pane companion when opening a DM in the right rail from Nexus Home while keeping main and nav history intact", async () => {
    const nextAnimationFrame = () =>
      new Promise<void>((resolve) => {
        window.requestAnimationFrame(() => resolve());
      });

    const dmBinding = {
      resolverId: "lens.nexus.conversation",
      target: {
        mode: "dm",
        target: "echo@echo-fixture",
        gatewayUrl: "http://127.0.0.1:4100",
        agentId: "a_echo",
        sessionId: "s_echo",
        node: "echo-fixture",
      },
      bindingRef: {
        subject: {
          kind: "lens.plugins.nexus.dm",
          id: "echo@echo-fixture",
          label: "@echo@echo-fixture",
        },
        title: "echo@echo-fixture",
      },
    };

    const disposeResolver = registerChatPaneBindingResolver({
      id: "lens.nexus.conversation",
      resolve: (b) => ({ binding: b, chatId: "dm:echo@echo-fixture" }),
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
          label: "Nexus",
          description: "Conversation",
          preferredSlot: "main",
          preferredChrome: "main",
          headerInset: "under",
          presentation: "chat",
          restorableParams: ["mode", "target", "agentId", "sessionId", "gatewayUrl", "node"],
          Render: () => null,
        });
        host.surfaces.register({
          id: "nexus-pane",
          label: "Nexus",
          description: "Members",
          preferredSlot: "right",
          preferredChrome: "inspector",
          regionClaim: "exclusive",
          companionOf: "nexus",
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
                    SettingsProvider,
                    null,
                    createElement(
                      NavigationProvider,
                      null,
                      createElement(PluginNavBridge),
                      createElement(Probe),
                    ),
                  ),
                }),
              ),
            ),
          ),
        }),
      );

      act(() => {
        navigation.to({
          kind: "extension-surface",
          extensionId: "lens.nexus",
          extensionSurfaceId: "nexus",
          params: {},
          title: "Nexus",
        });
        layout.openSurface({
          kind: "extension",
          extensionId: "lens.nexus",
          extensionSurfaceId: "nexus-pane",
          surfaceId: "extension:lens.nexus:nexus-pane:right",
          title: "Nexus",
          placement: "tab",
          regionAffinity: "right",
          regionClaim: "exclusive",
          companionOf: { extensionId: "lens.nexus", extensionSurfaceId: "nexus" },
          exit: { kind: "close-surface", surfaceId: "extension:lens.nexus:nexus-pane:right" },
        });
      });
      await act(async () => {
        await nextAnimationFrame();
      });

      const beforeState = layout.getState!();
      const mainHomeId = beforeState.regions.main.activeSurfaceId ?? "";
      const companionId = beforeState.regions.right.activeSurfaceId ?? "";
      expect(beforeState.surfaces[mainHomeId]?.extensionSurfaceId).toBe("nexus");
      expect(beforeState.regions.right.mode).toBe("open");
      expect(beforeState.surfaces[companionId]).toMatchObject({
        extensionId: "lens.nexus",
        extensionSurfaceId: "nexus-pane",
        regionClaim: "exclusive",
        companionOf: { extensionId: "lens.nexus", extensionSurfaceId: "nexus" },
      });
      expect(navigation.canGoBack).toBe(false);

      const dmParams = {
        mode: "dm",
        target: "echo@echo-fixture",
        agentId: "a_echo",
        sessionId: "s_echo",
        node: "echo-fixture",
        gatewayUrl: "http://127.0.0.1:4100",
      };
      act(() => {
        window.dispatchEvent(
          new CustomEvent("lens:plugin-nav-open-surface", {
            detail: {
              extensionId: "lens.nexus",
              surfaceId: "nexus-conversation",
              params: dmParams,
              placement: {
                title: "echo@echo-fixture",
                chatBinding: dmBinding,
                regionAffinity: "right",
                moveToRegion: true,
              },
            },
          }),
        );
      });
      await act(async () => {
        await nextAnimationFrame();
      });

      const afterState = layout.getState!();
      const rightDmId = afterState.regions.right.activeSurfaceId ?? "";
      expect(afterState.regions.right.mode).toBe("open");
      expect(afterState.surfaces[companionId]).toBeUndefined();
      expect(surfaceIdsInTree(afterState.regions.right.tree)).toEqual([rightDmId]);
      expect(afterState.surfaces[rightDmId]).toMatchObject({
        kind: "extension",
        extensionId: "lens.nexus",
        extensionSurfaceId: "nexus-conversation",
        regionAffinity: "right",
        title: "echo@echo-fixture",
        params: dmParams,
      });
      expect(afterState.regions.main.activeSurfaceId).toBe(mainHomeId);
      expect(afterState.surfaces[mainHomeId]?.extensionSurfaceId).toBe("nexus");
      expect(navigation.canGoBack).toBe(false);
    } finally {
      disposeResolver();
      unregisterExtension("lens.nexus");
    }
  });

  it.each([false, true])(
    "replaces the Nexus Home companion during a bound move without leaving stale previousTree (right rail closed: %s)",
    (closed) => {
      const layout = makeLayoutHarness();
      const homeId = layout.openSurface({
        kind: "extension",
        extensionId: "lens.nexus",
        extensionSurfaceId: "nexus",
        surfaceId: "extension:lens.nexus:nexus:main",
        title: "Nexus",
        placement: "tab",
        regionAffinity: "main",
        navProvenance: markNavDriven("to"),
        params: {},
      });
      const companionId = layout.openSurface({
        kind: "extension",
        extensionId: "lens.nexus",
        extensionSurfaceId: "nexus-pane",
        surfaceId: "extension:lens.nexus:nexus-pane:right",
        title: "Nexus",
        placement: "tab",
        regionAffinity: "right",
        regionClaim: "exclusive",
        companionOf: { extensionId: "lens.nexus", extensionSurfaceId: "nexus" },
        exit: { kind: "close-surface", surfaceId: "extension:lens.nexus:nexus-pane:right" },
      });
      const dmParams = { ...sideChatInput.params, mode: "dm", target: "ace@test-peer", node: "test-peer" };
      const dmBinding = {
        resolverId: "lens.nexus.conversation",
        target: dmParams,
        bindingRef: { subject: { kind: "lens.plugins.nexus.dm", id: "ace@test-peer" } },
      };
      const dmConvInput: SurfaceOpenInput = {
        kind: "extension",
        extensionId: "lens.nexus",
        extensionSurfaceId: "nexus-conversation",
        surfaceId: "extension:lens.nexus:nexus-conversation:right:chat-ace",
        title: "ace",
        placement: "tab",
        regionAffinity: "right",
        params: dmParams,
        chatBinding: dmBinding,
      };
      const floatingDmId = layout.openSurface({
        ...dmConvInput,
        surfaceId: "extension:lens.nexus:nexus-conversation:main:chat-ace",
        regionAffinity: "main",
        navProvenance: markNavDriven("to"),
      });
      layout.float(floatingDmId);
      layout.focusSurface(homeId);
      expect(findSurfaceRegion(layout.state, homeId)).toBe("main");
      expect(findSurfaceRegion(layout.state, companionId)).toBe("right");
      if (closed) {
        layout.closeRegion("right");
        expect(surfaceIdsInTree(layout.state.regions.right.previousTree ?? null)).toContain(companionId);
      }

      const outcome = openOrMoveBoundChatSurface({
        layout,
        extensionId: "lens.nexus",
        targetRegion: "right",
        params: dmParams,
        chatBinding: dmBinding,
        title: "ace",
        openInputs: [dmConvInput],
      });

      expect(outcome).toBe("moved");
      expect(layout.state.floating).toHaveLength(0);
      expect(findSurfaceRegion(layout.state, floatingDmId)).toBe("right");
      expect(layout.state.regions.right.activeSurfaceId).toBe(floatingDmId);
      expect(findSurfaceRegion(layout.state, homeId)).toBe("main");
      expect(layout.state.regions.main.activeSurfaceId).toBe(homeId);
      expect(surfaceIdsInTree(layout.state.regions.right.previousTree ?? null)).not.toContain(companionId);
      expect(layout.state.surfaces[companionId]).toBeUndefined();

      // Moving a second DM must tab alongside DM A rather than evicting DM A.
      const secondParams = {
        ...dmParams,
        target: "second@test-peer",
        agentId: "second-agent",
        sessionId: "second-session",
      };
      const secondBinding = {
        ...dmBinding,
        target: secondParams,
        bindingRef: { subject: { kind: "lens.plugins.nexus.dm", id: "second@test-peer" } },
      };
      const secondInput: SurfaceOpenInput = {
        ...dmConvInput,
        surfaceId: "extension:lens.nexus:nexus-conversation:right:chat-second",
        params: secondParams,
        chatBinding: secondBinding,
      };
      const secondId = layout.openSurface({
        ...secondInput,
        regionAffinity: "main",
        navProvenance: markNavDriven("to"),
      });
      layout.float(secondId);
      layout.focusSurface(homeId);
      expect(
        openOrMoveBoundChatSurface({
          layout,
          extensionId: "lens.nexus",
          targetRegion: "right",
          params: secondInput.params!,
          chatBinding: secondBinding,
          openInputs: [secondInput],
        }),
      ).toBe("moved");
      expect(surfaceIdsInTree(layout.state.regions.right.tree)).toEqual(
        expect.arrayContaining([floatingDmId, secondId]),
      );
      expect(surfaceIdsInTree(layout.state.regions.right.previousTree ?? null)).not.toContain(companionId);
      expect(layout.state.surfaces[companionId]).toBeUndefined();

      // Closing and restoring right never resurrects nexus-pane.
      layout.closeRegion("right");
      layout.restoreRegion("right");
      expect(surfaceIdsInTree(layout.state.regions.right.tree)).toEqual(
        expect.arrayContaining([floatingDmId, secondId]),
      );
      expect(layout.state.surfaces[companionId]).toBeUndefined();
    },
  );

  it.each([false, true])(
    "reconciles main focus and nav history via ordinary moveSurface when moving an active main-split DM over nexus-pane (right rail closed: %s)",
    async (closed) => {
      const nextAnimationFrame = () =>
        new Promise<void>((resolve) => {
          window.requestAnimationFrame(() => resolve());
        });

      const dmParams = {
        mode: "dm",
        target: "echo@echo-fixture",
        agentId: "a_echo",
        sessionId: "s_echo",
        node: "echo-fixture",
        gatewayUrl: "http://127.0.0.1:4100",
      };
      const dmBinding = {
        resolverId: "lens.nexus.conversation",
        target: dmParams,
        bindingRef: {
          subject: {
            kind: "lens.plugins.nexus.dm",
            id: "echo@echo-fixture",
            label: "@echo@echo-fixture",
          },
          title: "echo@echo-fixture",
        },
      };

      const disposeResolver = registerChatPaneBindingResolver({
        id: "lens.nexus.conversation",
        resolve: (b) => ({ binding: b, chatId: "dm:echo@echo-fixture" }),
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
            label: "Nexus",
            description: "Conversation",
            preferredSlot: "main",
            preferredChrome: "main",
            headerInset: "under",
            presentation: "chat",
            restorableParams: ["mode", "target", "agentId", "sessionId", "gatewayUrl", "node"],
            Render: () => null,
          });
          host.surfaces.register({
            id: "nexus-pane",
            label: "Nexus",
            description: "Members",
            preferredSlot: "right",
            preferredChrome: "inspector",
            regionClaim: "exclusive",
            companionOf: "nexus",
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
                      SettingsProvider,
                      null,
                      createElement(
                        NavigationProvider,
                        null,
                        createElement(PluginNavBridge),
                        createElement(Probe),
                      ),
                    ),
                  }),
                ),
              ),
            ),
          }),
        );

        act(() => {
          navigation.to({
            kind: "extension-surface",
            extensionId: "lens.nexus",
            extensionSurfaceId: "nexus",
            params: {},
            title: "Nexus",
          });
          layout.openSurface({
            kind: "extension",
            extensionId: "lens.nexus",
            extensionSurfaceId: "nexus-pane",
            surfaceId: "extension:lens.nexus:nexus-pane:right",
            title: "Nexus",
            placement: "tab",
            regionAffinity: "right",
            regionClaim: "exclusive",
            companionOf: { extensionId: "lens.nexus", extensionSurfaceId: "nexus" },
            exit: { kind: "close-surface", surfaceId: "extension:lens.nexus:nexus-pane:right" },
          });
        });
        await act(async () => {
          await nextAnimationFrame();
        });

        const homeId = layout.getState!().regions.main.activeSurfaceId ?? "";
        const companionId = layout.getState!().regions.right.activeSurfaceId ?? "";
        expect(layout.getState!().surfaces[companionId]?.extensionSurfaceId).toBe("nexus-pane");

        // Split-open a bound DM into main alongside Home and focus it;
        // layout.focusSurface triggers LAYOUT_MAIN_SURFACE_FOCUSED_EVENT -> rAF reconcile,
        // so after rAF both main active leaf and nav history head point to the DM
        // while Home remains visible (keeping nexus-pane alive).
        let splitDmId = "";
        act(() => {
          splitDmId = layout.splitSurface(homeId, "row", {
            kind: "extension",
            extensionId: "lens.nexus",
            extensionSurfaceId: "nexus-conversation",
            surfaceId: "extension:lens.nexus:nexus-conversation:main:dm-echo",
            title: "echo@echo-fixture",
            placement: "tab",
            regionAffinity: "main",
            params: dmParams,
            chatBinding: dmBinding,
          });
          if (closed) {
            layout.closeRegion("right");
          }
        });
        await act(async () => {
          await nextAnimationFrame();
        });
        act(() => {
          navigation.reconcile();
        });

        expect(layout.getState!().regions.main.activeSurfaceId).toBe(splitDmId);
        expect(layout.getState!().surfaces[companionId]?.extensionSurfaceId).toBe("nexus-pane");
        if (closed) {
          expect(layout.getState!().regions.right.mode).toBe("closed");
          expect(
            surfaceIdsInTree(layout.getState!().regions.right.previousTree ?? null),
          ).toContain(companionId);
        }
        expect(navigation.canGoBack).toBe(true);

        const focusedEvents: string[] = [];
        const onMainFocused = (event: Event) => {
          const id = (event as CustomEvent<{ surfaceId?: string }>).detail?.surfaceId;
          if (id) focusedEvents.push(id);
        };
        window.addEventListener("lens:main-surface-focused", onMainFocused);

        // Move the focused main-split DM into right rail over nexus-pane.
        try {
          act(() => {
            window.dispatchEvent(
              new CustomEvent("lens:plugin-nav-open-surface", {
                detail: {
                  extensionId: "lens.nexus",
                  surfaceId: "nexus-conversation",
                  params: dmParams,
                  placement: {
                    title: "echo@echo-fixture",
                    chatBinding: dmBinding,
                    regionAffinity: "right",
                    moveToRegion: true,
                  },
                },
              }),
            );
          });
          await act(async () => {
            await nextAnimationFrame();
          });
        } finally {
          window.removeEventListener("lens:main-surface-focused", onMainFocused);
        }

        expect(focusedEvents).toEqual([homeId]);

        const afterMove = layout.getState!();
        expect(findSurfaceRegion(afterMove, splitDmId)).toBe("right");
        expect(afterMove.regions.right.mode).toBe("open");
        expect(afterMove.regions.right.activeSurfaceId).toBe(splitDmId);
        expect(afterMove.surfaces[companionId]).toBeUndefined();
        expect(surfaceIdsInTree(afterMove.regions.right.previousTree ?? null)).toEqual([]);
        expect(afterMove.regions.main.activeSurfaceId).toBe(homeId);

        // Allow NavigationProvider's 750ms settle invariant check to run;
        // ordinary moveSurface dispatched LAYOUT_MAIN_SURFACE_FOCUSED_EVENT so
        // nav history head reconciled to Home without throwing.
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 820));
        });

        // Closing and restoring right never resurrects nexus-pane.
        act(() => {
          layout.closeRegion("right");
          layout.restoreRegion("right");
        });
        expect(layout.getState!().surfaces[companionId]).toBeUndefined();
        expect(surfaceIdsInTree(layout.getState!().regions.right.tree)).toEqual([splitDmId]);
      } finally {
        disposeResolver();
        unregisterExtension("lens.nexus");
      }
    },
  );

  it("cold-opens a DM into a closed right rail holding hidden nexus-pane in previousTree and never resurrects it", async () => {
    const nextAnimationFrame = () =>
      new Promise<void>((resolve) => {
        window.requestAnimationFrame(() => resolve());
      });

    const dmParams = {
      mode: "dm",
      target: "echo@echo-fixture",
      agentId: "a_echo",
      sessionId: "s_echo",
      node: "echo-fixture",
      gatewayUrl: "http://127.0.0.1:4100",
    };
    const dmBinding = {
      resolverId: "lens.nexus.conversation",
      target: dmParams,
      bindingRef: {
        subject: {
          kind: "lens.plugins.nexus.dm",
          id: "echo@echo-fixture",
        },
        title: "echo@echo-fixture",
      },
    };

    const disposeResolver = registerChatPaneBindingResolver({
      id: "lens.nexus.conversation",
      resolve: (b) => ({ binding: b, chatId: "dm:echo@echo-fixture" }),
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
          Render: () => null,
        });
        host.surfaces.register({
          id: "nexus-conversation",
          label: "Nexus",
          description: "Conversation",
          preferredSlot: "main",
          preferredChrome: "main",
          headerInset: "under",
          presentation: "chat",
          restorableParams: ["mode", "target", "agentId", "sessionId", "gatewayUrl", "node"],
          Render: () => null,
        });
        host.surfaces.register({
          id: "nexus-pane",
          label: "Nexus",
          description: "Members",
          preferredSlot: "right",
          preferredChrome: "inspector",
          regionClaim: "exclusive",
          companionOf: "nexus",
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
                    SettingsProvider,
                    null,
                    createElement(
                      NavigationProvider,
                      null,
                      createElement(PluginNavBridge),
                      createElement(Probe),
                    ),
                  ),
                }),
              ),
            ),
          ),
        }),
      );

      act(() => {
        navigation.to({
          kind: "extension-surface",
          extensionId: "lens.nexus",
          extensionSurfaceId: "nexus",
          params: {},
          title: "Nexus",
        });
        layout.openSurface({
          kind: "extension",
          extensionId: "lens.nexus",
          extensionSurfaceId: "nexus-pane",
          surfaceId: "extension:lens.nexus:nexus-pane:right",
          title: "Nexus",
          placement: "tab",
          regionAffinity: "right",
          regionClaim: "exclusive",
          companionOf: { extensionId: "lens.nexus", extensionSurfaceId: "nexus" },
          exit: { kind: "close-surface", surfaceId: "extension:lens.nexus:nexus-pane:right" },
        });
      });
      await act(async () => {
        await nextAnimationFrame();
      });

      const companionId = layout.getState!().regions.right.activeSurfaceId ?? "";
      act(() => {
        layout.closeRegion("right");
      });
      expect(layout.getState!().regions.right.mode).toBe("closed");
      expect(surfaceIdsInTree(layout.getState!().regions.right.previousTree ?? null)).toContain(companionId);

      act(() => {
        window.dispatchEvent(
          new CustomEvent("lens:plugin-nav-open-surface", {
            detail: {
              extensionId: "lens.nexus",
              surfaceId: "nexus-conversation",
              params: dmParams,
              placement: {
                title: "echo@echo-fixture",
                chatBinding: dmBinding,
                regionAffinity: "right",
                moveToRegion: true,
              },
            },
          }),
        );
      });
      await act(async () => {
        await nextAnimationFrame();
      });

      const afterColdOpen = layout.getState!();
      const dmId = afterColdOpen.regions.right.activeSurfaceId ?? "";
      expect(afterColdOpen.regions.right.mode).toBe("open");
      expect(afterColdOpen.surfaces[companionId]).toBeUndefined();
      expect(surfaceIdsInTree(afterColdOpen.regions.right.previousTree ?? null)).toEqual([]);
      expect(surfaceIdsInTree(afterColdOpen.regions.right.tree)).toEqual([dmId]);

      act(() => {
        layout.closeRegion("right");
        layout.restoreRegion("right");
      });
      expect(layout.getState!().surfaces[companionId]).toBeUndefined();
      expect(surfaceIdsInTree(layout.getState!().regions.right.tree)).toEqual([dmId]);
    } finally {
      disposeResolver();
      unregisterExtension("lens.nexus");
    }
  });

  it("moves only the chosen physical surface when an equal-binding float and main pane coexist over nexus-pane", () => {
    const layout = makeLayoutHarness();
    const homeId = layout.openSurface({
      kind: "extension",
      extensionId: "lens.nexus",
      extensionSurfaceId: "nexus",
      surfaceId: "extension:lens.nexus:nexus:main",
      title: "Nexus",
      placement: "tab",
      regionAffinity: "main",
      navProvenance: markNavDriven("to"),
      params: {},
    });
    const companionId = layout.openSurface({
      kind: "extension",
      extensionId: "lens.nexus",
      extensionSurfaceId: "nexus-pane",
      surfaceId: "extension:lens.nexus:nexus-pane:right",
      title: "Nexus",
      placement: "tab",
      regionAffinity: "right",
      regionClaim: "exclusive",
      companionOf: { extensionId: "lens.nexus", extensionSurfaceId: "nexus" },
      exit: { kind: "close-surface", surfaceId: "extension:lens.nexus:nexus-pane:right" },
    });
    const dmParams = { ...sideChatInput.params, mode: "dm", target: "ace@test-peer", node: "test-peer" };
    const dmBinding = {
      resolverId: "lens.nexus.conversation",
      target: dmParams,
      bindingRef: { subject: { kind: "lens.plugins.nexus.dm", id: "ace@test-peer" } },
    };
    const tiledMainDmId = layout.split(homeId, {
      kind: "extension",
      extensionId: "lens.nexus",
      extensionSurfaceId: "nexus-conversation",
      surfaceId: "extension:lens.nexus:nexus-conversation:main:split-1",
      title: "ace",
      placement: "tab",
      regionAffinity: "main",
      params: dmParams,
      chatBinding: dmBinding,
    });
    const floatingCloneId = layout.split(homeId, {
      kind: "extension",
      extensionId: "lens.nexus",
      extensionSurfaceId: "nexus-conversation",
      surfaceId: "extension:lens.nexus:nexus-conversation:main:split-2",
      title: "ace",
      placement: "tab",
      regionAffinity: "main",
      params: dmParams,
      chatBinding: dmBinding,
    });
    layout.float(floatingCloneId);
    layout.focusSurface(homeId);

    const outcome = openOrMoveBoundChatSurface({
      layout,
      extensionId: "lens.nexus",
      targetRegion: "right",
      params: dmParams,
      chatBinding: dmBinding,
      title: "ace",
    });

    expect(outcome).toBe("moved");
    expect(findSurfaceRegion(layout.state, tiledMainDmId)).toBe("right");
    expect(layout.state.floating.map((f) => f.ref.surfaceId)).toEqual([floatingCloneId]);
    expect(layout.state.surfaces[companionId]).toBeUndefined();
  });

  it("refuses non-DM nexus-conversation modes (session/thread) and unrelated exclusive occupants in closed previousTree", () => {
    // 1) Bound session / thread must NOT replace nexus-pane (open or closed).
    for (const mode of ["session", "thread"] as const) {
      for (const closed of [false, true]) {
        const layout = makeLayoutHarness();
        const homeId = layout.openSurface({
          kind: "extension",
          extensionId: "lens.nexus",
          extensionSurfaceId: "nexus",
          surfaceId: "extension:lens.nexus:nexus:main",
          title: "Nexus",
          placement: "tab",
          regionAffinity: "main",
          navProvenance: markNavDriven("to"),
          params: {},
        });
        const companionId = layout.openSurface({
          kind: "extension",
          extensionId: "lens.nexus",
          extensionSurfaceId: "nexus-pane",
          surfaceId: "extension:lens.nexus:nexus-pane:right",
          title: "Nexus",
          placement: "tab",
          regionAffinity: "right",
          regionClaim: "exclusive",
          companionOf: { extensionId: "lens.nexus", extensionSurfaceId: "nexus" },
          exit: { kind: "close-surface", surfaceId: "extension:lens.nexus:nexus-pane:right" },
        });
        const convParams =
          mode === "session"
            ? { ...sideChatInput.params, mode: "session" }
            : { mode: "thread", target: "general", gatewayUrl: "http://127.0.0.1:4100" };
        const convBinding = {
          resolverId: "lens.nexus.conversation",
          target: convParams,
        };
        const convId = layout.split(homeId, {
          kind: "extension",
          extensionId: "lens.nexus",
          extensionSurfaceId: "nexus-conversation",
          surfaceId: `extension:lens.nexus:nexus-conversation:main:${mode}`,
          title: mode,
          placement: "tab",
          regionAffinity: "main",
          params: convParams,
          chatBinding: convBinding,
        });
        if (closed) layout.closeRegion("right");

        expect(
          openOrMoveBoundChatSurface({
            layout,
            extensionId: "lens.nexus",
            targetRegion: "right",
            params: convParams,
            chatBinding: convBinding,
            title: mode,
          }),
        ).toBe("refused");
        expect(findSurfaceRegion(layout.state, convId)).toBe("main");
        expect(layout.state.surfaces[companionId]).toBeDefined();
      }
    }

    // 2) Unrelated exclusive occupant in CLOSED right.previousTree must strictly refuse incoming DM.
    const layoutClosedOther = makeLayoutHarness();
    const otherExclusiveId = layoutClosedOther.openSurface({
      kind: "extension",
      extensionId: "lens.other",
      extensionSurfaceId: "exclusive-inspector",
      surfaceId: "extension:lens.other:exclusive-inspector:right",
      title: "Other Exclusive",
      placement: "tab",
      regionAffinity: "right",
      regionClaim: "exclusive",
      exit: {
        kind: "close-surface",
        surfaceId: "extension:lens.other:exclusive-inspector:right",
      },
    });
    const dmParams = { ...sideChatInput.params, mode: "dm", target: "ace@test-peer", node: "test-peer" };
    const dmBinding = {
      resolverId: "lens.nexus.conversation",
      target: dmParams,
      bindingRef: { subject: { kind: "lens.plugins.nexus.dm", id: "ace@test-peer" } },
    };
    const dmId = layoutClosedOther.openSurface({
      kind: "extension",
      extensionId: "lens.nexus",
      extensionSurfaceId: "nexus-conversation",
      surfaceId: "extension:lens.nexus:nexus-conversation:main:dm-ace",
      title: "ace",
      placement: "tab",
      regionAffinity: "main",
      navProvenance: markNavDriven("to"),
      params: dmParams,
      chatBinding: dmBinding,
    });
    layoutClosedOther.closeRegion("right");

    // Both bound move AND cold open (not-found) refuse when closed right.previousTree has unrelated exclusive.
    expect(
      openOrMoveBoundChatSurface({
        layout: layoutClosedOther,
        extensionId: "lens.nexus",
        targetRegion: "right",
        params: dmParams,
        chatBinding: dmBinding,
        title: "ace",
      }),
    ).toBe("refused");
    expect(findSurfaceRegion(layoutClosedOther.state, dmId)).toBe("main");
    expect(surfaceIdsInTree(layoutClosedOther.state.regions.right.previousTree ?? null)).toEqual([
      otherExclusiveId,
    ]);

    const coldClosedOther = makeLayoutHarness();
    const coldOtherId = coldClosedOther.openSurface({
      kind: "extension",
      extensionId: "lens.other",
      extensionSurfaceId: "exclusive-inspector",
      surfaceId: "extension:lens.other:exclusive-inspector:right",
      title: "Other Exclusive",
      placement: "tab",
      regionAffinity: "right",
      regionClaim: "exclusive",
      exit: {
        kind: "close-surface",
        surfaceId: "extension:lens.other:exclusive-inspector:right",
      },
    });
    coldClosedOther.closeRegion("right");
    expect(
      openOrMoveBoundChatSurface({
        layout: coldClosedOther,
        extensionId: "lens.nexus",
        targetRegion: "right",
        params: dmParams,
        chatBinding: dmBinding,
        title: "ace",
        openInputs: [
          {
            kind: "extension",
            extensionId: "lens.nexus",
            extensionSurfaceId: "nexus-conversation",
            surfaceId: "extension:lens.nexus:nexus-conversation:right:dm-ace",
            title: "ace",
            placement: "tab",
            regionAffinity: "right",
            params: dmParams,
            chatBinding: dmBinding,
          },
        ],
      }),
    ).toBe("refused");
    expect(surfaceIdsInTree(coldClosedOther.state.regions.right.previousTree ?? null)).toEqual([
      coldOtherId,
    ]);
  });

  it("still refuses unrelated exclusive right occupants and locked-closed right rails on cold open", async () => {
    const nextAnimationFrame = () =>
      new Promise<void>((resolve) => {
        window.requestAnimationFrame(() => resolve());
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
          label: "Nexus",
          description: "Conversation",
          preferredSlot: "main",
          preferredChrome: "main",
          headerInset: "under",
          presentation: "chat",
          restorableParams: ["mode", "target"],
          Render: () => null,
        });
        host.surfaces.register({
          id: "nexus-pane",
          label: "Nexus",
          description: "Members",
          preferredSlot: "right",
          preferredChrome: "inspector",
          regionClaim: "exclusive",
          companionOf: "nexus",
          Render: () => null,
        });
      },
      { source: "manifest" },
    );
    registerBundledExtension(
      {
        id: "lens.other",
        name: "Other",
        description: "Other plugin",
        status: "installed",
        Icon: () => null,
      },
      (host) => {
        host.surfaces.register({
          id: "exclusive-inspector",
          label: "Other Exclusive",
          description: "Exclusive right occupant",
          preferredSlot: "right",
          preferredChrome: "inspector",
          regionClaim: "exclusive",
          Render: () => null,
        });
        host.surfaces.register({
          id: "other-chat",
          label: "Other Chat",
          description: "Other chat",
          preferredSlot: "main",
          preferredChrome: "main",
          headerInset: "under",
          presentation: "chat",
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
                    SettingsProvider,
                    null,
                    createElement(
                      NavigationProvider,
                      null,
                      createElement(PluginNavBridge),
                      createElement(Probe),
                    ),
                  ),
                }),
              ),
            ),
          ),
        }),
      );

      // 1) Unrelated exclusive surface in right strictly refuses nexus-conversation.
      let otherExclusiveId = "";
      act(() => {
        otherExclusiveId = layout.openSurface({
          kind: "extension",
          extensionId: "lens.other",
          extensionSurfaceId: "exclusive-inspector",
          surfaceId: "extension:lens.other:exclusive-inspector:right",
          title: "Other Exclusive",
          placement: "tab",
          regionAffinity: "right",
          regionClaim: "exclusive",
          exit: {
            kind: "close-surface",
            surfaceId: "extension:lens.other:exclusive-inspector:right",
          },
        });
      });
      act(() => {
        window.dispatchEvent(
          new CustomEvent("lens:plugin-nav-open-surface", {
            detail: {
              extensionId: "lens.nexus",
              surfaceId: "nexus-conversation",
              params: { mode: "dm", target: "echo" },
              placement: {
                title: "echo",
                chatBinding: binding,
                regionAffinity: "right",
                moveToRegion: true,
              },
            },
          }),
        );
      });
      await act(async () => {
        await nextAnimationFrame();
      });
      expect(layout.getState!().regions.right.activeSurfaceId).toBe(otherExclusiveId);

      // 2) Nexus-pane companion still refuses unrelated incoming extensions.
      act(() => {
        navigation.to({
          kind: "extension-surface",
          extensionId: "lens.nexus",
          extensionSurfaceId: "nexus",
          params: {},
          title: "Nexus",
        });
        layout.openSurface({
          kind: "extension",
          extensionId: "lens.nexus",
          extensionSurfaceId: "nexus-pane",
          surfaceId: "extension:lens.nexus:nexus-pane:right",
          title: "Nexus",
          placement: "tab",
          regionAffinity: "right",
          regionClaim: "exclusive",
          companionOf: { extensionId: "lens.nexus", extensionSurfaceId: "nexus" },
          exit: { kind: "close-surface", surfaceId: "extension:lens.nexus:nexus-pane:right" },
        });
      });
      await act(async () => {
        await nextAnimationFrame();
      });
      const companionId = layout.getState!().regions.right.activeSurfaceId ?? "";
      expect(layout.getState!().surfaces[companionId]?.extensionSurfaceId).toBe("nexus-pane");

      act(() => {
        window.dispatchEvent(
          new CustomEvent("lens:plugin-nav-open-surface", {
            detail: {
              extensionId: "lens.other",
              surfaceId: "other-chat",
              params: { target: "other" },
              placement: {
                title: "other",
                chatBinding: {
                  resolverId: "lens.other.chat",
                  target: { target: "other" },
                },
                regionAffinity: "right",
                moveToRegion: true,
              },
            },
          }),
        );
      });
      await act(async () => {
        await nextAnimationFrame();
      });
      expect(layout.getState!().regions.right.activeSurfaceId).toBe(companionId);

      // 3) Locked-closed right rail strictly refuses nexus-conversation even from Nexus Home.
      act(() => {
        setActiveViewSlotLocks({ right: { mode: "locked-closed" } });
        layout.closeRegion("right");
        window.dispatchEvent(
          new CustomEvent("lens:plugin-nav-open-surface", {
            detail: {
              extensionId: "lens.nexus",
              surfaceId: "nexus-conversation",
              params: { mode: "dm", target: "echo" },
              placement: {
                title: "echo",
                chatBinding: binding,
                regionAffinity: "right",
                moveToRegion: true,
              },
            },
          }),
        );
      });
      await act(async () => {
        await nextAnimationFrame();
      });
      expect(layout.getState!().regions.right.mode).toBe("closed");
      expect(layout.getState!().regions.right.activeSurfaceId).toBeNull();
    } finally {
      setActiveViewSlotLocks({});
      unregisterExtension("lens.nexus");
      unregisterExtension("lens.other");
    }
  });
});
