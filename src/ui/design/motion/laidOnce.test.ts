// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LaidOnce, type Places } from "./laidOnce";

beforeEach(() => {
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const [left, width] = ((this as HTMLElement).dataset.now ?? "0,0").split(",").map(Number) as [number, number];
    return new DOMRect(left, 0, width, 100);
  });
});
afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

/** `data-was` and `data-now`: left and width before and after. */
function page(html: string) {
  document.body.innerHTML = `<main data-was="0,1000" data-now="0,600">${html}</main>`;
  const plate = document.querySelector("main")!;
  const all = [...plate.querySelectorAll<HTMLElement>("[data-was]")];
  const at = (name: "was" | "now"): Places => new Map(all.map((element) => {
    const [left, width] = element.dataset[name]!.split(",").map(Number) as [number, number];
    return [element, new DOMRect(left, 0, width, 100)];
  }));
  return { plate, was: at("was"), now: at("now"), box: new DOMRect(0, 0, 600, 100), find: (name: string) => plate.querySelector<HTMLElement>(name)! };
}

it("a quote goes along with its bar, and so does a list with its marks", () => {
  const { plate, was, now, box, find } = page(`<div data-was="0,1000" data-now="0,600">
    <blockquote style="border-left: 4px solid red" data-was="200,600" data-now="50,500"><p data-was="210,590" data-now="60,490">Words</p></blockquote>
  </div>`);
  const ways = new LaidOnce().partWays(box, plate, was, now);
  expect(ways.get(find("blockquote"))).toBe(150);
  expect(ways.has(find("p"))).toBe(false);
});

it("the ground of the page itself does not hold back what stands on it", () => {
  const { plate, was, now, box, find } = page(`<div style="background-color: red" data-was="0,1000" data-now="0,600"><p data-was="200,600" data-now="50,500">Words</p></div>`);
  expect(new LaidOnce().partWays(box, plate, was, now).get(find("p"))).toBe(150);
});

it("a page that scrolls reaches further, so that its words can start where they stood", () => {
  const { plate, was, now, box, find } = page(`<section style="overflow-x: auto; overflow-y: auto; padding-right: 24px" data-was="0,1000" data-now="0,600"><p data-was="300,500" data-now="100,400">Words</p></section>`);
  const scroller = find("section");
  Object.defineProperties(scroller, { scrollHeight: { value: 5000 }, clientHeight: { value: 100 } });
  const held = new LaidOnce().partWays(box, plate, was, now, "x", true);
  expect(held.get(find("p"))).toBe(100);
  const laid = new LaidOnce();
  laid.reachFurther(plate, now, 400);
  expect(scroller.style).toMatchObject({ paddingRight: "424px", marginRight: "-400px" });
  expect(laid.partWays(box, plate, was, now, "x", true, 1000).get(find("p"))).toBe(200);
  laid.settle();
  expect(scroller.style).toMatchObject({ paddingRight: "24px", marginRight: "" });
});
