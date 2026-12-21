// @vitest-environment jsdom
// (shared window handling): startup restore must not burst. A restored pop-out mounts only the shown
// tab of each of its panes (the others mount when shown), its layout restore makes no
// Python bridge call, and a pop-out runs none of the main window's app-wide background work.
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import { serializeLayout } from "@/stores/workbench/layout/persistence";
import { windowLayoutStorageKey } from "@/stores/workbench/windows/osWindows";
import { TiledLayout } from "@/ui/workbench/layout/TiledLayout";
import {
  bottomPaneLeaf,
  createIdFactory,
  createPopoutLayout,
  isPristineFiller,
  leafTabIds,
  mainPaneLeaf,
  openTab,
  windowTabIds,
  type SurfaceInstance,
} from "@/ui/workbench/protocol";
import { localShellOpenInput } from "@/ui/terminal/localShell";

const POPOUT = "popout-99999999-8888-7777-6666-555555555555";

beforeEach(() => {
  window.localStorage.clear();
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
    width: 900, height: 600, top: 0, left: 0, right: 900, bottom: 600, x: 0, y: 0, toJSON() {},
  } as DOMRect);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

it("a restored pop-out with many tabs mounts one tab per pane and makes no bridge call to restore", async () => {
  const ids = createIdFactory();
  let saved = createPopoutLayout(ids);
  for (const name of ["Tech", "Bot", "Planner", "triage", "verifier", "Inspector"]) {
    // Tabbed in (a plain open replaces main's shown chat since the prior implementation r2).
    saved = openTab(saved, { kind: "chat", sessionId: `s-${name}`, title: name }, ids, { asTab: true }).state;
  }
  for (const folder of ["/a", "/b", "/c", "/d"]) {
    saved = openTab(saved, localShellOpenInput({ cwd: folder, title: `Shell ${folder}` }), ids).state;
  }
  window.localStorage.setItem(windowLayoutStorageKey(POPOUT), serializeLayout(saved));

  const invoke = vi.fn(async () => undefined);
  const bridge = { invoke, invokeEnvelope: invoke, on: vi.fn(() => () => {}) };
  vi.stubGlobal("lensElectron", bridge);

  const mounted = new Set<string>();
  let port!: ReturnType<typeof useLayoutPort>;
  function Workbench() {
    const layout = useLayoutPort();
    port = layout;
    return (
      <TiledLayout
        port={layout}
        renderSurface={(surface: SurfaceInstance) => {
          mounted.add(surface.id);
          return <div data-test-body={surface.id} />;
        }}
      />
    );
  }
  render(
    <LensRuntimeProvider runtime={createTestRuntime()}>
      <WorkbenchEngineProvider>
        <LayoutStoreProvider windowId={POPOUT}>
          <Workbench />
        </LayoutStoreProvider>
      </WorkbenchEngineProvider>
    </LensRuntimeProvider>,
  );
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });

  // The pop-out restored its own ten tabs in two panes...
  expect(windowTabIds(port.state)).toHaveLength(10);
  const top = leafTabIds(mainPaneLeaf(port.state)!).filter((id) => !isPristineFiller(port.state.surfaces[id]));
  const bottom = leafTabIds(bottomPaneLeaf(port.state.regions.main.tree)!);
  expect(top).toHaveLength(6);
  expect(bottom).toHaveLength(4);
  // ...and only the shown tab of each pane mounted.
  const bodies = document.querySelectorAll("[data-test-body]");
  expect(bodies).toHaveLength(2);
  expect(mounted.size).toBeLessThanOrEqual(2);
  // Restoring the layout itself calls no Python bridge (no burst toward the 96 cap).
  expect(invoke).not.toHaveBeenCalled();
});
