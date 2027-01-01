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
    const [left, width, height = 100] = element.dataset[name]!.split(",").map(Number) as [number, number, number?];
    return [element, new DOMRect(left, 0, width, height)];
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

it("a row in a box that cuts off goes with its icon, and a table with its lines", () => {
  const { plate, was, now, box, find } = page(`<div data-was="0,1000" data-now="0,600">
    <section style="overflow-x: hidden" data-was="200,600,40" data-now="50,500,40"><svg data-was="200,20" data-now="50,20"></svg>
      <p class="row" data-was="220,580" data-now="70,480"><b data-was="220,30" data-now="70,30">Ran</b><i data-was="760,40" data-now="510,40">shell</i></p></section>
    <table data-was="200,600" data-now="50,500"><tbody data-was="200,600" data-now="50,500"><tr data-was="200,600" data-now="50,500">
      <td data-was="200,300" data-now="50,250">One</td><td data-was="500,300" data-now="300,250">Two</td></tr></tbody></table>
  </div>`);
  const ways = new LaidOnce().partWays(box, plate, was, now, "x", true, 1000);
  expect([...ways]).toEqual([[find("section"), 150], [find("table"), 150]]);
});

it("what stands in the middle of a box that does not move glides on its own", () => {
  const { plate, was, now, box, find } = page(`<section style="overflow-x: hidden" data-was="100,900,80" data-now="100,500,80"><p data-was="300,500" data-now="150,400">Words</p></section>`);
  const ways = new LaidOnce().partWays(box, plate, was, now, "x", false);
  expect(ways.get(find("p"))).toBe(150);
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
