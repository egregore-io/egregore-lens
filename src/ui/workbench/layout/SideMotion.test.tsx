// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { useRef } from "react";
import { flushSync } from "react-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { followEdge, isDrawingHeld } from "./edgeMoves";
import { SideMotion } from "./SideMotion";

type Move = { name: string; from: Keyframe; to: Keyframe; timing: KeyframeAnimationOptions; onfinish?: () => void; cancel: () => void; effect: { getTiming(): KeyframeAnimationOptions } };
let moves: Move[] = [];

beforeEach(() => {
  moves = [];
  Element.prototype.animate = function (this: Element, frames: Keyframe[], timing: KeyframeAnimationOptions) {
    const move: Move = { name: this.className || "piece", from: frames[0], to: frames.at(-1)!, timing, cancel: vi.fn(), effect: { getTiming: () => timing } };
    moves.push(move);
    return move as unknown as Animation;
  } as typeof Element.prototype.animate;
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const { left = "0", top = "0", width = "1000", height = "600" } = (this as HTMLElement).dataset;
    return new DOMRect(Number(left), Number(top), Number(width), Number(height));
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(Element.prototype, "animate");
});

type Shown = { side?: string | null; width?: number; foot?: boolean; page?: string; covered?: boolean };
function Lens({ side = null, width = 300, foot = false, page = "chat", covered = false }: Shown) {
  const root = useRef<HTMLDivElement>(null);
  const center = side ? 995 - width : 1000;
  return (
    <div ref={root}>
      <div className="lens-tiled-content">
        <div className="lens-tiled-content-row" data-height={foot ? 400 : 600}>
          <div className="lens-tiled-main" data-width={center}><p className="text" data-left={(center - 400) / 2} data-width={400} data-top={foot ? 300 : 500} data-height={20}>Words</p></div>
          {side ? <div className="lens-tiled-side" data-left={1000 - width} data-width={width}>{side}</div> : null}
        </div>
        {foot ? <div className="lens-tiled-dock" data-top={405} data-height={195}>Logs</div> : null}
      </div>
      <SideMotion root={root} side={side} width={`${width}`} foot={foot ? "foot" : null} page={page} covered={covered} />
    </div>
  );
}
const move = (name: string) => moves.find((one) => one.name === name);
async function change(from: Shown, to: Shown) {
  const view = render(<Lens {...from} />);
  await act(async () => view.rerender(<Lens {...to} />));
  return view;
}

it("the side comes from the right edge with its gap, and the words glide", async () => {
  await change({}, { side: "Files" });
  expect(move("lens-tiled-side")!.from.translate).toBe("305px 0px");
  expect(move("piece")!.from.translate).toBe("305px 0px");
  // They stood 152.5 px further, but would be cut off beyond the new edge of the center.
  expect(move("text")!.from.translate).toBe("147.5px 0px");
});

it("nothing starts beyond the edge that would cut it off", async () => {
  await change({}, { side: "Files", width: 700 });
  // The center shows 295 px now; the words, 400 wide, would have been cut on their way.
  expect(move("text")).toBeUndefined();
});

it("the bar draws where everything ends, not where it is on the way", async () => {
  const drawn = vi.fn();
  const forget = followEdge("draw", drawn);
  await change({}, { side: "Files" });
  expect(drawn).toHaveBeenCalledTimes(1);
  expect(isDrawingHeld()).toBe(true);
  await act(async () => move("piece")!.onfinish!());
  expect(isDrawingHeld()).toBe(false);
  expect(drawn).toHaveBeenCalledTimes(2);
  forget();
});

it("the closed side is shown until it has left", async () => {
  const { container } = await change({ side: "Files" }, {});
  expect(screen.getByText("Files").inert).toBe(true);
  act(() => move("lens-tiled-side")!.onfinish!());
  expect(screen.queryByText("Files")).toBeNull();
  act(() => move("text")!.onfinish?.());
  expect(container.querySelectorAll("[aria-hidden]")).toHaveLength(0);
});

it("another width: the edge goes almost at once and the content fades over", async () => {
  await change({ side: "Files", width: 400 }, { side: "Brief", width: 250 });
  expect(move("piece")).toMatchObject({ from: { translate: "-150px 0px" }, timing: { duration: 90 } });
  expect(move("lens-tiled-side")).toMatchObject({ from: { opacity: 0 }, to: { opacity: 1 } });
});

it("another tab of the same width does not move anything", async () => {
  await change({ side: "Files" }, { side: "Browser" });
  expect(moves).toEqual([]);
});

it("the drawer comes from below and the words rise", async () => {
  await change({}, { foot: true });
  expect(move("lens-tiled-dock")!.from.translate).toBe("0px 200px");
  expect(move("text")!.from.translate).toBe("0px 200px");
});

it.each([
  ["another page with another width", { side: "Files", width: 400 }, { side: "Brief", width: 250, page: "board" }],
  ["one large pane", {}, { side: "Files", covered: true }],
])("%s: at once", async (_name, from, to) => {
  await change(from, to);
  expect(moves).toEqual([]);
});

it("overtaken by another change before it began, it touches nothing that is still in use", async () => {
  function Changing({ side, width, narrow }: { side: string; width: number; narrow: boolean }) {
    const root = useRef<HTMLDivElement>(null);
    return (
      <div ref={root}>
        <div className="lens-tiled-content"><div className="lens-tiled-content-row" data-height={600}>
          <div className="lens-tiled-main" data-width={995 - width}><p className="text" data-left={100} data-width={200}>Words</p></div>
          <div className="lens-tiled-side" data-narrow-overlay={narrow || undefined} data-left={1000 - width} data-width={width}>{side}</div>
        </div></div>
        <SideMotion root={root} side={narrow ? null : side} width={`${width}`} foot={null} page="chat" covered={narrow} />
      </div>
    );
  }
  const view = render(<Changing side="Files" width={300} narrow={false} />);
  const live = view.container.querySelector<HTMLElement>(".lens-tiled-side")!;
  await act(async () => {
    flushSync(() => view.rerender(<Changing side="Brief" width={200} narrow={false} />));
    flushSync(() => view.rerender(<Changing side="Brief" width={200} narrow />));
  });
  expect(moves).toEqual([]);
  expect(live.isConnected).toBe(true);
  expect(live.inert).not.toBe(true);
  expect(live.dataset.leaves).toBeUndefined();
  expect(isDrawingHeld()).toBe(false);
});
