import { describe, expect, it } from "vitest";
import { byUse, countOpened, dayOf, keepAbsent, MOST_PAGES, pagesInRail, pairKey, placePage, restUntil, suggestSwap, usesOf, type RailPage } from "./railPages";

const DAY = 86_400_000;
const NOW = 400 * DAY + 5;
const page = (id: string): RailPage => ({ id, label: id, Icon: () => null, current: false, open() {} });
const pages = Array.from({ length: 12 }, (_, i) => page(`p${i}`));

describe("which pages stand in the rail", () => {
  it("holds at most eight, in the order that was chosen, without those that are away", () => {
    const chosen = ["p3", "away", "p1", "p3", ...pages.slice(4).map((entry) => entry.id)];
    const inside = pagesInRail(chosen, pages);
    expect(inside).toHaveLength(MOST_PAGES);
    expect(inside.slice(0, 2).map((entry) => entry.id)).toEqual(["p3", "p1"]);
  });
  it("puts a dragged page where it was dropped", () => {
    expect(placePage(["a", "b", "c"], "c", "a")).toEqual({ pages: ["c", "a", "b"], how: "moved" });
    expect(placePage(["a", "b"], "x", "b")).toEqual({ pages: ["a", "x", "b"], how: "added" });
    const full = pages.slice(0, 8).map((entry) => entry.id);
    expect(placePage(full, "p9", "p2")).toEqual({ pages: full.map((id) => (id === "p2" ? "p9" : id)), how: "replaced" });
    expect(placePage(["a"], "a", "a")).toBeNull();
  });
  it("keeps the choice of a plugin that is away", () => {
    expect(keepAbsent(["a", "away", "b"], ["a", "b"], ["b", "a"])).toEqual(["b", "a", "away"]);
  });
});

describe("how often a page was opened", () => {
  it("counts thirty days and forgets what is older", () => {
    let opened = countOpened({}, "a", NOW - 31 * DAY);
    opened = countOpened(opened, "a", NOW - 29 * DAY);
    opened = countOpened(opened, "a", NOW);
    expect(usesOf(opened, "a", NOW)).toBe(2);
    expect(Object.keys(opened.a)).toHaveLength(2);
    expect(usesOf(opened, "b", NOW)).toBe(0);
  });
  it("sorts by use, then by name", () => {
    const uses = (id: string) => ({ p1: 4, p2: 9 })[id] ?? 0;
    expect(byUse(pages.slice(0, 4), uses).map((entry) => entry.id)).toEqual(["p2", "p1", "p0", "p3"]);
  });
});

describe("the one suggestion", () => {
  const suggest = (often: number, seldom: number, rests = {}) =>
    suggestSwap([page("in"), page("used")], [page("out"), page("never")], (id) => ({ out: often, in: seldom, used: 90 })[id] ?? 0, rests, NOW);
  it("comes only for a page opened eight times and twice as often", () => {
    expect(suggest(37, 2)).toMatchObject({ outside: { id: "out" }, inside: { id: "in" }, outsideUses: 37, insideUses: 2 });
    expect(suggest(7, 0)).toBeNull();
    expect(suggest(8, 5)).toBeNull();
    expect(suggest(8, 4)).not.toBeNull();
  });
  it("rests for thirty days after Not now, for that pair", () => {
    const rests = { [pairKey("out", "in")]: restUntil(NOW) };
    expect(suggest(37, 2, rests)).toBeNull();
    expect(suggestSwap([page("in")], [page("out")], (id) => (id === "out" ? 37 : 2), rests, NOW + 30 * DAY + 1)).not.toBeNull();
    expect(dayOf(restUntil(NOW)) - dayOf(NOW)).toBe(30);
  });
});
