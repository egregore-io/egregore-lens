// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import { createDefaultLayout, createIdFactory } from "@/ui/workbench/protocol";
import { buildChromeContract, buildRailContract, createUnavailableCapabilities } from "@/ui/workbench/contracts";
import { WholeScreenLeftTarget, WholeScreenOwnerContext, WholeScreenSlotsProvider, WindowList, useListInRail, useSurfaceLeftTabs } from "@/ui/workbench/wholeScreen";
import { TiledLayout } from "../TiledLayout";

beforeEach(() => vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} }));
afterEach(() => { cleanup(); delete document.documentElement.dataset.lensLayout; vi.unstubAllGlobals(); });

function railInSettings() {
  const base = createDefaultLayout(createIdFactory());
  const layout = { ...base, regions: { ...base.regions, left: { ...base.regions.left, mode: "open" as const } } };
  const contract = buildRailContract({
    id: "left", label: "Settings", header: buildChromeContract({ layout }).header, controls: "none", capabilities: createUnavailableCapabilities(),
    composition: { kind: "single", pane: { surfaceId: "settings_nav", contributionId: "settings_nav", kind: "settings", title: "Settings" }, paneChrome: "none", backdrop: "full-rail" },
  });
  function Harness() {
    return <TiledLayout port={useLayoutPort()} railContract={contract} renderRailPane={(pane) => <p data-pane={pane.contributionId} />} renderSurface={() => null} />;
  }
  const view = render(
    <LensRuntimeProvider runtime={createTestRuntime()}><WorkbenchEngineProvider>
      <LayoutStoreProvider ephemeral initialLayout={layout}><Harness /></LayoutStoreProvider>
    </WorkbenchEngineProvider></LensRuntimeProvider>,
  );
  return view.container.querySelector(".lens-tiled-rail [data-pane]")?.getAttribute("data-pane");
}

it("keeps the rail of every other window in the settings, in Obsidian Deco", () => {
  document.documentElement.dataset.lensLayout = "quiet";
  expect(railInSettings()).toBe("projects");
});

it("keeps the settings' own rail in the other themes", () => {
  expect(railInSettings()).toBe("settings_nav");
});

it("hands a page's list to the rail while the rail has a place for it, and tells the page", () => {
  function Page() {
    return <><WindowList kind="lists" label="Sections"><b>Sections</b></WindowList><i>{useListInRail() ? "in the rail" : "beside the page"}</i></>;
  }
  function Rail({ open }: { open: boolean }) {
    const brought = useSurfaceLeftTabs("page")[0];
    return <aside>{brought && open ? <WholeScreenLeftTarget owner="page" tabId={brought.id} /> : null}</aside>;
  }
  const draw = (open: boolean) => <WholeScreenSlotsProvider><Rail open={open} /><WholeScreenOwnerContext.Provider value={{ surfaceId: "page", wholeScreen: false, ownsLeftRail: true, ownsRightDrawer: false }}><Page /></WholeScreenOwnerContext.Provider></WholeScreenSlotsProvider>;
  const view = render(draw(true));
  expect(view.container.querySelector("aside")?.textContent).toBe("Sections");
  expect(view.container.querySelector("i")?.textContent).toBe("in the rail");
  view.rerender(draw(false));
  expect(view.container.querySelector("i")?.textContent).toBe("beside the page");
  expect(view.queryByText("Sections")).toBeNull();
});
