// @vitest-environment jsdom
// T-1806 (re-ported from T-910 story 4, popout-v5 A): a tab dragged past the window's edge and let go with no pane
// taking it moves to a new OS window there. A tab dragged from another window is not taken
// by this window's panes (it pops out of its own window instead).
import { act, cleanup, createEvent, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import { createDefaultLayout, createIdFactory, openTab } from "@/ui/workbench/protocol";
import { TiledLayout } from "../TiledLayout";
import { isPaneTabDrag, PANE_TAB_MIME, paneTabWindowMime } from "../paneTabStripModel";

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function mount() {
  const ids = createIdFactory();
  // Tabbed in beside main's chat, so the pane shows its tab strip.
  const opened = openTab(createDefaultLayout(ids), { kind: "chat", sessionId: "s-timber", title: "Timber" }, ids, { asTab: true });
  let layout!: ReturnType<typeof useLayoutPort>;
  function Workbench() {
    layout = useLayoutPort();
    return <TiledLayout port={layout} renderSurface={(surface) => <div>body:{surface.title}</div>} />;
  }
  const view = render(
    <LensRuntimeProvider runtime={createTestRuntime()}>
      <WorkbenchEngineProvider>
        <LayoutStoreProvider ephemeral initialLayout={opened.state}>
          <Workbench />
        </LayoutStoreProvider>
      </WorkbenchEngineProvider>
    </LensRuntimeProvider>,
  );
  return { view, theo: opened.surfaceId, get layout() { return layout; } };
}

function dragEnd(element: Element, at: { clientX: number; clientY: number; screenX: number; screenY: number }, dropEffect: string) {
  const event = createEvent.dragEnd(element, { dataTransfer: { dropEffect, types: [PANE_TAB_MIME] } });
  for (const [key, value] of Object.entries(at)) Object.defineProperty(event, key, { value });
  fireEvent(element, event);
}

describe("dragging a tab out of the window", () => {
  it("let go outside the window with no pane taking it, the tab moves to a new OS window there", async () => {
    const harness = mount();
    const moveTabsToWindow = vi.fn(async () => ({ ok: true as const, windowId: "popout-x1", surfaceIds: [harness.theo] }));
    vi.stubGlobal("lensElectron", { moveTabsToWindow });
    const tab = harness.view.container.querySelector(`[data-surface-tab="${harness.timber}"]`)!;
    await act(async () => {
      dragEnd(tab, { clientX: window.innerWidth + 40, clientY: 30, screenX: 1700, screenY: 200 }, "none");
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(moveTabsToWindow).toHaveBeenCalledTimes(1);
    const payload = (moveTabsToWindow.mock.calls[0] as unknown as [{ target: { kind: string; bounds?: { x?: number; y?: number } }; tabs: Array<{ surfaceId: string }> }])[0];
    expect(payload.target.kind).toBe("new");
    expect(payload.target.bounds).toMatchObject({ x: 1580, y: 180 });
    expect(payload.tabs.map((entry) => entry.surfaceId)).toEqual([harness.theo]);
  });

  it("let go inside the window, or taken by a pane, nothing pops out", async () => {
    const harness = mount();
    const moveTabsToWindow = vi.fn();
    vi.stubGlobal("lensElectron", { moveTabsToWindow });
    const tab = harness.view.container.querySelector(`[data-surface-tab="${harness.timber}"]`)!;
    await act(async () => {
      dragEnd(tab, { clientX: 20, clientY: 20, screenX: 20, screenY: 20 }, "none");
      dragEnd(tab, { clientX: window.innerWidth + 40, clientY: 30, screenX: 1700, screenY: 200 }, "move");
    });
    expect(moveTabsToWindow).not.toHaveBeenCalled();
  });

  it("a tab drag names its window; another window's panes do not take it", () => {
    const own = { types: [PANE_TAB_MIME, paneTabWindowMime("main")] } as unknown as DataTransfer;
    const foreign = { types: [PANE_TAB_MIME, paneTabWindowMime("popout-abc")] } as unknown as DataTransfer;
    expect(isPaneTabDrag(own, "main")).toBe(true);
    expect(isPaneTabDrag(foreign, "main")).toBe(false);
    expect(isPaneTabDrag(foreign, "popout-abc")).toBe(true);
  });
});
