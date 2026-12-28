// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useRef, useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import { RailStripSeat } from "@/ui/workbench/frame/SurfaceFrameRailSeat";
import { resetSurfaceHeadersForTest, useSurfaceHeader } from "@/ui/workbench/frame/surfaceHeader";
import { createDefaultLayout, createIdFactory, openSurface } from "@/ui/workbench/protocol";
import {
  isMovementActive,
  isPanelDragActive,
} from "@/ui/workbench/routing/panelDragSignals";
import * as railShell from "@/stores/workbench/railShell";
import { TiledLayout } from "../TiledLayout";
import { useGrowInPlace } from "../useGrowInPlace";

const TWO_SIZES = { growsInPlace: true };
const CENTRE = 1200;
const PLACE = 340;

type Moved = {
  frames: Keyframe[];
  animation: {
    onfinish: (() => void) | null;
    oncancel: (() => void) | null;
    cancel: ReturnType<typeof vi.fn>;
  };
};
let moves: Moved[] = [];
let calm = false;
let painted: number | null = null;

beforeEach(() => {
  moves = [];
  calm = false;
  painted = null;
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: calm && query.includes("reduced-motion"), addEventListener() {}, removeEventListener() {},
  }));
  Element.prototype.animate = function animate(frames) {
    const list = Array.isArray(frames) ? (frames as Keyframe[]) : [];
    const animation = {
      onfinish: null as (() => void) | null,
      oncancel: null as (() => void) | null,
      cancel: vi.fn(function (this: { oncancel: (() => void) | null }) {
        this.oncancel?.();
      }),
    };
    moves.push({ frames: list, animation });
    return animation as unknown as Animation;
  };
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(CENTRE);
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function rect(this: Element) {
    const width = this.classList.contains("lens-tiled-side") ? PLACE : painted ?? CENTRE;
    return { width, left: 0, right: width, top: 0, bottom: 0, height: 0, x: 0, y: 0, toJSON() {} } as DOMRect;
  });
});
afterEach(() => {
  cleanup();
  resetSurfaceHeadersForTest();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete (Element.prototype as Partial<Element>).animate;
});

function Pane({ asks }: { asks: boolean }) {
  useSurfaceHeader(asks ? TWO_SIZES : null);
  const [text, setText] = useState("");
  return <textarea aria-label="Draft" value={text} onChange={(event) => setText(event.target.value)} />;
}

function mount(asks: boolean) {
  const ids = createIdFactory();
  const pane = openSurface(createDefaultLayout(ids), {
    kind: "browser", title: "Pane", regionAffinity: "right", placement: "tab", cardinality: 1,
  }, ids);
  let layout!: ReturnType<typeof useLayoutPort>;
  function Workbench() {
    layout = useLayoutPort();
    return (
      <>
        <RailStripSeat port={layout} />
        <TiledLayout port={layout} renderSurface={(surface) => surface.id === pane.surfaceId ? <Pane asks={asks} /> : null} />
      </>
    );
  }
  const { container } = render(
    <LensRuntimeProvider runtime={createTestRuntime()}>
      <WorkbenchEngineProvider>
        <LayoutStoreProvider ephemeral initialLayout={pane.state}><Workbench /></LayoutStoreProvider>
      </WorkbenchEngineProvider>
    </LensRuntimeProvider>,
  );
  const seat = () => container.querySelector<HTMLElement>('[data-seat="rail-strip"]');
  return {
    container, seat,
    get layout() { return layout; },
    slot: () => screen.getByRole("textbox", { name: "Draft", hidden: true }).closest<HTMLElement>(".lens-tile-slot")!,
    content: () => container.querySelector<HTMLElement>(".lens-tiled-content")!,
    size: () => container.querySelector<HTMLElement>("[data-frame-size] button"),
    finish: () => act(() => moves.at(-1)!.animation.onfinish?.()),
    id: pane.surfaceId,
  };
}

it("grows out of its place and back as one mounted pane, with its row and text", () => {
  const pane = mount(true);
  const draft = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Draft" });
  fireEvent.change(draft, { target: { value: "not saved" } });
  const button = pane.size()!;
  expect(button.getAttribute("aria-label")).toBe("Expand");
  expect(button.closest("[data-frame-general]")).toBeNull();

  fireEvent.click(button);
  expect(moves).toHaveLength(1);
  // Compositor-only transform + opacity (no layout width/height animation).
  for (const frame of moves[0]!.frames) {
    expect(frame.width).toBeUndefined();
    expect(frame.height).toBeUndefined();
    expect(frame.transform).toBeTypeOf("string");
  }
  expect(isMovementActive()).toBe(true);
  expect(pane.slot().dataset.inPlace).toBe("growing");
  expect(pane.content().dataset.sideMotion).toBe("growing");
  pane.finish();
  expect(isMovementActive()).toBe(false);
  expect(pane.slot().dataset.inPlace).toBe("large");
  expect(pane.content().dataset.sideMotion).toBeUndefined();
  expect(pane.size()!.getAttribute("aria-label")).toBe("Restore");
  expect(pane.seat()).not.toBeNull();
  expect(pane.container.querySelector(".lens-tiled-side [data-surface-frame-row]")).toBeNull();

  fireEvent.click(pane.size()!);
  expect(moves).toHaveLength(2);
  expect(moves[1]!.frames[0]!.transform).toMatch(/^translateX\(-\d+px\)$/);
  expect(moves[1]!.frames[1]!.transform).toBe("translateX(0)");
  expect(pane.slot().dataset.inPlace).toBe("shrinking");
  // What it holds can give way before the pane is too narrow for it.
  expect(pane.content().style.getPropertyValue("--side-motion-end")).toBe(`${PLACE}px`);
  pane.finish();
  expect(isMovementActive()).toBe(false);
  expect(pane.content().style.getPropertyValue("--side-motion-end")).toBe("");
  expect(pane.slot().dataset.inPlace).toBeUndefined();
  expect(screen.getByRole("textbox", { name: "Draft" })).toBe(draft);
  expect(draft.value).toBe("not saved");
});

it("turns round from where it is", () => {
  const pane = mount(true);
  fireEvent.click(pane.size()!);
  painted = 700;
  fireEvent.click(pane.size()!);
  expect(moves[0]!.animation.cancel).toHaveBeenCalledOnce();
  expect(moves[1]!.frames[0]!.transform).toBe("translateX(-48px)");
  expect(moves[1]!.frames[1]!.transform).toBe("translateX(0)");
  pane.finish();
  expect(isMovementActive()).toBe(false);
});

it("changes at once with reduced motion", () => {
  calm = true;
  const pane = mount(true);
  fireEvent.click(pane.size()!);
  expect(moves).toEqual([]);
  expect(pane.slot().dataset.inPlace).toBe("large");
  fireEvent.click(pane.size()!);
  expect(pane.slot().dataset.inPlace).toBeUndefined();
});

it("gives the centre back when its edge is pulled, and keeps it after a small pull", () => {
  const pane = mount(true);
  fireEvent.click(pane.size()!);
  pane.finish();
  const pull = (by: number) => {
    const edge = screen.getByRole("separator", { name: "Pull to make the pane smaller" });
    const at = (type: string, clientX: number) => {
      const event = new MouseEvent(type, { bubbles: true, clientX, button: 0, buttons: 1 });
      Object.defineProperty(event, "pointerId", { value: 1 });
      act(() => { edge.dispatchEvent(event); });
    };
    at("pointerdown", 0);
    at("pointermove", by);
    at("pointerup", by);
  };
  pull(60);
  expect(pane.layout.state.maximized?.surfaceId).toBe(pane.id);
  painted = 720;
  pull(480);
  expect(pane.layout.state.maximized).toBeNull();
  expect(pane.layout.state.regions.right.size).toBeCloseTo(0.6);
  expect(moves.at(-1)!.frames[0]!.transform).toMatch(/^translateX\(-\d+px\)$/);
  expect(moves.at(-1)!.frames[1]!.transform).toBe("translateX(0)");
});

it("leaves nothing of a pull behind when the pane shrinks or goes away under it", () => {
  const pane = mount(true);
  const start = () => {
    const edge = screen.getByRole("separator", { name: "Pull to make the pane smaller" });
    for (const [type, clientX] of [["pointerdown", 0], ["pointermove", 400]] as const) {
      const event = new MouseEvent(type, { bubbles: true, clientX, button: 0 });
      Object.defineProperty(event, "pointerId", { value: 1 });
      act(() => { edge.dispatchEvent(event); });
    }
    return edge;
  };
  fireEvent.click(pane.size()!);
  pane.finish();
  const edge = start();
  expect([isPanelDragActive(), pane.content().dataset.sideMotion]).toEqual([true, "pulled"]);
  painted = 800;
  fireEvent.click(pane.size()!);
  expect(isPanelDragActive()).toBe(false);
  expect(edge.style.translate).toBe("");
  // It goes on from where it was pulled to on the compositor.
  expect(moves.at(-1)!.frames[0]!.transform).toMatch(/^translateX\(-\d+px\)$/);
  expect(moves.at(-1)!.frames[1]!.transform).toBe("translateX(0)");
  pane.finish();
  expect(pane.content().dataset.sideMotion).toBeUndefined();
  expect(pane.slot().style.width).toBe("");

  painted = null;
  fireEvent.click(pane.size()!);
  pane.finish();
  start();
  const content = pane.content();
  act(() => pane.layout.closeSurface(pane.id));
  expect(isPanelDragActive()).toBe(false);
  expect(content.dataset.sideMotion).toBeUndefined();
});

function Mover({ shown, large }: { shown: boolean; large: boolean }) {
  const slot = useRef<HTMLDivElement>(null);
  useGrowInPlace(slot, shown, large);
  return shown ? <div ref={slot} /> : null;
}
const Centre = ({ mounted = true, shown = true, large = false }) => (
  <div className="lens-tiled-content"><div className="lens-tiled-side">
    {mounted ? <Mover shown={shown} large={large} /> : null}
  </div></div>
);

it.each([
  ["its region goes away", { mounted: false }],
  ["it is closed", { shown: false }],
])("lets go of the centre when a pane that came later stops half way: %s", (_name, end) => {
  const view = render(<Centre shown={false} />);
  view.rerender(<Centre />);
  view.rerender(<Centre large />);
  const content = view.container.querySelector<HTMLElement>(".lens-tiled-content")!;
  expect(content.dataset.sideMotion).toBe("growing");
  view.rerender(<Centre large {...end} />);
  expect(content.dataset.sideMotion).toBeUndefined();
  expect(content.style.getPropertyValue("--side-motion-end")).toBe("");
  expect(moves[0]!.animation.cancel).toHaveBeenCalled();
});

it("does not move where both widths are the same", () => {
  painted = null;
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(PLACE + 0.6);
  const pane = mount(true);
  fireEvent.click(pane.size()!);
  expect(moves).toEqual([]);
  expect(pane.slot().dataset.inPlace).toBe("large");
  expect(pane.content().dataset.sideMotion).toBeUndefined();
});

it("draws every large side pane the same way, and leaves a small one that does not ask as it was", () => {
  const pane = mount(false);
  expect(pane.size()).toBeNull();
  expect(pane.container.querySelector("[data-grip]")).toBeNull();
  expect(within(pane.seat()!).getByRole("button", { name: "More for Pane" }).closest("[data-frame-general]")).not.toBeNull();
  act(() => pane.layout.maximizeSurface(pane.id));
  expect(moves).toEqual([]);
  expect(pane.slot().dataset.inPlace).toBe("large");
  expect(pane.container.querySelector(".lens-tiled-side [data-surface-frame-row]")).toBeNull();
  expect(within(pane.seat()!).getByRole("button", { name: "Restore" })).toBe(pane.size());
  fireEvent.click(pane.size()!);
  expect(pane.slot().dataset.inPlace).toBeUndefined();
  expect(pane.size()).toBeNull();
});

it("keeps a row of its own when the rail that carries its tabs is closed", () => {
  const pane = mount(true);
  fireEvent.click(pane.size()!);
  pane.finish();
  act(() => pane.layout.closeRegion("right"));
  expect(pane.seat()).toBeNull();
  const row = pane.container.querySelector<HTMLElement>(".lens-tiled-side [data-surface-frame-row]")!;
  expect(within(row).getByRole("button", { name: "Restore" })).toBeTruthy();
});

it("keeps the narrow form's own row", () => {
  vi.spyOn(railShell, "useRailShell").mockReturnValue({ mode: "expanded", narrow: true } as ReturnType<typeof railShell.useRailShell>);
  const pane = mount(true);
  act(() => pane.layout.maximizeSurface(pane.id));
  expect(pane.seat()).toBeNull();
  expect(pane.slot().dataset.inPlace).toBeUndefined();
  expect(pane.container.querySelector("[data-surface-frame-row]")).not.toBeNull();
});
