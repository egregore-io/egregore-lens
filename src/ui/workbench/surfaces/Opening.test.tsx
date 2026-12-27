// @vitest-environment jsdom
import { StrictMode } from "react";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { OpeningHost } from "./Opening";
import { beginFirstChatBoot, replayOpening, takeFirstChatIntro } from "./firstChatIntro";
import { DEFAULT_APPEARANCE } from "@/lib/appearance";
import { writeThemingAppearance } from "@/lib/themingStore";
import { TILING_LAYOUT_STORAGE_KEY, LEGACY_RAIL_SHELL_STORAGE_KEY } from "@/stores/workbench/layout/persistence";
import { longestWait, openingTiming, settleLimit, settleTime, shortTiming } from "./openingTiming";

const draw = vi.hoisted(() => vi.fn());
vi.mock("./CameraArt", async () => {
  const { forwardRef, useImperativeHandle } = await import("react");
  return { CameraArt: forwardRef((_, ref) => {
    useImperativeHandle(ref, () => ({ draw }));
    return null;
  }) };
});

function boot(reduced = false) {
  const motion = Object.assign(new EventTarget(), { matches: reduced });
  vi.stubGlobal("matchMedia", () => motion);
  let id = 0;
  const frames = new Map<number, FrameRequestCallback>();
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => { frames.set(++id, cb); return id; });
  vi.stubGlobal("cancelAnimationFrame", (n: number) => frames.delete(n));
  vi.spyOn(performance, "now").mockReturnValue(100);
  const view = render(<StrictMode><OpeningHost initial={beginFirstChatBoot(true)} /></StrictMode>);
  return {
    frames, motion, view,
    frame(ms: number) {
      const pending = [...frames.values()];
      frames.clear();
      act(() => pending.forEach(cb => cb(ms + 100)));
    },
    ready() {
      view.container.setAttribute("data-lens-opening-ready", "");
      Object.assign(view.container, { getClientRects: () => [new DOMRect(0, 0, 600, 450)] });
    },
  };
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  draw.mockReset();
});

it("waits before the shutter, samples fewer points after a slow frame and finishes on the page", () => {
  const f = boot();
  f.frame(800);
  f.frame(3000);
  expect(draw.mock.lastCall![0]).toBeLessThan(openingTiming.shutter);
  expect(draw.mock.lastCall![1]).toBe(true);
  f.ready();
  f.frame(3020);
  f.frame(3036);
  expect(draw.mock.lastCall![0]).toBeGreaterThanOrEqual(openingTiming.wait);
  f.frame(3036 + (openingTiming.end - openingTiming.wait) * 1000 + 10);
  expect(f.frames.size).toBe(0);
  expect(document.querySelector("[data-lens-opening]")).toBeNull();
});

it("uses the full sequence on both starts and replays on request", () => {
  const f = boot();
  f.ready();
  f.frame(16);
  f.frame(openingTiming.end * 1000);
  expect(f.frames.size).toBe(0);
  f.view.unmount();
  const next = boot();
  expect(document.querySelector('[data-lens-opening="later"]')).toBeTruthy();
  next.ready();
  next.frame(20);
  next.frame(shortTiming.end * 1000);
  expect(next.frames.size).toBe(1);
  next.frame(openingTiming.end * 1000);
  expect(next.frames.size).toBe(0);
  act(replayOpening);
  expect(next.frames.size).toBe(1);
  next.frame(1800);
  expect(next.frames.size).toBe(1);
  next.frame(openingTiming.end * 1000);
  expect(next.frames.size).toBe(0);
});

it("absorbs clicks and keys on first boot until the final frame", () => {
  const f = boot();
  const button = document.createElement("button");
  f.view.container.append(button);
  const activate = vi.fn();
  button.onclick = button.onkeydown = activate;
  f.ready();
  for (const time of [16, openingTiming.end * 1000 - 1]) {
    f.frame(time);
    expect(fireEvent.pointerDown(button)).toBe(false);
    expect(fireEvent.click(button)).toBe(false);
    expect(fireEvent.keyDown(button, { key: "Escape" })).toBe(false);
    expect(fireEvent.keyDown(button, { key: "Enter" })).toBe(false);
    expect(activate).not.toHaveBeenCalled();
    expect(f.frames.size).toBe(1);
  }
  f.frame(openingTiming.end * 1000);
  expect(document.querySelector("[data-lens-opening]")).toBeNull();
  fireEvent.click(button);
  fireEvent.keyDown(button, { key: "Enter" });
  expect(activate).toHaveBeenCalledTimes(2);
});

it.each(["pointerdown", "keydown"])("skips a Settings replay on %s", event => {
  const f = boot();
  act(replayOpening);
  fireEvent(window, new Event(event));
  expect(f.frames.size).toBe(0);
  expect(document.querySelector("[data-lens-opening]")).toBeNull();
});

it("covers the loading with one still picture in reduced motion, and replays nothing", () => {
  const f = boot(true);
  f.frame(100);
  f.frame(3000);
  expect(new Set(draw.mock.calls.map(([seconds]) => seconds))).toEqual(new Set([openingTiming.wait]));
  f.ready();
  f.frame(3400);
  f.frame(3420);
  expect(document.querySelector("[data-lens-opening]")).toBeNull();
  act(replayOpening);
  expect(f.frames.size).toBe(0);
});

it("stands still when reduced motion is enabled mid-opening, and still covers the loading", () => {
  const f = boot();
  f.motion.matches = true;
  act(() => { f.motion.dispatchEvent(new Event("change")); });
  f.frame(500);
  expect(document.querySelector("[data-waiting]")).toBeTruthy();
  f.ready();
  f.frame(900);
  f.frame(920);
  expect(f.frames.size).toBe(0);
});

it("waits until nothing more comes in, but not for a chat that never rests", async () => {
  const f = boot();
  f.ready();
  let at = 0;
  const part = async (ms: number) => {
    f.view.container.append(document.createElement("p"));
    await act(async () => {});
    f.frame(at = ms);
  };
  for (const ms of [1300, 1500, 1700]) await part(ms);
  f.frame(at + settleTime * 1000 - 20);
  expect(document.querySelector("[data-waiting]")).toBeTruthy();
  f.frame(at + settleTime * 1000 + 1);
  expect(document.querySelector("[data-waiting]")).toBeNull();
  f.view.unmount();
  f.view.container.remove();
  const busy = boot();
  busy.ready();
  for (let ms = 100; ms < 100 + settleLimit * 1000; ms += 100) {
    busy.view.container.append(document.createElement("p"));
    await act(async () => {});
    busy.frame(ms);
  }
  expect(document.querySelector("[data-waiting]")).toBeTruthy();
  busy.frame(101 + settleLimit * 1000);
  expect(document.querySelector("[data-waiting]")).toBeNull();
});

it("shows a broken page at once", () => {
  const f = boot();
  f.frame(1500);
  f.view.container.innerHTML = '<div role="alert" data-lens-opening-failed></div>';
  Object.assign(f.view.container.firstElementChild!, { getClientRects: () => [new DOMRect(0, 0, 300, 200)] });
  f.frame(1520);
  expect(document.querySelector("[data-waiting]")).toBeNull();
});

it.each([60, 75, 144])("uses every refresh at %i Hz and never remeasures during the move", hz => {
  const f = boot();
  f.ready();
  const mark = document.createElement("div");
  mark.dataset.lensOpeningMark = "";
  f.view.container.append(mark);
  const rect = vi.spyOn(mark, "getBoundingClientRect").mockReturnValue(new DOMRect(17.25, 20, 185, 40));
  draw.mockClear();
  let count = 0;
  for (let frame = 1; frame / hz < openingTiming.end; frame++) {
    f.frame(frame * 1000 / hz);
    count++;
  }
  expect(draw).toHaveBeenCalledTimes(count);
  expect(rect).toHaveBeenCalledTimes(2);
  expect(draw.mock.lastCall![2].left).toBe(17.25);
  expect(draw.mock.calls.every(([, lean]) => !lean)).toBe(true);
  f.frame(openingTiming.end * 1000);
  expect(f.frames.size).toBe(0);
});

it.each([TILING_LAYOUT_STORAGE_KEY, LEGACY_RAIL_SHELL_STORAGE_KEY])("restores %s through the full opening", key => {
  localStorage.setItem(key, "{}");
  const f = boot();
  expect(takeFirstChatIntro()).toBe(false);
  const root = f.view.container;
  root.className = "lens-window-work";
  root.innerHTML = '<div class="lens-tiled-root"><button class="lens-rail-mark"><svg /></button></div>';
  const rail = new DOMRect(12, 14, 19, 19);
  Object.assign(root.firstElementChild!, { getClientRects: () => [rail] });
  vi.spyOn(root.querySelector("svg")!, "getBoundingClientRect").mockReturnValue(rail);
  f.frame(100);
  // An empty window frame must not unlock the camera.
  expect(draw.mock.lastCall![2]).toBeNull();
  root.firstElementChild!.setAttribute("data-lens-opening-pane", "");
  f.frame(200);
  f.frame(400);
  f.frame(3000);
  const overlay = document.querySelector<HTMLElement>('[data-lens-opening="later"]')!;
  expect(overlay.style.pointerEvents).toBe("none");
  expect(draw.mock.lastCall).toEqual([3, true, rail, undefined, false, true]);
  f.frame(4600);
  expect(f.frames.size).toBe(0);
  expect(root.querySelector("svg")).toBeTruthy();
});

it("holds the pieces still and out of focus before the flash when restoring slowly", () => {
  beginFirstChatBoot(true);
  const f = boot();
  f.frame(400);
  f.frame(5500);
  expect(document.querySelector("[data-lens-opening]")!.textContent).toBe("");
  expect(draw.mock.lastCall).toEqual([openingTiming.wait, true, null, undefined, true, true]);
  const calls = draw.mock.calls.length;
  f.ready();
  f.frame(5520);
  expect(draw.mock.calls).toHaveLength(calls);
  f.frame(5540);
  expect(draw.mock.lastCall![0]).toBeCloseTo(openingTiming.wait);
  f.frame(5540 + (openingTiming.shutter - openingTiming.wait) * 1000);
  expect(draw.mock.lastCall![0]).toBeCloseTo(openingTiming.shutter);
  f.frame(5540 + (openingTiming.end - openingTiming.wait) * 1000 + 10);
  expect(f.frames.size).toBe(0);
});

it.each(["pointerdown", "keydown"])("a press shows the page as soon as it is complete, never a half one: %s", event => {
  beginFirstChatBoot(true);
  const f = boot();
  fireEvent(window, new Event(event));
  f.frame(300);
  expect(document.querySelector("[data-lens-opening]")).toBeTruthy();
  f.ready();
  f.frame(500);
  f.frame(700);
  expect(document.querySelector("[data-lens-opening]")).toBeNull();
});

it("suppresses the opening with unavailable storage", () => {
  beginFirstChatBoot(true);
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("blocked"); });
  expect(beginFirstChatBoot(true)).toBeNull();
});

it("waits for a visible roster and every visible pane while ignoring hidden tabs", () => {
  beginFirstChatBoot(true);
  const f = boot();
  const root = f.view.container;
  root.innerHTML = `<aside data-lens-opening-agents></aside>
    <main data-lens-opening-pane></main><section data-lens-opening-pane data-lens-opening-pending></section>
    <div hidden><div data-lens-opening-pending></div></div>`;
  for (const node of root.querySelectorAll("*")) {
    Object.assign(node, { getClientRects: () => [new DOMRect(0, 0, 300, 200)] });
  }
  f.frame(200);
  f.frame(450);
  root.querySelector("section")!.removeAttribute("data-lens-opening-pending");
  f.frame(800);
  f.frame(1500);
  expect(document.querySelector("[data-waiting]")).toBeTruthy();
  root.querySelector("aside")!.innerHTML = "<div data-lens-opening-roster></div>";
  f.frame(1600);
  f.frame(1620);
  expect(document.querySelector("[data-waiting]")).toBeNull();
  expect(draw.mock.lastCall![0]).toBeCloseTo(openingTiming.wait);
  f.frame(5030);
  expect(f.frames.size).toBe(0);
});

it("does not wait for what stands beside the page", () => {
  beginFirstChatBoot(true);
  const f = boot();
  const root = f.view.container;
  root.innerHTML = `<main data-lens-opening-pane></main>
    <aside class="lens-tiled-side" data-lens-opening-pane><div data-lens-opening-pending></div></aside>
    <aside class="lens-tiled-dock"><div data-lens-opening-pending></div></aside>`;
  for (const node of root.querySelectorAll("*")) {
    Object.assign(node, { getClientRects: () => [new DOMRect(0, 0, 300, 200)] });
  }
  f.frame(200);
  f.frame(800);
  f.frame(1500);
  expect(document.querySelector("[data-waiting]")).toBeNull();
});

it("opens with the shutter after the longest wait, even if a part never settles", () => {
  const f = boot();
  f.frame(longestWait * 1000 - 1);
  expect(document.querySelector("[data-waiting]")).toBeTruthy();
  f.frame(longestWait * 1000);
  expect(document.querySelector("[data-lens-opening]:not([data-waiting])")).toBeTruthy();
  f.frame((longestWait + openingTiming.end - openingTiming.wait) * 1000 + 10);
  expect(document.querySelector("[data-lens-opening]")).toBeNull();
});

function restoredChat() {
  beginFirstChatBoot(true);
  const f = boot();
  const root = f.view.container;
  root.innerHTML = `<aside data-lens-opening-agents><div data-lens-opening-roster data-lens-opening-pending></div></aside>
    <main data-lens-opening-pane><div data-lens-opening-starting data-lens-opening-pending></div></main>`;
  for (const node of root.querySelectorAll("*")) {
    Object.assign(node, { getClientRects: () => [new DOMRect(0, 0, 300, 200)] });
  }
  f.frame(1500);
  root.querySelector("aside > div")!.removeAttribute("data-lens-opening-pending");
  f.frame(5000);
  return { ...f, chat: root.querySelector("main > div")! };
}

it("holds the later opening after members load until restored history paints at seven seconds", () => {
  const f = restoredChat();
  f.frame(6999);
  expect(document.querySelector('[data-lens-opening="later"][data-waiting]')).toBeTruthy();
  f.chat.removeAttribute("data-lens-opening-starting");
  f.chat.removeAttribute("data-lens-opening-pending");
  f.frame(7000);
  expect(document.querySelector("[data-waiting]")).toBeTruthy();
  f.frame(7016);
  expect(document.querySelector("[data-waiting]")).toBeNull();
  expect(draw.mock.lastCall![0]).toBeCloseTo(openingTiming.wait);
  f.frame(10850);
  expect(document.querySelector("[data-lens-opening]")).toBeNull();
});

it("without the opening one still picture covers the loading, and it goes when the page stands", () => {
  writeThemingAppearance({ ...DEFAULT_APPEARANCE, openingAnimation: false });
  const f = boot();
  f.frame(500);
  const pictures = draw.mock.calls.length;
  f.frame(4000);
  expect(document.querySelector("[data-lens-opening]")).toBeTruthy();
  expect(document.querySelector("[data-waiting]")).toBeNull();
  expect(draw).toHaveBeenCalledTimes(pictures);
  f.ready();
  f.frame(4100);
  f.frame(4100 + settleTime * 1000 + 20);
  expect(document.querySelector("[data-lens-opening]")).toBeNull();
  act(replayOpening);
  expect(document.querySelector('[data-lens-opening="replay"]')).toBeTruthy();
});
