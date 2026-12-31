// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LaidOnce } from "./laidOnce";
import { carryPictures, type Pictures } from "./pictureMoves";

let frames: Keyframe[][] = [];
beforeEach(() => {
  frames = [];
  Element.prototype.animate = function (made: Keyframe[]) {
    frames.push(made);
    return { cancel: vi.fn() } as unknown as Animation;
  } as typeof Element.prototype.animate;
});
afterEach(() => {
  document.body.replaceChildren();
  Reflect.deleteProperty(Element.prototype, "animate");
});

const timing = { duration: 180 };
function page() {
  const plate = document.createElement("div");
  const picture = document.createElement("span");
  picture.className = "lens-picture";
  plate.append(picture);
  document.body.append(plate);
  const at = (left: number, width: number): Pictures => new Map([[picture, { box: new DOMRect(left, 0, width, 600), middle: left + width / 2 }]]);
  return { plate, picture, at };
}

it("a page that gets narrower keeps the whole picture until the edge has arrived", () => {
  const { plate, picture, at } = page();
  const laid = new LaidOnce();
  carryPictures(laid, plate, new DOMRect(0, 0, 1000, 600), new DOMRect(0, 0, 600, 600), at(0, 1000), at(0, 600), [0, 0], timing);
  expect(picture.style.width).toBe("1000px");
  // It starts where it stood, uncut, and its middle ends where the narrower one has it.
  expect(frames[0]!.map(({ translate }) => translate)).toEqual(["0px 0px", "-200px 0px"]);
  expect(frames[1]!.map(({ clipPath }) => clipPath)).toEqual(["inset(0px 0px 0px 0px)", "inset(0px 200px 0px 200px)"]);
  laid.settle();
  expect(picture.style.width).toBe("");
});

it("the picture never ends before the page does, wherever its middle stands", () => {
  const { plate, picture, at } = page();
  const now = new Map([[picture, { box: new DOMRect(0, 0, 600, 600), middle: -400 }]]);
  carryPictures(new LaidOnce(), plate, new DOMRect(0, 0, 1000, 600), new DOMRect(0, 0, 600, 600), at(0, 1000), now, [0, 0], timing);
  expect(frames[0]!.at(-1)!.translate).toBe("-400px 0px");
});

it("a small picture and a page of the same width stay as they are", () => {
  const { plate, at } = page();
  const [wide, narrow] = [new DOMRect(0, 0, 1000, 600), new DOMRect(0, 0, 600, 600)];
  expect(carryPictures(new LaidOnce(), plate, wide, narrow, at(0, 300), at(0, 200), [0, 0], timing)).toEqual([]);
  expect(carryPictures(new LaidOnce(), plate, wide, wide, at(0, 1000), at(0, 1000), [0, 0], timing)).toEqual([]);
  expect(frames).toEqual([]);
});
