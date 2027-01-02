// @vitest-environment jsdom
// (A .ts file: the style gate's class ratchet would read the CSS text below as classes.)
// The project toolbar's quick pills sit in ONE row (screen=board), never
// a column. Live defect (1280 wide, Glass): the pill group is a `.lens-abl`
// inline-size container, which has no intrinsic width inside the toolbar's
// flex row, so its pills stacked one per line. jsdom has no layout, so this
// pins the two halves of the fix: the toolbar variant marks the group, and
// the stylesheet turns the container off there and keeps the pills on one
// line (the group wraps whole or scrolls; checked in a real browser).
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { join } from "node:path";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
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

/** jsdom has no layout: give pills, the Filter chip and Clear fixed widths. */
function stubWidths({ pill, filter, clear = 0 }: { pill: number; filter: number; clear?: number }) {
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const width = this.hasAttribute("data-pill") ? pill
      : this.classList.contains("lens-abl-flwrap") ? filter
        : this.classList.contains("lens-abl-clear") ? clear : 0;
    return { width, height: 24, top: 0, left: 0, right: width, bottom: 24, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
  });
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
    // Gate 2 round 1, fix A: the floor was 0, so in List view at 1280 the
    // group shrank below All + Filter and Filter slid under Ideas. Its floor
    // is now the always-shown part, measured (--abl-fold-min).
    expect(group).toContain("min-inline-size: var(--abl-fold-min, 0px)");
    expect(group).toContain("overflow: visible");
    for (const selector of [
      '.lens-board-project-toolbar .lens-abl-filters[data-variant="toolbar"] .lens-abl-tb2',
      '.lens-board-project-toolbar .lens-abl-filters[data-variant="toolbar"] .lens-abl-sum',
    ]) expect(declarations(selector)).toContain("flex-wrap: nowrap");
  });

  // Reviewer's hold (4e81f359): the list shows its one-menu Filter only under the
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

  // Gate 2 round 1: at a 736 window the toolbar had no search (the old
  // header's rule hides search below a 768px window). It always shows here;
  // a narrow toolbar (its own width, a container query) keeps it as an icon
  // that opens into the field when focused or holding a query.
  it("keep search reachable at any width: never hidden, an icon that opens when the toolbar is narrow", () => {
    expect(declarations(".lens-board-project-toolbar")).toContain("container: abpt / inline-size");
    expect(declarations(".lens-board-project-toolbar .lens-board-search-wrap")).toContain("display: block");
    expect(css).not.toMatch(/lens-board-project-toolbar[^{}]*lens-board-search-wrap[^{}]*\{[^}]*display:\s*none/);
    const narrow = css.match(/@container abpt \(max-width: (\d+)px\) \{([\s\S]*?)\n {2}\}/);
    expect(narrow, "a narrow-toolbar rule").toBeTruthy();
    expect(narrow![2]).toMatch(/\.lens-board-search-wrap \{[^}]*flex: 0 0 32px/);
    // Open only while focused (data-open), never because a query is left in it (Reviewer's R2 hold).
    expect(narrow![2]).toMatch(/\.lens-board-search-wrap\[data-open\] \.lens-board-search-input \{[^}]*position: absolute[^}]*cursor: text/);
    expect(narrow![2]).not.toMatch(/placeholder-shown\)\)/);
    expect(narrow![2]).not.toMatch(/:focus-within|:has\(/);
    // A query left behind marks the closed icon.
    expect(narrow![2]).toMatch(/\[data-query\]:not\(\[data-open\]\)::after \{[^}]*background: var\(--lens-accent\)/);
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

  describe("a quick filter that counts nothing", () => {
    const open = (summary: "stale" | null, counts: { needYou: number; inReview: number; blocked: number; stale: number }) => {
      render(createElement(SummaryAndFilters, {
        counts: { all: 5, uncounted: 0, ...counts }, filter: { ...EMPTY_LIST_FILTER, summary }, setFilter: vi.fn(), items: [], variant: "button",
      }));
      fireEvent.click(screen.getByRole("button", { name: /Filter/ }));
      return screen.queryAllByRole("menuitemradio").map((item) => item.textContent);
    };

    it("is not offered", () => {
      expect(open(null, { needYou: 2, inReview: 1, blocked: 0, stale: 0 })).toEqual(["2 need you", "1 in review"]);
    });

    it("stays while it is switched on, so it can be switched off", () => {
      expect(open("stale", { needYou: 2, inReview: 0, blocked: 0, stale: 0 })).toEqual(["2 need you", "0 stale"]);
    });

    it("takes the heading along when none is left", () => {
      expect(open(null, { needYou: 0, inReview: 0, blocked: 0, stale: 0 })).toEqual([]);
      expect(screen.getByRole("menu")).toBeTruthy();
      expect(screen.queryByText("Quick filters")).toBeNull();
    });
  });

  // Gate 2 round 1, fix A (List view at 1280, and with a ticket in the right
  // rail): Filter and Ideas sat on top of each other and the pills were gone.
  it("keep All and Filter whole: the group's floor is their width, so Ideas never shares their slot", () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("lens-abl-filters") ? 300 : 0;
    });
    stubWidths({ pill: 80, filter: 60 });
    const counts = { all: 235, uncounted: 0, needYou: 2, inReview: 3, blocked: 1, stale: 11 };
    const { container } = render(createElement(SummaryAndFilters, { counts, filter: EMPTY_LIST_FILTER, setFilter: vi.fn(), items: [], variant: "toolbar" }));
    const group = container.querySelector<HTMLElement>(".lens-abl-filters")!;
    // All (80) + gap (6) + Filter (60): the group never gets narrower, the toolbar wraps what follows.
    expect(group.style.getPropertyValue("--abl-fold-min")).toBe("146px");
    // Filter lives inside the group; Ideas is the toolbar's own control, after it.
    expect(group.querySelector(".lens-abl-flwrap[data-all]")).toBeTruthy();
    expect(group.textContent).not.toMatch(/Ideas/);
  });

  it("count Clear in the floor when a filter is set", () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("lens-abl-filters") ? 600 : 0;
    });
    stubWidths({ pill: 80, filter: 60, clear: 50 });
    const counts = { all: 235, uncounted: 0, needYou: 2, inReview: 3, blocked: 1, stale: 11 };
    const { container } = render(createElement(SummaryAndFilters, { counts, filter: { ...EMPTY_LIST_FILTER, summary: "you" }, setFilter: vi.fn(), items: [], variant: "toolbar" }));
    // 80 + 6 + 60 + 6 + 50
    expect(container.querySelector<HTMLElement>(".lens-abl-filters")!.style.getPropertyValue("--abl-fold-min")).toBe("202px");
  });

  it("fold by the group's own width, not the window's: a narrower board (the right rail open) folds more, wider unfolds", () => {
    let width = 500;
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("lens-abl-filters") ? width : 0;
    });
    stubWidths({ pill: 80, filter: 60 });
    let resized: (() => void) | null = null;
    vi.stubGlobal("ResizeObserver", class {
      #cb: () => void;
      constructor(callback: () => void) { this.#cb = callback; }
      observe(target: Element) {
        if (target instanceof HTMLElement && target.classList.contains("lens-abl-filters")) {
          resized = this.#cb;
        }
      }
      unobserve() {}
      disconnect() {}
    });
    const counts = { all: 235, uncounted: 0, needYou: 2, inReview: 3, blocked: 1, stale: 11 };
    render(createElement(SummaryAndFilters, { counts, filter: EMPTY_LIST_FILTER, setFilter: vi.fn(), items: [], variant: "toolbar" }));
    const strip = screen.getByRole("toolbar", { name: "Summary and filters" });
    const shown = () => [...strip.querySelectorAll("[data-pill]")].map((pill) => pill.getAttribute("data-pill"));
    const innerWidth = window.innerWidth;
    // 146 + 4 × 86 = 490 fits 500: every pill.
    expect(shown()).toEqual(["all", "you", "review", "blocked", "stale"]);
    // The rail opens: the window is the same, the group is narrower.
    width = 240;
    act(() => resized?.());
    expect(window.innerWidth).toBe(innerWidth);
    expect(shown()).toEqual(["all", "you"]);
    fireEvent.click(screen.getByRole("button", { name: /Filter/ }));
    expect(within(screen.getByRole("group", { name: "Quick filters" })).getAllByRole("menuitemradio").map((item) => item.textContent))
      .toEqual(["3 in review", "1 blocked", "11 stale"]);
    // Only All and Filter fit: every signal pill is in Filter.
    width = 150;
    act(() => resized?.());
    expect(shown()).toEqual(["all"]);
    // The rail closes: the pills come back (their widths are remembered while folded).
    width = 500;
    act(() => resized?.());
    expect(shown()).toEqual(["all", "you", "review", "blocked", "stale"]);
    vi.unstubAllGlobals();
  });

  it("show every pill where there is no layout to measure (the tab and widget strips never fold)", () => {
    const counts = { all: 5, uncounted: 0, needYou: 1, inReview: 1, blocked: 1, stale: 1 };
    render(createElement(SummaryAndFilters, { counts, filter: EMPTY_LIST_FILTER, setFilter: vi.fn(), items: [], variant: "toolbar" }));
    expect(screen.getByRole("toolbar", { name: "Summary and filters" }).querySelectorAll("[data-pill]")).toHaveLength(5);
  });
});
