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
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SummaryAndFilters } from "./ActionBoardList";
import { EMPTY_LIST_FILTER } from "./actionBoardListModel";

afterEach(() => cleanup());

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

  it("lay out in one row: no inline-size container, no wrapping inside the group", () => {
    const group = declarations('.lens-board-project-toolbar .lens-abl-filters[data-variant="toolbar"]');
    expect(group).toContain("container-type: normal");
    expect(group).toContain("min-inline-size: 0");
    expect(group).toContain("overflow-x: auto");
    for (const selector of [
      '.lens-board-project-toolbar .lens-abl-filters[data-variant="toolbar"] .lens-abl-tb2',
      '.lens-board-project-toolbar .lens-abl-filters[data-variant="toolbar"] .lens-abl-sum',
    ]) expect(declarations(selector)).toContain("flex-wrap: nowrap");
  });
});
