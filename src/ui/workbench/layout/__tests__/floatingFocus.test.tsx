// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import { createDefaultLayout, createIdFactory, openSurface, surfaceIdsInTree } from "@/ui/workbench/protocol";
import { useSurfaceFrameHotkeys } from "@/ui/workbench/frame/useSurfaceFrameHotkeys";
import { SurfaceTabMenu } from "@/ui/workbench/frame/SurfaceTabMenu";
import { TiledLayout } from "../TiledLayout";

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function mountTabs() {
  const ids = createIdFactory();
  const logs = openSurface(createDefaultLayout(ids), {
    kind: "logs", title: "Logs A", regionAffinity: "right", placement: "tab",
  }, ids);
  const terminal = openSurface(logs.state, {
    kind: "terminal", title: "Terminal B", regionAffinity: "right", placement: "tab",
  }, ids);
  let layout!: ReturnType<typeof useLayoutPort>;
  function Workbench() {
    layout = useLayoutPort();
    useSurfaceFrameHotkeys(layout);
    const tab = layout.state.surfaces[terminal.surfaceId];
    return <>
      {layout.state.regions.right.activeSurfaceId === tab.id && (
        <SurfaceTabMenu surface={tab} port={layout}>
          <button type="button">Terminal tab</button>
        </SurfaceTabMenu>
      )}
      <TiledLayout port={layout} renderSurface={surface => <input aria-label={surface.title} />} />
    </>;
  }
  render(
    <LensRuntimeProvider runtime={createTestRuntime()}>
      <WorkbenchEngineProvider>
        <LayoutStoreProvider ephemeral initialLayout={terminal.state}>
          <Workbench />
        </LayoutStoreProvider>
      </WorkbenchEngineProvider>
    </LensRuntimeProvider>,
  );
  return { get state() { return layout.state; }, terminal: terminal.surfaceId, logs: logs.surfaceId };
}

it.each([
  ["row", "Escape"],
  ["menu", "Control+w"],
  ["tab menu", "Escape"],
  ["chord", "Escape"],
])("moves actual focus through %s Pop out and %s return without touching the sibling", async (entry, close) => {
  const panes = mountTabs();
  const row = document.querySelector<HTMLElement>('[data-surface-frame="rail"]')!;
  if (entry === "row") {
    const button = within(row).getByRole("button", { name: "Pop out" });
    button.focus();
    fireEvent.click(button);
  } else if (entry === "menu" || entry === "tab menu") {
    if (entry === "menu") {
      const more = within(row).getByRole("button", { name: "More for Terminal B" });
      more.focus();
      fireEvent.keyDown(more, { key: "Enter" });
    } else {
      fireEvent.contextMenu(screen.getByRole("button", { name: "Terminal tab" }));
    }
    const menu = await screen.findByRole("menu");
    const pop = within(menu).getByText("Pop out").closest<HTMLElement>('[role="menuitem"]')!;
    pop.focus();
    fireEvent.keyDown(document.activeElement!, { key: "Enter" });
    // Radix returns focus when its menu's focus scope unmounts on the next task.
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  } else {
    screen.getByRole("textbox", { name: "Terminal B" }).focus();
    fireEvent.keyDown(document.activeElement!, { key: "k", ctrlKey: true });
    fireEvent.keyDown(document.activeElement!, { key: "f", ctrlKey: true });
  }
  const floating = document.querySelector<HTMLElement>("[data-floating-overlay]")!;
  expect(floating?.dataset.surfaceId).toBe(panes.terminal);
  expect(floating.contains(document.activeElement)).toBe(true);
  expect(panes.state.activeSurfaceId).toBe(panes.terminal);

  fireEvent.keyDown(document.activeElement!, close === "Escape" ? { key: "Escape" } : { key: "w", ctrlKey: true });
  expect(panes.state.floating).toHaveLength(0);
  expect(panes.state.activeSurfaceId).toBe(panes.terminal);
  expect(surfaceIdsInTree(panes.state.regions.right.tree)).toEqual(expect.arrayContaining([panes.terminal, panes.logs]));
  expect(document.activeElement?.closest<HTMLElement>('[data-surface-frame="rail"]')?.dataset.surfaceId).toBe(panes.terminal);
});
