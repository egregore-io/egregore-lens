// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { staysOnPlate } from "./movement";
import { useOutOf } from "./useOutOf";
import { useEdgeStack } from "./useEdgeStack";

type Played = { element: Element; frames: Keyframe[]; done: () => void };
let played: Played[] = [];
let reduced = false;

beforeEach(() => {
  played = [];
  reduced = false;
  vi.stubGlobal("matchMedia", () => ({ matches: reduced }));
  Object.defineProperty(Element.prototype, "animate", {
    configurable: true,
    value(this: Element, frames: Keyframe[]) {
      const animation = { onfinish: null as (() => void) | null, pause() {}, play() {} };
      played.push({ element: this, frames, done: () => animation.onfinish?.() });
      return animation;
    },
  });
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const [left, top, width, height] = (this.getAttribute("data-box") ?? "0,0,100,100").split(",").map(Number) as [number, number, number, number];
    return { left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON() {} } as DOMRect;
  });
});
afterEach(() => {
  cleanup();
  document.body.replaceChildren();
  Reflect.deleteProperty(Element.prototype, "animate");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function Card({ source, elsewhere }: { source: Element | null; elsewhere?: boolean }) {
  const own = useRef<HTMLDivElement>(null);
  useOutOf(own, source);
  return <div ref={own} data-box="200,100,400,300" data-goes-elsewhere={elsewhere ? "" : undefined}><p>Words</p></div>;
}
const chip = () => {
  const element = document.createElement("button");
  element.dataset.box = "40,50,80,20";
  document.body.append(element);
  return element;
};

it("grows out of what was pressed", () => {
  render(<Card source={chip()} />);
  expect(played[0]!.frames[0]!.translate).toBe("-160px -50px");
  expect(played[1]!.frames[0]!.clipPath).toContain("inset(0px 320px 280px 0px");
  // Its words are never squeezed, and the page is never seen through it.
  for (const { frames } of played) for (const frame of frames) expect([frame.transform, frame.opacity]).toEqual([undefined, undefined]);
});

it("goes back into it with an empty plate that disappears", () => {
  const view = render(<Card source={chip()} />);
  played = [];
  view.unmount();
  const plate = played[0]!;
  expect(plate.element.textContent).toBe("");
  expect(plate.frames.at(-1)!.transform).toContain("translate(-160px, -50px)");
  plate.done();
  expect(plate.element.isConnected).toBe(false);
});

it("only fades when what was pressed is gone, or it opens in another place", () => {
  const source = chip();
  const gone = render(<Card source={source} />);
  source.remove();
  played = [];
  gone.unmount();
  expect(played[0]!.frames.at(-1)!.transform).toBe("translateY(6px)");
  const moved = render(<Card source={chip()} elsewhere />);
  played = [];
  moved.unmount();
  expect(played[0]!.frames.at(-1)!.transform).toBe("translateY(6px)");
});

it("stands still for people who want less motion", () => {
  reduced = true;
  render(<Card source={chip()} />).unmount();
  expect(played).toHaveLength(0);
});

function Notices({ names }: { names: string[] }) {
  const stack = useRef<HTMLDivElement>(null);
  useEdgeStack(stack, ".notice");
  return <div ref={stack}>{names.map((name, index) => <div key={name} className="notice" data-box={`800,${index * 60},200,50`}>{name}</div>)}</div>;
}

it("brings a notice in from the edge, glides the others and lets one leave over the edge", () => {
  const view = render(<Notices names={["one"]} />);
  expect(played).toHaveLength(1);
  played = [];
  view.rerender(<Notices names={["two", "one"]} />);
  expect(played.map(({ element, frames }) => [element.textContent, frames[0]!.translate])).toEqual([["two", "224px 0"], ["one", "0px -60px"]]);
  played = [];
  view.rerender(<Notices names={["two"]} />);
  expect(played).toHaveLength(1);
  expect(played[0]!.element.textContent).toBe("one");
  expect(played[0]!.element.isConnected).toBe(true);
  played[0]!.done();
  expect(played[0]!.element.isConnected).toBe(false);
});

it("what stands on a plate that grows is seen at once, but never beyond the plate", () => {
  const words = document.createElement("div");
  words.dataset.box = "200,100,400,300";
  staysOnPlate(words, new DOMRect(500, 300, 100, 100), { duration: 280 });
  expect(played[0]!.frames.map(({ clipPath }) => clipPath)).toEqual(["inset(200px -80px -80px 300px)", "inset(0px -80px -80px 0px)"]);
});

it("a plate that gets smaller hides nothing that reaches over its edge", () => {
  const words = document.createElement("div");
  words.dataset.box = "500,300,44,44";
  staysOnPlate(words, new DOMRect(200, 100, 344, 244), { duration: 280 });
  expect(played).toEqual([]);
});
