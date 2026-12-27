// @vitest-environment jsdom
// Where panes do not split, the edge of a pane is the pane: no edge preview, and
// a tab that rested there joins the tabs.
import { act, cleanup, createEvent, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import {
  closeSurface,
  createDefaultLayout,
  createIdFactory,
  leafTabIds,
  moveTab,
  openTab,
  treeLeaves,
  type SurfaceOpenInput,
} from "@/ui/workbench/protocol";
import { TiledLayout } from "../TiledLayout";
import { PANE_TAB_MIME, paneDropZoneAt, TAB_DROP_DWELL_MS } from "../paneTabStripModel";

vi.mock("@/lib/buildFeatures", () => ({ egregoreChatEnabled: true, paneSplittingEnabled: false }));

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
    left: 0, top: 0, width: 400, height: 400, right: 400, bottom: 400, x: 0, y: 0, toJSON() {},
  } as DOMRect);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const page = (id: string): SurfaceOpenInput => ({ kind: "page", title: id, params: { contributionId: id } });
const terminal: SurfaceOpenInput = {
  kind: "terminal",
  title: "Shell",
  terminalBinding: { endpoint: { providerId: "test.terminal", endpointId: "one" } },
};

function mount(initialLayout: ReturnType<typeof createDefaultLayout>) {
  let layout!: ReturnType<typeof useLayoutPort>;
  function Workbench() {
    layout = useLayoutPort();
    return <TiledLayout port={layout} renderSurface={(surface) => <div>body:{surface.title}</div>} />;
  }
  const view = render(
    <LensRuntimeProvider runtime={createTestRuntime()}>
      <WorkbenchEngineProvider>
        <LayoutStoreProvider ephemeral initialLayout={initialLayout}>
          <Workbench />
        </LayoutStoreProvider>
      </WorkbenchEngineProvider>
    </LensRuntimeProvider>,
  );
  return { view, get panes() { return treeLeaves(layout.state.regions.main.tree).map(leafTabIds); }, get layout() { return layout; } };
}

function drag(type: "dragOver" | "drop", target: HTMLElement, surfaceId: string) {
  const event = createEvent[type](target, { bubbles: true, cancelable: true });
  Object.defineProperties(event, {
    clientX: { value: 395 },
    clientY: { value: 200 },
    dataTransfer: {
      value: { types: [PANE_TAB_MIME], getData: () => surfaceId, dropEffect: "none", effectAllowed: "move" },
    },
  });
  act(() => { fireEvent(target, event); });
}

it("an edge is the centre", () => {
  const rect = { left: 0, top: 0, width: 400, height: 400 };
  expect(paneDropZoneAt(rect, 395, 200)).toBe("center");
  expect(paneDropZoneAt(rect, 395, 200, 0.25, true)).toBe("right");
});

it("a terminal dropped on the edge of main becomes a tab there after resting, with no edge preview", () => {
  const ids = createIdFactory();
  const start = createDefaultLayout(ids);
  const chat = start.activeSurfaceId;
  const opened = openTab(start, terminal, ids);
  const harness = mount(opened.state);
  const frame = harness.view.container.querySelector<HTMLElement>("[data-pane-leaf]")!;
  drag("dragOver", frame, opened.surfaceId);
  expect(frame.querySelector(".lens-pane-drop-zone")).toBeNull();
  // A drop in passing changes nothing.
  drag("drop", frame, opened.surfaceId);
  expect(harness.panes).toEqual([[chat], [opened.surfaceId]]);
  drag("dragOver", frame, opened.surfaceId);
  act(() => { vi.advanceTimersByTime(TAB_DROP_DWELL_MS + 1); });
  expect(frame.querySelector('.lens-pane-drop-zone[data-zone="center"]')).not.toBeNull();
  drag("drop", frame, opened.surfaceId);
  expect(harness.panes).toEqual([[chat, opened.surfaceId]]);
});

it("a page left alone in the bottom pane goes to main when the last terminal closes", () => {
  const ids = createIdFactory();
  const start = createDefaultLayout(ids);
  const chat = start.activeSurfaceId;
  const shell = openTab(start, terminal, ids);
  const a = openTab(shell.state, page("a"), ids, { target: "current", from: chat });
  const bottom = treeLeaves(a.state.regions.main.tree)[1]!;
  const mixed = moveTab(a.state, a.surfaceId, { kind: "tab", leafId: bottom.id }, ids);
  expect(treeLeaves(closeSurface(mixed, shell.surfaceId, ids).regions.main.tree)).toHaveLength(2);
  const harness = mount(mixed);
  expect(harness.panes).toEqual([[chat], [shell.surfaceId, a.surfaceId]]);
  act(() => harness.layout.closeSurface(shell.surfaceId));
  expect(harness.panes).toEqual([[chat, a.surfaceId]]);
});
