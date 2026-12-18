// @vitest-environment jsdom
// T-1806 (re-ported from T-910 story 4; Owner 2026-12-09: pop-outs are real OS windows).
// In the desktop app the frame's "Pop out" moves the tab to a new OS window; the tab menu
// has a "Move to ... window" row per other open window. Where native windows are not
// available (the browser build, the phone) the in-window float stays the fallback.
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LayoutPort } from "@/ports";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import { resetOsWindowsForTests, setOsWindows } from "@/stores/workbench/windows/osWindows";
import { EXEMPT_PANE_TAB_OPEN } from "@/ui/workbench/contracts/conformanceGate";
import { surfaceFrameActions, surfaceFrameMenuActions } from "../surfaceFrameActions";
import { placementOfTiledSurface, surfaceFramePolicyFor } from "../surfaceFrameLayout";

const POPOUT = "popout-12345678-aaaa-bbbb-cccc-1234567890ab";

function mountLayout() {
  installLensRuntime(createTestRuntime());
  let port!: LayoutPort;
  function Capture() {
    port = useLayoutPort();
    return null;
  }
  render(
    <WorkbenchEngineProvider>
      <LayoutStoreProvider ephemeral>
        <Capture />
      </LayoutStoreProvider>
    </WorkbenchEngineProvider>,
  );
  return () => port;
}

function actionsFor(port: LayoutPort, surfaceId: string) {
  const surface = port.state.surfaces[surfaceId]!;
  const placement = placementOfTiledSurface(port, surfaceId)!;
  const input = surfaceFramePolicyFor({ port, surface, placement, decl: null });
  return { all: surfaceFrameActions(input), menu: surfaceFrameMenuActions(input) };
}

afterEach(() => {
  cleanup();
  resetOsWindowsForTests();
  vi.unstubAllGlobals();
});

describe("Pop out opens an OS window", () => {
  it("Pop out moves the tab to a new OS window, never to an in-window float", async () => {
    const port = mountLayout();
    let id = "";
    act(() => { id = port().openTab!({ kind: "chat", sessionId: "s-timber", title: "Timber", navProvenance: EXEMPT_PANE_TAB_OPEN }); });
    const moveTabsToWindow = vi.fn(async () => ({ ok: true as const, windowId: POPOUT, surfaceIds: [id] }));
    vi.stubGlobal("lensElectron", { moveTabsToWindow });
    const popOut = actionsFor(port(), id).all.find((action) => action.id === "pop-out")!;
    expect(popOut.enabled).toBe(true);
    await act(async () => {
      popOut.run();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(moveTabsToWindow).toHaveBeenCalledTimes(1);
    expect((moveTabsToWindow.mock.calls[0] as unknown as [{ target: unknown }])[0].target).toEqual({ kind: "new" });
    expect(port().state.floating).toEqual([]);
    expect(port().state.surfaces[id]).toBeUndefined();
  });

  it("without the desktop app (browser build) Pop out falls back to the in-window float", () => {
    const port = mountLayout();
    let id = "";
    act(() => { id = port().openTab!({ kind: "chat", sessionId: "s-timber", title: "Timber", navProvenance: EXEMPT_PANE_TAB_OPEN }); });
    const popOut = actionsFor(port(), id).all.find((action) => action.id === "pop-out")!;
    expect(popOut.enabled).toBe(true);
    act(() => popOut.run());
    expect(port().state.floating.map((overlay) => overlay.ref.surfaceId)).toEqual([id]);
  });

  it("on the phone layout the desktop app also keeps the in-window float", () => {
    const port = mountLayout();
    let id = "";
    act(() => { id = port().openTab!({ kind: "chat", sessionId: "s-timber", title: "Timber", navProvenance: EXEMPT_PANE_TAB_OPEN }); });
    const moveTabsToWindow = vi.fn();
    vi.stubGlobal("lensElectron", { moveTabsToWindow });
    document.documentElement.setAttribute("data-lens-phone", "");
    try {
      const popOut = actionsFor(port(), id).all.find((action) => action.id === "pop-out")!;
      act(() => popOut.run());
      expect(moveTabsToWindow).not.toHaveBeenCalled();
      expect(port().state.floating.map((overlay) => overlay.ref.surfaceId)).toEqual([id]);
    } finally {
      document.documentElement.removeAttribute("data-lens-phone");
    }
  });

  it("a surface with its own pop-out keeps it (the ticket's modal pop-up)", () => {
    const port = mountLayout();
    let id = "";
    act(() => { id = port().openTab!({ kind: "chat", sessionId: "s-timber", title: "Timber", navProvenance: EXEMPT_PANE_TAB_OPEN }); });
    const moveTabsToWindow = vi.fn();
    vi.stubGlobal("lensElectron", { moveTabsToWindow });
    const own = vi.fn();
    const surface = port().state.surfaces[id]!;
    const input = surfaceFramePolicyFor({ port: port(), surface, placement: "main", decl: { popOut: own } });
    surfaceFrameActions(input).find((action) => action.id === "pop-out")!.run();
    expect(own).toHaveBeenCalledTimes(1);
    expect(moveTabsToWindow).not.toHaveBeenCalled();
  });

  it("the tab menu lists Move to ... window for each other open window, and nothing when there is none", async () => {
    const port = mountLayout();
    let id = "";
    act(() => { id = port().openTab!({ kind: "chat", sessionId: "s-timber", title: "Timber", navProvenance: EXEMPT_PANE_TAB_OPEN }); });
    const moveTabsToWindow = vi.fn(async () => ({ ok: true as const, windowId: POPOUT, surfaceIds: [id] }));
    vi.stubGlobal("lensElectron", { moveTabsToWindow });
    expect(actionsFor(port(), id).menu.filter((action) => action.id === "move-to-window")).toEqual([]);

    setOsWindows([
      { windowId: "main", kind: "main", title: "Lens", surfaces: [] },
      { windowId: POPOUT, kind: "popout", title: "Timber", surfaces: [] },
    ]);
    const rows = actionsFor(port(), id).menu.filter((action) => action.id === "move-to-window");
    expect(rows.map((row) => row.label)).toEqual(["Move to Timber window"]);
    expect(rows[0]!.key).toBe(`move-to-window:${POPOUT}`);
    await act(async () => {
      rows[0]!.run();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect((moveTabsToWindow.mock.calls[0] as unknown as [{ target: unknown }])[0].target).toEqual({
      kind: "window",
      windowId: POPOUT,
    });
  });

  it("the main chat lane cannot pop out or move", () => {
    const port = mountLayout();
    vi.stubGlobal("lensElectron", { moveTabsToWindow: vi.fn() });
    setOsWindows([
      { windowId: "main", kind: "main", title: "Lens", surfaces: [] },
      { windowId: POPOUT, kind: "popout", title: "Timber", surfaces: [] },
    ]);
    const lane = port().state.regions.main.activeSurfaceId!;
    const { all } = actionsFor(port(), lane);
    expect(all.find((action) => action.id === "pop-out")!.enabled).toBe(false);
    expect(all.filter((action) => action.id === "move-to-window")).toEqual([]);
  });
});
