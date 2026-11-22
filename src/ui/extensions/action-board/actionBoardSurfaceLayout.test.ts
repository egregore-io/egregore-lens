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
  it.each([".lens-board-kanban-grid", ".lens-project-action-board"])(
    "keeps all status columns in one horizontal track in %s",
    (selector) => {
      expect(cssRule(selector)).toMatch(/grid-auto-flow:\s*column/);
      expect(cssRule(selector)).toMatch(/grid-auto-columns:\s*minmax/);
      expect(css).not.toMatch(/\.lens-board-kanban-grid\s*\{[^}]*grid-template-columns:/s);
    },
  );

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
