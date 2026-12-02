// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import { railSplit } from "@/ui/workbench/frame/surfaceFrameLayout";
import { createDefaultLayout, createIdFactory, openSurface, surfaceIdsInTree } from "@/ui/workbench/protocol";
import { TiledLayout } from "../TiledLayout";

// v23 rail split (register A-010, A-011, B-080 to B-083): Split right / down in
// the right rail pairs the pane with another open tab (no duplicate), the
// companion carries Swap and ×, and × puts it back in the tab strip.

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function mount(tabs: ReadonlyArray<"logs" | "terminal">) {
  const ids = createIdFactory();
  let state = createDefaultLayout(ids);
  const opened: string[] = [];
  for (const kind of tabs) {
    const result = openSurface(state, { kind, title: kind === "logs" ? "Logs A" : "Terminal B", regionAffinity: "right", placement: "tab" }, ids);
    state = result.state;
    opened.push(result.surfaceId);
  }
  let layout!: ReturnType<typeof useLayoutPort>;
  function Workbench() {
    layout = useLayoutPort();
    return <TiledLayout port={layout} renderSurface={(surface) => <div>{surface.title}</div>} />;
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
