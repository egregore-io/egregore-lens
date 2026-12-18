// @vitest-environment jsdom
// T-1806 (re-ported from T-910 story 4): pop-outs are real OS windows. A tab moves to another window as data (its
// own surface id, its state) and the source lets go only once the destination has it;
// each window keeps its own layout; one instance per thing holds across windows.
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LayoutPort } from "@/ports";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import { TILING_LAYOUT_STORAGE_KEY, serializeLayout } from "@/stores/workbench/layout/persistence";
import {
  resetOsWindowsForTests,
  setOsWindows,
  windowLayoutStorageKey,
} from "@/stores/workbench/windows/osWindows";
import { registerTabStateCarrier } from "@/stores/workbench/windows/tabStateCarriers";
import {
  createIdFactory,
  createPopoutLayout,
  openTab,
  surfaceIdsInTree,
  windowTabIds,
  type SurfaceOpenInput,
} from "@/ui/workbench/protocol";
import { EXEMPT_PANE_TAB_OPEN } from "@/ui/workbench/contracts/conformanceGate";
import { localShellOpenInput, sessionShellOpenInput } from "@/ui/terminal/localShell";
import { hasStartedOperatorShell } from "@/ui/terminal/shellTabs";
import { moveTabsToWindow, popOutTab, receiveTabs, tabTransferFor } from "./tabTransfer";

const architectInput: SurfaceOpenInput = { kind: "chat", sessionId: "s-timber", title: "Timber", navProvenance: EXEMPT_PANE_TAB_OPEN };
const POPOUT = "popout-11111111-2222-3333-4444-555555555555";

function mountLayout(windowId?: string) {
  installLensRuntime(createTestRuntime());
  let port!: LayoutPort;
  function Capture() {
    port = useLayoutPort();
    return null;
  }
  render(
    <WorkbenchEngineProvider>
      <LayoutStoreProvider {...(windowId ? { windowId } : { ephemeral: true })}>
        <Capture />
      </LayoutStoreProvider>
    </WorkbenchEngineProvider>,
  );
  return () => port;
}

function surfaceBySession(port: LayoutPort, sessionId: string) {
  return Object.values(port.state.surfaces).find((surface) => surface.sessionId === sessionId);
}

let unregister: (() => void) | null = null;
const carrier = {
  id: "test-carrier",
  export: vi.fn((surface: { id: string }) => ({ draft: `draft of ${surface.id}` })),
  import: vi.fn(),
  release: vi.fn(),
};

beforeEach(() => {
  window.localStorage.clear();
  unregister = registerTabStateCarrier(carrier);
});

afterEach(() => {
  cleanup();
  unregister?.();
  carrier.export.mockClear();
  carrier.import.mockClear();
  carrier.release.mockClear();
  resetOsWindowsForTests();
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

describe("moving tabs between OS windows", () => {
  it("Pop out sends the tab with its own id and its state to a new OS window, then lets go of it", async () => {
    const port = mountLayout();
    act(() => { port().openTab!(architectInput); });
    const architect = surfaceBySession(port(), "s-timber")!;
    const moveTabsToWindowApi = vi.fn(async () => ({ ok: true as const, windowId: POPOUT, surfaceIds: [architect.id] }));
    vi.stubGlobal("lensElectron", { moveTabsToWindow: moveTabsToWindowApi });

    let result!: Awaited<ReturnType<typeof popOutTab>>;
    await act(async () => { result = await popOutTab(port(), architect.id); });

    expect(result).toEqual({ ok: true, windowId: POPOUT });
    expect(moveTabsToWindowApi).toHaveBeenCalledTimes(1);
    const payload = (moveTabsToWindowApi.mock.calls[0] as unknown as [{
      target: unknown;
      tabs: Array<{ surfaceId: string; input: Record<string, unknown>; state: Record<string, unknown> }>;
    }])[0];
    expect(payload.target).toEqual({ kind: "new" });
    expect(payload.tabs).toHaveLength(1);
    expect(payload.tabs[0]!.surfaceId).toBe(architect.id);
    expect(payload.tabs[0]!.input.surfaceId).toBe(architect.id);
    expect(payload.tabs[0]!.input.sessionId).toBe("s-timber");
    expect(payload.tabs[0]!.state["test-carrier"]).toEqual({ draft: `draft of ${architect.id}` });
    // Not an in-window float: the tab has left this window.
    expect(port().state.floating).toEqual([]);
    expect(port().state.surfaces[architect.id]).toBeUndefined();
    expect(carrier.release).toHaveBeenCalledWith(expect.objectContaining({ id: architect.id }));
  });

  it("a refused move keeps the tab and its state where they are (the source lease)", async () => {
    const port = mountLayout();
    act(() => { port().openTab!(architectInput); });
    const architect = surfaceBySession(port(), "s-timber")!;
    vi.stubGlobal("lensElectron", {
      moveTabsToWindow: vi.fn(async () => { throw new Error("The window did not take the tabs in time."); }),
    });
    let result!: Awaited<ReturnType<typeof moveTabsToWindow>>;
    await act(async () => { result = await moveTabsToWindow(port(), [architect.id], { kind: "window", windowId: "main" }); });
    expect(result.ok).toBe(false);
    expect(port().state.surfaces[architect.id]).toBeDefined();
    expect(carrier.release).not.toHaveBeenCalled();
  });

  it("a local Shell tab names its endpoint, so Lens main can hand its PTY to the new window", () => {
    const port = mountLayout();
    act(() => { port().openTab!(localShellOpenInput({ cwd: "/repo", title: "Shell /repo" })); });
    const shell = Object.values(port().state.surfaces).find((surface) => surface.kind === "terminal")!;
    const transfer = tabTransferFor(port().state, shell.id)!;
    expect(transfer.terminalEndpointId).toBe(shell.terminalBinding!.endpoint.endpointId);
  });

  it("an arriving tab keeps its id and state; a handed-off session Shell is started in the new window", () => {
    const port = mountLayout(POPOUT);
    const sessionKey = encodeURIComponent(JSON.stringify(["native", "s-timber"]));
    const shellInput = { ...sessionShellOpenInput(sessionKey, "Timber · Shell"), surfaceId: "surface-timber-shell" };
    let adopted: string[] = [];
    act(() => {
      adopted = receiveTabs(port(), {
        requestId: "tabs-1",
        tabs: [
          { surfaceId: "surface-timber", input: { ...architectInput, surfaceId: "surface-timber" }, state: { "test-carrier": { draft: "hello" } } },
          {
            surfaceId: "surface-timber-shell",
            input: shellInput as unknown as Record<string, unknown>,
            state: {},
            terminalEndpointId: `local-session-shell:${sessionKey}`,
            handedOff: true,
          },
        ],
      });
    });
    expect(adopted).toEqual(["surface-timber", "surface-timber-shell"]);
    expect(windowTabIds(port().state)).toEqual(["surface-timber", "surface-timber-shell"]);
    expect(carrier.import).toHaveBeenCalledWith(expect.objectContaining({ id: "surface-timber" }), { draft: "hello" });
    expect(hasStartedOperatorShell(port(), sessionKey)).toBe(true);
  });

  it("a closed pop-out's saved tabs come back to the main window, and its saved layout is dropped", () => {
    const ids = createIdFactory();
    const saved = openTab(createPopoutLayout(ids), { ...architectInput, surfaceId: "surface-timber" }, ids).state;
    window.localStorage.setItem(windowLayoutStorageKey(POPOUT), serializeLayout(saved));
    const port = mountLayout();
    act(() => {
      receiveTabs(port(), { requestId: "tabs-2", tabs: [], adoptWindowId: POPOUT, forgetWindowId: POPOUT });
    });
    expect(port().state.surfaces["surface-timber"]?.sessionId).toBe("s-timber");
    expect(window.localStorage.getItem(windowLayoutStorageKey(POPOUT))).toBeNull();
  });

  it("one instance per thing across windows: opening a chat another window holds brings that window forward", () => {
    const port = mountLayout("main");
    const focusWindowTab = vi.fn(async () => true);
    vi.stubGlobal("lensElectron", { moveTabsToWindow: vi.fn(), focusWindowTab });
    setOsWindows([
      { windowId: "main", kind: "main", title: "Lens", surfaces: [] },
      {
        windowId: POPOUT,
        kind: "popout",
        title: "Timber",
        surfaces: [{ id: "surface-timber", kind: "chat", title: "Timber", sessionId: "s-timber", closePolicy: "close-leaf", regionAffinity: "main" }],
      },
    ]);
    const before = Object.keys(port().state.surfaces).length;
    let opened = "x";
    act(() => { opened = port().openTab!(architectInput); });
    expect(opened).toBe("");
    expect(focusWindowTab).toHaveBeenCalledWith({ windowId: POPOUT, surfaceId: "surface-timber" });
    expect(Object.keys(port().state.surfaces)).toHaveLength(before);
    // Something no window holds opens here as usual.
    act(() => { opened = port().openTab!({ ...architectInput, sessionId: "s-bravo", title: "Bravo" }); });
    expect(opened).not.toBe("");
  });
});

describe("each OS window has its own saved layout", () => {
  it("a pop-out saves only under its own key; the main window's saved layout is untouched", async () => {
    vi.useFakeTimers();
    try {
      window.localStorage.setItem(TILING_LAYOUT_STORAGE_KEY, "main-layout-unchanged");
      const port = mountLayout(POPOUT);
      act(() => { port().adoptTabs!([{ ...architectInput, surfaceId: "surface-timber" }]); });
      await act(async () => { vi.advanceTimersByTime(400); });
      expect(window.localStorage.getItem(TILING_LAYOUT_STORAGE_KEY)).toBe("main-layout-unchanged");
      const savedRaw = window.localStorage.getItem(windowLayoutStorageKey(POPOUT));
      expect(savedRaw).toBeTruthy();
      const saved = JSON.parse(savedRaw!);
      expect(saved.schemaVersion).toBe(2);
      expect(saved.surfaces["surface-timber"].sessionId).toBe("s-timber");
    } finally {
      vi.useRealTimers();
    }
  });

  it("rollback safety: the main window reads only its own key, whatever pop-out keys exist", () => {
    const ids = createIdFactory();
    const popoutState = openTab(createPopoutLayout(ids), { ...architectInput, surfaceId: "surface-timber" }, ids).state;
    window.localStorage.setItem(windowLayoutStorageKey(POPOUT), serializeLayout(popoutState));
    expect(windowLayoutStorageKey("main")).toBe(TILING_LAYOUT_STORAGE_KEY);
    const port = mountLayout("main");
    expect(port().state.surfaces["surface-timber"]).toBeUndefined();
    expect(port().state.regions.left.mode).not.toBe("closed");
    const ids2 = Object.values(port().state.regions).flatMap((region) => surfaceIdsInTree(region.tree));
    expect(ids2).not.toContain("surface-timber");
  });
});
