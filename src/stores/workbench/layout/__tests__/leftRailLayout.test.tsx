// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { SURFACE_STATE_STORAGE_KEY } from "@/stores/workbench/engine/surfaceStateSlice";
import { WindowStoreProvider, useWindowPort } from "@/stores/workbench/windows";
import {
  activateRailDomain,
  getRailShellState,
  resetRailShellForTests,
  setRailDomain,
  setRailShellMode,
  useRailShell,
} from "@/stores/workbench/railShell";
import {
  LayoutStoreProvider,
  LEGACY_RAIL_SHELL_STORAGE_KEY,
  TILING_LAYOUT_STORAGE_KEY,
  useLayoutPort,
} from "@/stores/workbench/layout";
import type { LayoutPort, WindowPort } from "@/ports";
import { registerBundledExtension } from "@/stores/extensions/extensionHost";
import { markNavDriven } from "@/ui/workbench/contracts/conformanceGate";

let capturedLayout: LayoutPort | null = null;
let capturedWindows: WindowPort | null = null;
let capturedRail = getRailShellState();

function Probe() {
  capturedLayout = useLayoutPort();
  capturedWindows = useWindowPort();
  capturedRail = useRailShell();
  return null;
}

describe("left rail panes and railShell chrome unified inside LayoutStore", () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetRailShellForTests();
    capturedLayout = null;
    capturedWindows = null;
    installLensRuntime(createTestRuntime());
  });

  afterEach(() => {
    cleanup();
    resetRailShellForTests();
    window.localStorage.clear();
  });

  it("owns left-rail panes and railShell chromeMode/railDomain inside LayoutStore without writing legacy keys", async () => {
    render(
      <WorkbenchEngineProvider>
        <WindowStoreProvider>
          <LayoutStoreProvider>
            <Probe />
          </LayoutStoreProvider>
        </WindowStoreProvider>
      </WorkbenchEngineProvider>,
    );

    expect(capturedLayout).not.toBeNull();
    expect(capturedWindows).not.toBeNull();
    expect(capturedRail.mode).toBe("spine");
    expect(capturedRail.domain).toBe("sessions");

    // Mutate left rail via LayoutPort; WindowPort facade projects the exact same state.
    act(() => {
      capturedLayout!.openLeftRailPanes!([
        {
          id: "left-nav-test",
          kind: "extension",
          title: "Test Nav",
          slot: "left",
          chrome: "rail",
          params: { section: "a" },
        },
      ]);
    });
    expect(
      capturedLayout!.state.regions.left.leftPanes?.some((p) => p.id === "left-nav-test"),
    ).toBe(true);
    expect(capturedWindows!.slots.left).toBe(capturedLayout!.state.regions.left.leftPanes);
    expect(capturedWindows!.activePaneId).toBe("left-nav-test");
    const afterOpen = JSON.parse(window.localStorage.getItem(TILING_LAYOUT_STORAGE_KEY)!);
    expect(afterOpen.regions.left.leftPanes?.find((p: { id: string }) => p.id === "left-nav-test")?.title).toBe("Test Nav");

    // Updating params through WindowPort delegates directly to LayoutStore.
    // Same-ID pane edits stay debounced rather than persisting synchronously.
    act(() => {
      capturedWindows!.updatePaneParams("left-nav-test", { section: "b" }, { title: "Test Nav B" });
    });
    const updated = capturedLayout!.state.regions.left.leftPanes?.find(
      (p) => p.id === "left-nav-test",
    );
    expect(updated?.params).toEqual({ section: "b" });
    expect(updated?.title).toBe("Test Nav B");
    const afterParamEdit = JSON.parse(window.localStorage.getItem(TILING_LAYOUT_STORAGE_KEY)!);
    expect(afterParamEdit.regions.left.leftPanes?.find((p: { id: string }) => p.id === "left-nav-test")?.title).toBe("Test Nav");

    // RailShell mutations flow into LayoutStore and persist immediately without writing the retired legacy key.
    act(() => {
      activateRailDomain("agents");
    });
    expect(capturedLayout!.state.regions.left.railDomain).toBe("agents");
    expect(capturedLayout!.state.regions.left.chromeMode).toBe("expanded");
    expect(capturedRail).toEqual({ mode: "expanded", domain: "agents" });
    const afterDomain = JSON.parse(window.localStorage.getItem(TILING_LAYOUT_STORAGE_KEY)!);
    expect(afterDomain.regions.left.railDomain).toBe("agents");
    expect(afterDomain.regions.left.chromeMode).toBe("expanded");

    act(() => {
      setRailShellMode("spine");
    });
    expect(capturedLayout!.state.regions.left.chromeMode).toBe("spine");
    expect(capturedRail).toEqual({ mode: "spine", domain: "agents" });
    const afterSpine = JSON.parse(window.localStorage.getItem(TILING_LAYOUT_STORAGE_KEY)!);
    expect(afterSpine.regions.left.chromeMode).toBe("spine");
    expect(afterSpine.regions.left.railDomain).toBe("agents");

    // Wait past the 250ms LayoutStore persistence debounce and prove ONLY the unified layout and surface-state keys are written.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    expect(window.localStorage.getItem(TILING_LAYOUT_STORAGE_KEY)).toBeTruthy();
    expect(window.localStorage.getItem(SURFACE_STATE_STORAGE_KEY)).toBeTruthy();
    expect(window.localStorage.getItem(LEGACY_RAIL_SHELL_STORAGE_KEY)).toBeNull();
    expect(
      Array.from({ length: window.localStorage.length }, (_, idx) => window.localStorage.key(idx)).sort(),
    ).toEqual([SURFACE_STATE_STORAGE_KEY, TILING_LAYOUT_STORAGE_KEY].sort());
  });

  it.each(["expanded", "spine"] as const)("restores a saved %s rail after a fresh boot", async (mode) => {
    const mount = () => render(
      <WorkbenchEngineProvider>
        <WindowStoreProvider>
          <LayoutStoreProvider>
            <Probe />
          </LayoutStoreProvider>
        </WindowStoreProvider>
      </WorkbenchEngineProvider>,
    );
    const first = mount();
    expect(capturedRail.mode).toBe("spine");
    act(() => { activateRailDomain("agents"); });
    act(() => { setRailShellMode(mode); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)); });
    first.unmount();
    resetRailShellForTests();
    mount();
    expect(capturedRail).toEqual({ mode, domain: "agents" });
  });

  it("keeps railShell toggle/domain updates synchronized with LayoutStore without viewport override", () => {
    window.localStorage.setItem(LEGACY_RAIL_SHELL_STORAGE_KEY, JSON.stringify({ mode: "expanded" }));
    render(
      <WorkbenchEngineProvider>
        <WindowStoreProvider>
          <LayoutStoreProvider>
            <Probe />
          </LayoutStoreProvider>
        </WindowStoreProvider>
      </WorkbenchEngineProvider>,
    );

    expect(capturedLayout!.state.regions.left.chromeMode).toBe("expanded");
    expect(capturedLayout!.state.regions.left.railDomain).toBe("sessions");

    // Clicking the active domain while expanded toggles back to spine in LayoutStore.
    act(() => {
      activateRailDomain("sessions");
    });
    expect(capturedRail).toEqual({ mode: "spine", domain: "sessions" });
    expect(capturedLayout!.state.regions.left.chromeMode).toBe("spine");

    // Switching domain while in spine expands into that domain.
    act(() => {
      activateRailDomain("extensions");
    });
    expect(capturedRail).toEqual({ mode: "expanded", domain: "extensions" });
    expect(capturedLayout!.state.regions.left.chromeMode).toBe("expanded");
    expect(capturedLayout!.state.regions.left.railDomain).toBe("extensions");

    // Programmatic domain follows preserve the current mode without collapsing.
    act(() => {
      setRailShellMode("spine");
      setRailDomain("agents");
    });
    expect(capturedRail).toEqual({ mode: "spine", domain: "agents" });
    expect(capturedLayout!.state.regions.left.chromeMode).toBe("spine");
    expect(capturedLayout!.state.regions.left.railDomain).toBe("agents");
  });

  it("evicts a stranded left-rail companion pane inside LayoutStore the moment its owner leaves main", () => {
    registerBundledExtension(
      {
        id: "lens.step5.companion-test",
        name: "Step 5 Companion Test",
        description: "Test extension",
        status: "installed",
        Icon: () => null,
      },
      (host) => {
        host.surfaces.register({
          id: "owner-main",
          label: "Owner Main",
          description: "Owner",
          preferredSlot: "main",
          preferredChrome: "main",
          headerInset: "offset",
          Render: () => null,
        });
        host.surfaces.register({
          id: "companion-left",
          label: "Companion Left",
          description: "Companion",
          preferredSlot: "left",
          preferredChrome: "rail",
          companionOf: "owner-main",
          Render: () => null,
        });
      },
      { source: "manifest" },
    );

    render(
      <WorkbenchEngineProvider>
        <WindowStoreProvider>
          <LayoutStoreProvider>
            <Probe />
          </LayoutStoreProvider>
        </WindowStoreProvider>
      </WorkbenchEngineProvider>,
    );

    let ownerSurfaceId = "";
    act(() => {
      ownerSurfaceId = capturedLayout!.openSurface({
        kind: "extension",
        title: "Owner Main",
        extensionId: "lens.step5.companion-test",
        extensionSurfaceId: "owner-main",
        regionAffinity: "main",
        navProvenance: markNavDriven("to"),
      });
      capturedLayout!.openLeftRailPanes!([
        {
          id: "companion-left-pane",
          kind: "extension",
          title: "Companion Left",
          slot: "left",
          chrome: "rail",
          extensionId: "lens.step5.companion-test",
          extensionSurfaceId: "companion-left",
        },
      ]);
    });
    expect(
      capturedLayout!.state.regions.left.leftPanes?.some((p) => p.id === "companion-left-pane"),
    ).toBe(true);

    // Closing the owner in main must immediately evict its left-rail companion.
    act(() => {
      capturedLayout!.closeSurface(ownerSurfaceId);
    });
    expect(
      capturedLayout!.state.regions.left.leftPanes?.some((p) => p.id === "companion-left-pane"),
    ).toBe(false);
  });
});
