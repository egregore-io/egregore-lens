import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("./action-board.css", import.meta.url), "utf8");

function cssRule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = css.match(new RegExp(`^[ \t]*${escaped}\\s*\\{([^}]*)\\}`, "ms"));
  return match?.[1] ?? "";
}

describe("Action Board surface layout", () => {
  it("anchors the new-action controls in the board flow", () => {
    expect(cssRule(".lens-board-fab-layer")).not.toMatch(
      /position:\s*absolute/,
    );
    expect(cssRule(".lens-board-aided-layer")).not.toMatch(
      /position:\s*absolute/,
    );
  });
});

describe("Board columns", () => {
  it("a column panel's buttons keep one-line labels and wrap as a row (review copy 2026-11-24)", () => {
    // In an opened empty column "Cancel" broke as "Can cel" beside "Delete anyway".
    expect(cssRule(".lens-board-column-delete-actions")).toMatch(/flex-wrap:\s*wrap/);
    expect(cssRule(".lens-board-column-delete-actions > button")).toMatch(/white-space:\s*nowrap/);
  });

  it("a rename field fits its column: its title can shrink and the field fills it (live check 2026-11-24)", () => {
    // The title held the input at its natural width (about 14rem), past a
    // narrow column's edge and over the next column's header.
    expect(cssRule(".lens-board-kanban-col-title:has(> .lens-board-column-rename)")).toMatch(/min-inline-size:\s*0/);
    expect(cssRule(".lens-board-kanban-col-title:has(> .lens-board-column-rename)")).toMatch(/flex:\s*1 1 0/);
    expect(cssRule(".lens-board-column-rename")).toMatch(/inline-size:\s*100%/);
  });

  it("sizes whole-column pages from the widget and exposes the local scrollbar", () => {
    expect(cssRule(".lens-board-column-track")).toContain("display: flex");
    expect(cssRule(".lens-board-column")).toContain("var(--board-column-basis)");
    expect(cssRule(".lens-board-columns-viewport::-webkit-scrollbar-thumb")).toMatch(/background-color: var\(--lens-/);
    expect(cssRule(".lens-board-column")).not.toMatch(/(?:width|flex-basis):\s*\d+px/);
    expect(cssRule(".lens-board-columns-viewport")).toContain("scroll-snap-type: x mandatory");
    expect(cssRule('.lens-board-column[data-page-start="true"]')).toContain("scroll-snap-align: start");
    expect(cssRule('.lens-board-columns-frame[data-overflow="true"] .lens-board-columns-viewport')).toContain("overflow-x: scroll");
    expect(css).toMatch(/@container project-widget \(width < 28rem\)/);
    expect(css).toMatch(/\.lens-board-columns-frame[^{}]+::after\s*\{[^}]*linear-gradient/);
  });

  it("lets editor controls wrap inside a narrow card", () => {
    expect(cssRule(".lens-board-column")).toContain("container: board-column / inline-size");
    expect(css).toMatch(/@container board-column[^{}]*\{[^}]*\.lens-board-detail-body[^}]*padding-inline:/);
  });

  it.each([".lens-board-kanban-col-header", ".lens-project-action-column-head"])(
    "keeps %s visible at the page scroll offset",
    (selector) => expect(cssRule(selector)).toMatch(/position:\s*sticky/),
  );

  it("grows the board, open columns and their card stacks to their content", () => {
    for (const selector of [
      ".lens-board-kanban-scroll", ".lens-project-action-column",
      '.lens-project-action-column[data-open="true"]', ".lens-project-action-column-cards",
    ]) {
      expect(cssRule(selector)).not.toMatch(/(?:^|\s)(?:max-)?height:|overflow:\s*auto/);
    }
  });
});

describe("Project board scroll ownership", () => {
  it("keeps track tabs on one horizontally scrollable line", () => {
    const tabs = cssRule(".lens-board-track-tabs");
    expect(tabs).toMatch(/flex-wrap:\s*nowrap/);
    expect(tabs).toMatch(/overflow-x:\s*auto/);
  });

  it("leaves vertical scrolling to the page in the project tab and Overview list", () => {
    for (const selector of [
      ".lens-board-project-view", ".lens-board-project-view-board", ".lens-project-action-list",
      ".lens-project-action-panel-open .lens-project-action-list",
    ]) {
      expect(cssRule(selector)).not.toMatch(/(?:^|\s)(?:max-)?height:|overflow:\s*(auto|hidden)/);
    }
  });
});

it("aligns task refs at a fixed width and uses the secondary text token for row ages", () => {
  expect(cssRule(".lens-board-ref-column")).toMatch(/flex:\s*0 0 [0-9.]+ch/);
  expect(cssRule(".lens-project-action-age")).toContain("color: var(--lens-text-secondary)");
});
