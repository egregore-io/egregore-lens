// @vitest-environment jsdom
// (A .ts file: the style gate's class ratchet would read the CSS text below as classes.)
// The project toolbar's quick pills sit in ONE row (v27 screen=board), never
// a column. Live defect (1280 wide, Glass): the pill group is a `.lens-abl`
// inline-size container, which has no intrinsic width inside the toolbar's
// flex row, so its pills stacked one per line. jsdom has no layout, so this
// pins the two halves of the fix: the toolbar variant marks the group, and
// the stylesheet turns the container off there and keeps the pills on one
// line (the group wraps whole or scrolls; checked in a real browser).
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { join } from "node:path";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SummaryAndFilters, pillsThatFit } from "./ActionBoardList";
import { EMPTY_LIST_FILTER } from "./actionBoardListModel";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const css = readFileSync(join(process.cwd(), "src/ui/extensions/action-board/action-board-i2.css"), "utf8")
  .replace(/\/\*[\s\S]*?\*\//g, "");

/** The declarations of the rule whose selector list contains `selector` exactly. */
function declarations(selector: string): string {
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)];
  const found = rules.find(([, selectors]) => selectors.split(",").map((part) => part.trim()).includes(selector));
  if (!found) throw new Error(`no rule for ${selector}`);
  return found[2]!.replace(/\s+/g, " ");
}

describe("the project toolbar's quick pills", () => {
  it("are marked as the toolbar's pill group", () => {
    const counts = { all: 235, uncounted: 0, needYou: 2, inReview: 3, blocked: 1, stale: 11 };
    render(createElement(SummaryAndFilters, { counts, filter: EMPTY_LIST_FILTER, setFilter: vi.fn(), items: [], variant: "toolbar" }));
    const strip = screen.getByRole("toolbar", { name: "Summary and filters" });
    expect(strip.closest(".lens-abl-filters")?.getAttribute("data-variant")).toBe("toolbar");
    expect(strip.querySelector(".lens-abl-sum")?.querySelectorAll(".lens-abl-smc")).toHaveLength(5);
    // One Filter menu, not a chip per field.
    expect(screen.getByRole("button", { name: /Filter/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Tags/ })).toBeNull();
  });

  it("lay out in one row: no inline-size container, no wrapping, the free width taken, the Filter menu never clipped", () => {
    const group = declarations('.lens-board-project-toolbar .lens-abl-filters[data-variant="toolbar"]');
    expect(group).toContain("container-type: normal");
    expect(group).toContain("flex: 1 1 0");
    expect(group).toContain("min-inline-size: 0");
    expect(group).toContain("overflow: visible");
    for (const selector of [
      '.lens-board-project-toolbar .lens-abl-filters[data-variant="toolbar"] .lens-abl-tb2',
      '.lens-board-project-toolbar .lens-abl-filters[data-variant="toolbar"] .lens-abl-sum',
    ]) expect(declarations(selector)).toContain("flex-wrap: nowrap");
  });

  // Bob's hold (4e81f359): the list shows its one-menu Filter only under the
  // `abl` container query, which the toolbar turns off; folded pills live in
  // that menu, so the toolbar must show Filter itself. Checked in Chromium on
  // the real stylesheets: display none at 4e81f359, block now at 1280/960/420.
  it("show the Filter menu in the toolbar, whatever the list's container query does", () => {
    const list = readFileSync(join(process.cwd(), "src/ui/extensions/action-board/action-board-list.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    // The dependency this guards: outside a narrow `abl` container the list hides it.
    expect(list).toMatch(/\.lens-abl-flwrap\[data-all\]\s*\{\s*display:\s*none;?\s*\}/);
    const shown = declarations('.lens-board-project-toolbar .lens-abl-filters[data-variant="toolbar"] .lens-abl-flwrap[data-all]');
    expect(shown).toContain("display: block");
    // No other rule of the toolbar hides it.
    expect(css).not.toMatch(/lens-board-project-toolbar[^{}]*lens-abl-flwrap[^{}]*\{[^}]*display:\s*none/);
  });

  it("count the pills that fit, in order, after All, Filter and Clear", () => {
    expect(pillsThatFit(500, 146, 6, [80, 80, 80, 80])).toBe(4);
    expect(pillsThatFit(300, 146, 6, [80, 80, 80, 80])).toBe(1);
    expect(pillsThatFit(140, 146, 6, [80, 80])).toBe(0);
    // A later narrow pill never jumps ahead of a wider one that did not fit.
    expect(pillsThatFit(320, 146, 6, [80, 120, 20])).toBe(1);
  });

  it("fold the pills that do not fit into Filter, still choosable there", () => {
    // jsdom has no layout: give the row 300px, each pill 80px, the Filter chip 60px.
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("lens-abl-filters") ? 300 : 0;
    });
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      const width = this.hasAttribute("data-pill") ? 80 : this.classList.contains("lens-abl-flwrap") ? 60 : 0;
      return { width, height: 24, top: 0, left: 0, right: width, bottom: 24, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    });
    const setFilter = vi.fn();
    const counts = { all: 235, uncounted: 0, needYou: 2, inReview: 3, blocked: 1, stale: 11 };
    render(createElement(SummaryAndFilters, { counts, filter: EMPTY_LIST_FILTER, setFilter, items: [], variant: "toolbar" }));
    const strip = screen.getByRole("toolbar", { name: "Summary and filters" });
    // 80 (All) + 6 + 60 (Filter) + 6 + 80 (need you) = 232 fits 300; in review would not.
    expect([...strip.querySelectorAll("[data-pill]")].map((pill) => pill.getAttribute("data-pill"))).toEqual(["all", "you"]);
    fireEvent.click(screen.getByRole("button", { name: /Filter/ }));
    const quick = within(screen.getByRole("group", { name: "Quick filters" }));
    expect(quick.getAllByRole("menuitemradio").map((item) => item.textContent)).toEqual(["3 in review", "1 blocked", "11 stale"]);
    fireEvent.click(quick.getByRole("menuitemradio", { name: "11 stale" }));
    expect(setFilter).toHaveBeenCalledWith({ ...EMPTY_LIST_FILTER, summary: "stale" });
  });

  it("show every pill where there is no layout to measure (the tab and widget strips never fold)", () => {
    const counts = { all: 5, uncounted: 0, needYou: 1, inReview: 1, blocked: 1, stale: 1 };
    render(createElement(SummaryAndFilters, { counts, filter: EMPTY_LIST_FILTER, setFilter: vi.fn(), items: [], variant: "toolbar" }));
    expect(screen.getByRole("toolbar", { name: "Summary and filters" }).querySelectorAll("[data-pill]")).toHaveLength(5);
  });
});
