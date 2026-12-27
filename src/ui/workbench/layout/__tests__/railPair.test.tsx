// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import { railSplit } from "@/ui/workbench/frame/surfaceFrameLayout";
import { RailStripSeat } from "@/ui/workbench/frame/SurfaceFrameRailSeat";
import { createDefaultLayout, createIdFactory, openSurface, surfaceIdsInTree } from "@/ui/workbench/protocol";
import { TiledLayout } from "../TiledLayout";

// rail split (register A-010, A-011, B-080 to B-083): Split right / down in
// the right rail pairs the pane with another open tab (no duplicate), the
// companion carries Swap and ×, and × puts it back in the tab strip.

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function mount(tabs: ReadonlyArray<"logs" | "terminal" | "files">) {
  const ids = createIdFactory();
  let state = createDefaultLayout(ids);
  const opened: string[] = [];
  for (const kind of tabs) {
    const result = openSurface(state, {
      kind,
      title: kind === "logs" ? "Logs A" : kind === "terminal" ? "Terminal B" : "Files",
      regionAffinity: "right",
      placement: "tab",
      ...(kind === "files" ? { cardinality: 1 as const } : {}),
    }, ids);
    state = result.state;
    opened.push(result.surfaceId);
  }
  let layout!: ReturnType<typeof useLayoutPort>;
  function Workbench() {
    layout = useLayoutPort();
    return <>
      <TiledLayout port={layout} renderSurface={(surface) => <div>{surface.title}</div>} />
      <div data-testid="rail-seat"><RailStripSeat port={layout} /></div>
    </>;
  }
  const view = render(
    <LensRuntimeProvider runtime={createTestRuntime()}>
      <WorkbenchEngineProvider>
        <LayoutStoreProvider ephemeral initialLayout={state}>
          <Workbench />
        </LayoutStoreProvider>
      </WorkbenchEngineProvider>
    </LensRuntimeProvider>,
  );
  return { view, opened, get layout() { return layout; } };
}

it("pairs a singleton Files tab with an existing rail tab through the real Split button", () => {
  const harness = mount(["logs", "files"]);
  const [logs, files] = harness.opened;
  // The rail pane's own Split right, in the rail's seated row (the
  // work-area pane now draws its own row with a Split right of its own).
  const button = within(harness.view.getByTestId("rail-seat")).getByRole("button", { name: /^Split right/ });
  fireEvent.click(button);
  const tree = harness.layout.state.regions.right.tree!;
  expect(tree.type).toBe("split");
  expect(surfaceIdsInTree(tree).sort()).toEqual([logs, files].sort());
});

it("does not seat the hidden selected tab's actions when a background rail tab is expanded", () => {
  const harness = mount(["logs", "terminal"]);
  const [logs, terminal] = harness.opened;
  expect(harness.layout.state.regions.right.activeSurfaceId).toBe(terminal);
  act(() => harness.layout.maximizeSurface(logs!));
  expect(harness.layout.state.maximized?.surfaceId).toBe(logs);
  expect(harness.view.container.querySelector(
    `[data-surface-id-seated="${terminal}"] [data-frame-action="close"]`,
  )).toBeNull();
});

it("shows the tab that is chosen while a pane is large, with one row for it", () => {
  const harness = mount(["logs", "terminal"]);
  const [logs, terminal] = harness.opened;
  act(() => harness.layout.maximizeSurface(logs!));
  const seated = () => harness.view.container.querySelector<HTMLElement>("[data-surface-id-seated]")?.dataset.surfaceIdSeated;
  expect(seated()).toBe(logs);
  act(() => harness.layout.focusSurface(terminal!));
  expect(seated()).toBe(terminal);
  const large = harness.view.container.querySelector<HTMLElement>(".lens-tile-maximized-layer")!;
  expect(large.querySelector<HTMLElement>("[data-surface-frame]")!.dataset.surfaceId).toBe(terminal);
  expect(large.querySelector("[data-surface-frame-row]")).toBeNull();
  expect(within(harness.view.getByTestId("rail-seat")).getByRole("button", { name: "Restore" })).toBeTruthy();
});

it("gives the large pane of a pair the same one row, and the other pane when its tab is chosen", () => {
  const harness = mount(["logs", "terminal"]);
  const [logs, terminal] = harness.opened;
  act(() => railSplit(harness.layout, terminal!, "row"));
  act(() => harness.layout.maximizeSurface(logs!));
  const large = () => harness.view.container.querySelector<HTMLElement>(".lens-tile-maximized-layer")!;
  expect(large().dataset.inPlace).toBe("large");
  expect(large().querySelector("[data-surface-frame-row]")).toBeNull();
  act(() => harness.layout.focusSurface(terminal!));
  expect(large().querySelector<HTMLElement>("[data-surface-frame]")!.dataset.surfaceId).toBe(terminal);
  // The other pane of the pair paints nothing and takes nothing while it is covered.
  const covered = harness.view.container.querySelectorAll<HTMLElement>(".lens-tile-pane[data-behind-maximized]");
  expect([...covered].map((pane) => [pane.querySelector<HTMLElement>("[data-surface-frame]")!.dataset.surfaceId, pane.inert]))
    .toEqual([[logs, true]]);
  act(() => harness.layout.restoreMaximizedSurface());
  expect(harness.view.container.querySelector("[data-behind-maximized]")).toBeNull();
  expect([...harness.view.container.querySelectorAll<HTMLElement>(".lens-tile-pane")].some((pane) => pane.inert)).toBe(false);
  expect(harness.layout.state.regions.right.tree!.type).toBe("split");
});

it("pairs the rail pane with the other open tab, without opening a copy", () => {
  const harness = mount(["logs", "terminal"]);
  const [logs, terminal] = harness.opened;
  const before = Object.keys(harness.layout.state.surfaces).length;
  act(() => railSplit(harness.layout, terminal!, "row"));
  const tree = harness.layout.state.regions.right.tree!;
  expect(tree.type).toBe("split");
  expect(Object.keys(harness.layout.state.surfaces)).toHaveLength(before);
  expect(surfaceIdsInTree(tree).sort()).toEqual([logs, terminal].sort());
});

it("gives the companion Swap and ×, and × puts it back in the tab strip", () => {
  const harness = mount(["logs", "terminal"]);
  const [logs, terminal] = harness.opened;
  act(() => railSplit(harness.layout, terminal!, "row"));
  const swap = harness.view.container.querySelector<HTMLElement>('[data-frame-companion-action="swap"]');
  const unpair = harness.view.container.querySelector<HTMLElement>('[data-frame-companion-action="unpair"]');
  expect(swap).not.toBeNull();
  expect(unpair).not.toBeNull();
  // Only one pane of the pair is the companion.
  expect(harness.view.container.querySelectorAll("[data-frame-companion]")).toHaveLength(1);

  act(() => { fireEvent.click(swap!); });
  expect(harness.layout.state.regions.right.tree?.type).toBe("split");

  act(() => { fireEvent.click(harness.view.container.querySelector<HTMLElement>('[data-frame-companion-action="unpair"]')!); });
  const tree = harness.layout.state.regions.right.tree!;
  expect(tree.type).toBe("leaf");
  expect(surfaceIdsInTree(tree).sort()).toEqual([logs, terminal].sort());
});

it("with no other tab, the second pane is the New pane picker (the prompt to open one)", () => {
  const harness = mount(["logs"]);
  const [logs] = harness.opened;
  act(() => railSplit(harness.layout, logs!, "column"));
  const state = harness.layout.state;
  const tree = state.regions.right.tree!;
  expect(tree.type === "split" && tree.direction).toBe("column");
  const kinds = surfaceIdsInTree(tree).map((id) => state.surfaces[id]?.kind);
  expect(kinds.sort()).toEqual(["logs", "picker"]);
});
