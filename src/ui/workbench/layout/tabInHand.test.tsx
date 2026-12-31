// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import { createDefaultLayout, createIdFactory, leafTabIds, mainPaneLeaf, openTab, openSurface, surfaceIdsInTree } from "@/ui/workbench/protocol";
import { setActiveViewSlotLocks } from "@/stores/workbench/layout/viewSlotLocks";
import { getPreviewPlacement, setPreviewPlacement } from "@/stores/workbench/explorer/previewPlacement";
import { followEdge } from "./edgeMoves";
import { TAB_DROP_DWELL_MS } from "./paneTabStripModel";
import { TiledLayout } from "./TiledLayout";

const TAB = 100;
/** The center is 700 wide, the side begins at 700; every tab is 100 wide, and the strips are at the top. */
function boxOf(element: Element): DOMRect {
  const right = element.closest(".lens-tiled-side");
  const tab = element.closest("[data-drag-tab]");
  if (element === tab) {
    const all = [...document.querySelectorAll("[data-pane-tabs] [data-drag-tab]")];
    return new DOMRect(Math.max(0, all.indexOf(tab)) * TAB, 0, TAB, 40);
  }
  if (element.matches("[data-pane-tabs]")) return new DOMRect(0, 0, 700, 40);
  if (element.matches(".lens-tiled-main, [data-pane-leaf]")) return new DOMRect(0, 0, 700, 700);
  if (element === right) return new DOMRect(700, 0, 300, 700);
  return new DOMRect(0, 0, 0, 0);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("PointerEvent", class extends MouseEvent {
    pointerId = 1; isPrimary = true;
  });
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) { return boxOf(this); });
});
afterEach(() => {
  cleanup();
  document.querySelectorAll(".lens-tab-in-hand, .lens-lands").forEach((element) => element.remove());
  vi.runOnlyPendingTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function mount({ side = false, kind = "page" }: { side?: boolean; kind?: "page" | "files" } = {}) {
  const ids = createIdFactory();
  let state = createDefaultLayout(ids);
  const chat = state.activeSurfaceId!;
  const opened = openTab(state, kind === "files" ? { kind, title: "Files" } : { kind, title: "Board", params: { contributionId: "board" } }, ids, { target: "current" });
  state = opened.state;
  let files = "";
  if (side) {
    const one = openSurface(state, { kind: "page", title: "Notes", params: { contributionId: "notes" }, regionAffinity: "right", placement: "tab" }, ids);
    state = one.state;
    files = one.surfaceId;
  }
  let layout!: ReturnType<typeof useLayoutPort>;
  function Workbench() {
    layout = useLayoutPort();
    return <TiledLayout port={layout} renderSurface={(surface) => <div>body:{surface.title}</div>} />;
  }
  render(
    <LensRuntimeProvider runtime={createTestRuntime()}>
      <WorkbenchEngineProvider><LayoutStoreProvider ephemeral initialLayout={state}><Workbench /></LayoutStoreProvider></WorkbenchEngineProvider>
    </LensRuntimeProvider>,
  );
  return { chat, board: opened.surfaceId, files, get state() { return layout.state; }, main: () => leafTabIds(mainPaneLeaf(layout.state)!), side: () => surfaceIdsInTree(layout.state.regions.right.tree) };
}
const tab = (id: string) => document.querySelector<HTMLElement>(`[data-pane-tabs] [data-drag-tab="${id}"]`)!;
const send = (type: string, x: number, y: number, on: EventTarget = window) => act(() => {
  on.dispatchEvent(new PointerEvent(type, { clientX: x, clientY: y, screenX: x, screenY: y, button: 0, bubbles: true, cancelable: true }));
});
const settle = (ms = 20) => act(() => { vi.advanceTimersByTime(ms); });
const inHand = () => document.querySelector(".lens-tab-in-hand");

function take(id: string, x: number) {
  send("pointerdown", x, 20, tab(id));
  send("pointermove", x + 10, 20);
  settle();
}

it("follows the pointer, the others make room, and the order changes when it is put down", async () => {
  const lens = mount();
  expect(lens.main()).toEqual([lens.chat, lens.board]);
  take(lens.board, 150);
  expect(inHand()).not.toBeNull();
  expect(tab(lens.board).dataset.tabAway).toBe("");
  send("pointermove", 20, 20);
  expect(tab(lens.chat).style.translate).toBe("100px 0");
  expect(lens.main()).toEqual([lens.chat, lens.board]);
  send("pointerup", 20, 20);
  await act(async () => {});
  expect(lens.main()).toEqual([lens.board, lens.chat]);
  expect(tab(lens.chat).style.translate).toBe("");
  expect(inHand()).toBeNull();
});

it("a press that hardly moves is a press", () => {
  const lens = mount();
  send("pointerdown", 150, 20, tab(lens.board));
  send("pointermove", 152, 21);
  expect(inHand()).toBeNull();
  send("pointerup", 152, 21);
  fireEvent.click(tab(lens.chat));
  expect(lens.state.regions.main.activeSurfaceId).toBe(lens.chat);
});

it("Escape puts it back", async () => {
  const lens = mount();
  take(lens.board, 150);
  send("pointermove", 20, 20);
  const drawn = vi.fn();
  const forget = followEdge("draw", drawn);
  act(() => { fireEvent.keyDown(document.body, { key: "Escape" }); });
  await act(async () => {});
  // The others are back too, and the outline of the open one with them.
  expect(drawn).toHaveBeenCalled();
  forget();
  send("pointerup", 20, 20);
  expect(lens.main()).toEqual([lens.chat, lens.board]);
  expect(inHand()).toBeNull();
  expect(document.documentElement.dataset.tabInHand).toBeUndefined();
});

it("at the right end it opens the closed side", async () => {
  const lens = mount();
  take(lens.board, 150);
  send("pointermove", 650, 300);
  expect(document.querySelector(".lens-lands")).not.toBeNull();
  send("pointerup", 650, 300);
  await act(async () => {});
  expect(lens.side()).toEqual([lens.board]);
  expect(document.querySelector(".lens-lands")).toBeNull();
});

it("over the side it is taken once the pointer rests there; in passing nothing changes", async () => {
  const lens = mount({ side: true });
  take(lens.board, 150);
  send("pointermove", 850, 300);
  send("pointerup", 850, 300);
  await act(async () => {});
  expect(lens.side()).toEqual([lens.files]);
  take(lens.board, 150);
  send("pointermove", 850, 300);
  settle(TAB_DROP_DWELL_MS + 20);
  send("pointerup", 850, 300);
  await act(async () => {});
  expect(lens.side()).toEqual([lens.files, lens.board]);
});

it("let go outside the window it gets a window of its own", async () => {
  const lens = mount();
  const moveTabsToWindow = vi.fn(async () => ({ ok: true as const, windowId: "popout-x1", surfaceIds: [lens.board] }));
  vi.stubGlobal("lensElectron", { moveTabsToWindow });
  take(lens.board, 150);
  send("pointermove", window.innerWidth + 40, 30);
  send("pointerup", window.innerWidth + 40, 30);
  await act(async () => { await vi.advanceTimersByTimeAsync(10); });
  expect(moveTabsToWindow).toHaveBeenCalledTimes(1);
});

it("across the side and out of the window, it still gets its window after a rest", async () => {
  const lens = mount({ side: true });
  const moveTabsToWindow = vi.fn(async () => ({ ok: true as const, windowId: "popout-x1", surfaceIds: [lens.board] }));
  vi.stubGlobal("lensElectron", { moveTabsToWindow });
  take(lens.board, 150);
  send("pointermove", 850, 300);
  send("pointermove", window.innerWidth + 40, 300);
  settle(TAB_DROP_DWELL_MS + 20);
  send("pointerup", window.innerWidth + 40, 300);
  await act(async () => { await vi.advanceTimersByTimeAsync(10); });
  expect(moveTabsToWindow).toHaveBeenCalledTimes(1);
  expect(lens.side()).toEqual([lens.files]);
});

it("a quick throw counts from where the pointer is, not from where it was pressed", async () => {
  const lens = mount();
  send("pointerdown", 150, 20, tab(lens.board));
  send("pointermove", 20, 20);
  settle();
  send("pointerup", 20, 20);
  await act(async () => {});
  expect(lens.main()).toEqual([lens.board, lens.chat]);
});

it("let go before the first picture it lands where the pointer is", async () => {
  const lens = mount();
  send("pointerdown", 150, 20, tab(lens.board));
  send("pointermove", 100, 20);
  send("pointerup", 20, 20);
  await act(async () => {});
  expect(lens.main()).toEqual([lens.board, lens.chat]);
});

const further = (id: string) => act(() => { fireEvent.keyDown(tab(id), { key: "PageDown", ctrlKey: true, shiftKey: true }); });

it("a side the view keeps shut takes no tab, by keyboard or by hand", async () => {
  setActiveViewSlotLocks({ right: { mode: "locked-closed" } });
  try {
    const lens = mount();
    further(lens.board);
    expect(lens.main()).toEqual([lens.chat, lens.board]);
    take(lens.board, 150);
    send("pointermove", 650, 300);
    send("pointerup", 650, 300);
    await act(async () => {});
    // Splitting is on in tests: it may stand beside the chat, but it stays in the center.
    expect(surfaceIdsInTree(lens.state.regions.main.tree)).toContain(lens.board);
    expect(lens.side()).toEqual([]);
  } finally {
    setActiveViewSlotLocks({});
  }
});

it("files put into the right side by keyboard open there from then on", () => {
  setPreviewPlacement("center");
  const lens = mount({ kind: "files" });
  further(lens.board);
  expect(lens.side()).toEqual([lens.board]);
  expect(getPreviewPlacement()).toBe("right");
});
