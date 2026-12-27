// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/ui/design/primitives";
import { clearPanelDrags, isPanelDragActive, setPanelDragActive } from "@/ui/workbench/routing/panelDragSignals";
import { beginPaneTabDrag, endPaneTabDrag, isPaneTabDragActive } from "@/ui/workbench/layout/paneTabStripModel";
import { installPageClicks } from "./pageClicks";

// jsdom draws nothing: this is where a menu stands, and what lies on top of it.
let place = { left: 20, top: 20, width: 100, height: 60 };
let onTop: () => Element | null;
let stop: () => void;
let warn: ReturnType<typeof vi.spyOn>;
const lines = () => warn.mock.calls.map((call: unknown[]) => String(call[0])).filter((line: string) => line.includes("freed"));
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 220)); });
const pointer = (type: string, target: EventTarget = document.body) => target.dispatchEvent(new Event(type, { bubbles: true }));

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  place = { left: 20, top: 20, width: 100, height: 60 };
  onTop = () => document.querySelector('[role="menu"]');
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return DOMRect.fromRect(this.matches('[role="menu"]') ? { x: place.left, y: place.top, ...place } : {});
  });
  document.elementFromPoint = () => onTop();
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  stop = installPageClicks("main", [
    { name: "resize", active: isPanelDragActive, clear: clearPanelDrags },
    { name: "tab", active: isPaneTabDragActive, clear: endPaneTabDrag, native: true },
  ]);
});
afterEach(() => {
  stop();
  cleanup();
  clearPanelDrags();
  endPaneTabDrag();
  document.body.replaceChildren();
  document.body.removeAttribute("style");
  Reflect.deleteProperty(document, "elementFromPoint");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const Menu = ({ open, name }: { open: boolean; name: string }) => (
  <DropdownMenu open={open}>
    <DropdownMenuTrigger>{name}</DropdownMenuTrigger>
    <DropdownMenuContent><DropdownMenuItem>{`${name} item`}</DropdownMenuItem></DropdownMenuContent>
  </DropdownMenu>
);

it("frees the page after two menus close at the same moment", async () => {
  const view = render(<><Menu open name="first" /><Menu open name="second" /></>);
  await settle();
  expect(document.body.style.pointerEvents).toBe("none");
  view.rerender(<><Menu open={false} name="first" /><Menu open={false} name="second" /></>);
  expect(document.querySelector('[role="menu"]')).toBeNull();
  await settle();
  expect(document.body.style.pointerEvents).toBe("");
  expect(lines()).toEqual(["[lens:press] freed layer=body-lock window=main"]);
});

it("leaves the page locked while a menu is open, whatever happens", async () => {
  render(<Menu open name="only" />);
  await settle();
  pointer("pointerdown");
  pointer("pointerup");
  window.dispatchEvent(new Event("focus"));
  await settle();
  expect(document.body.style.pointerEvents).toBe("none");
  expect(document.querySelector('[role="menu"]')).not.toBeNull();
  expect(lines()).toEqual([]);
});

const Own = () => (
  <DropdownMenu defaultOpen>
    <DropdownMenuTrigger>own</DropdownMenuTrigger>
    <DropdownMenuContent><DropdownMenuItem>item</DropdownMenuItem></DropdownMenuContent>
  </DropdownMenu>
);

it.each([
  ["outside", () => { place = { left: 20, top: -400, width: 100, height: 60 }; }],
  ["empty", () => { place = { left: 20, top: 20, width: 0, height: 0 }; }],
  ["covered", () => { onTop = () => document.body; }],
])("closes a menu that is open but cannot be seen: %s", async (kind, arrange) => {
  arrange();
  render(<Own />);
  await settle();
  await settle();
  expect(document.querySelector('[role="menu"]')).toBeNull();
  expect(document.body.style.pointerEvents).toBe("");
  expect(lines()).toEqual([`[lens:press] freed layer=menu-${kind} window=main`]);
});

it("does not wait for ever for a menu that never finishes closing", async () => {
  document.body.innerHTML = '<div role="menu" data-state="closed" style="pointer-events: auto"></div>';
  document.body.style.pointerEvents = "none";
  await settle();
  expect(document.body.style.pointerEvents).toBe("none");
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 1050)); });
  expect(document.body.style.pointerEvents).toBe("");
});

it("gives a root that stayed inert and hidden back, but not behind a dialog", async () => {
  document.body.innerHTML = '<div id="root" inert aria-hidden="true"></div><section role="dialog" aria-modal="true"></section>';
  const root = document.getElementById("root")!;
  await settle();
  expect(root.hasAttribute("inert")).toBe(true);
  document.querySelector("section")!.remove();
  await settle();
  expect([root.hasAttribute("inert"), root.hasAttribute("aria-hidden")]).toEqual([false, false]);
  expect(lines()).toEqual(["root-inert", "root-aria-hidden"].map(name => `[lens:press] freed layer=${name} window=main`));
});

it("leaves the page locked while a phone still waits for its styles", async () => {
  document.body.innerHTML = '<div id="root" inert style="visibility:hidden"></div>';
  const root = document.getElementById("root")!;
  pointer("pointerdown");
  pointer("pointerup");
  await settle();
  expect(root.hasAttribute("inert")).toBe(true);
  expect(lines()).toEqual([]);
});

it("ends a drag that nobody ended, and none that runs", async () => {
  pointer("pointerdown");
  setPanelDragActive(true, "vertical");
  window.dispatchEvent(new Event("focus"));
  await settle();
  expect(isPanelDragActive()).toBe(true);
  pointer("pointerup");
  await settle();
  expect(isPanelDragActive()).toBe(false);
  expect(document.documentElement.dataset.lensPanelDragActive).toBeUndefined();
  // The late end of that drag changes nothing.
  setPanelDragActive(false, "vertical");
  expect(isPanelDragActive()).toBe(false);
});

it("keeps a tab drag until the next press, because the browser moves it", async () => {
  beginPaneTabDrag();
  pointer("pointercancel");
  window.dispatchEvent(new Event("focus"));
  await settle();
  expect(isPaneTabDragActive()).toBe(true);
  pointer("pointerdown");
  expect(isPaneTabDragActive()).toBe(false);
});

it("lets presses through an empty layer and names it without what it was for", async () => {
  document.body.innerHTML = '<div class="lens-overlay-band" data-overlay-kind="/private"></div><div class="lens-dialog-frame-overlay"><p>Text</p></div>';
  await settle();
  const [band, full] = document.body.children;
  expect(band!.hasAttribute("data-left-behind")).toBe(true);
  expect(full!.hasAttribute("data-left-behind")).toBe(false);
  expect(band!.isConnected).toBe(true);
  expect(lines()).toEqual(["[lens:press] freed layer=empty:.lens-overlay-band window=main"]);
});
