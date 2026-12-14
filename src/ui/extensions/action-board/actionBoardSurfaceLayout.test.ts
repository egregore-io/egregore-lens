import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("./action-board.css", import.meta.url), "utf8");
const listCss = readFileSync(new URL("./action-board-list.css", import.meta.url), "utf8");

function cssRule(selector: string, source = css): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = source.match(new RegExp(`^[ \t]*${escaped}\\s*\\{([^}]*)\\}`, "ms"));
  return match?.[1] ?? "";
}

describe("Action Board surface layout", () => {
  it("inherits the pane theme rather than painting over its plate or redefining Lens tokens", () => {
    const projects = readFileSync(new URL("../projects-dashboard/projects-dashboard.css", import.meta.url), "utf8");
    const create = readFileSync(new URL("./action-board-creation.css", import.meta.url), "utf8");
    const ticket = readFileSync(new URL("./ticketPage.css", import.meta.url), "utf8");
    const cards = readFileSync(new URL("./board-progress.css", import.meta.url), "utf8");
    for (const sheet of [css, projects, create, ticket, cards]) {
      expect(sheet).not.toMatch(/--lens-stage-base|--lens-[\w-]+\s*:/);
    }
    expect(cssRule(".lens-board-surface")).toContain("var(--lens-bg-primary)");
    expect(cssRule(".lens-projects-dashboard", projects)).toContain("var(--lens-bg-primary)");
  });

  it("centres the ticket dialog and keeps scrolling inside its body at every window width", () => {
    const layer = cssRule(".lens-ticket-popup-layer", listCss);
    expect(layer).toContain("justify-content: center");
    expect(layer).toContain("align-items: center");
    const popup = cssRule(".lens-ticket-popup", listCss);
    expect(popup).toContain("max-block-size: min(78dvh, 720px)");
    expect(popup).toContain("overflow: hidden");
    expect(cssRule(".lens-board-detail-body")).toContain("overflow-y: auto");
    expect(listCss).not.toMatch(/\.lens-ticket-popup-layer\s*\{[^}]*align-items:\s*(?:stretch|flex-start)/);
    expect(listCss).not.toMatch(/\.lens-ticket-popup\s*\{[^}]*max-block-size:\s*none/);
  });

  it("uses the approved v4 reading-width 2-column dimmed modal layout for the ticket popup", () => {
    const layer = cssRule(".lens-ticket-popup-layer", listCss);
    expect(layer).toContain("z-index: var(--lens-z-modal)");
    expect(layer).toContain("padding: var(--lens-space-4)");
    expect(layer).toContain("background: color-mix(in srgb, var(--lens-bg-primary) 58%, transparent)");
    const popup = cssRule(".lens-ticket-popup", listCss);
    expect(popup).toContain("container: rt / inline-size");
    expect(popup).toContain("inline-size: min(860px, 100%)");
    expect(popup).toContain("border: 1px solid var(--lens-border-strong)");
    expect(popup).toContain("border-radius: var(--lens-radius-lg)");
    expect(popup).toContain("background: var(--lens-bg-secondary)");
    expect(popup).toContain("box-shadow: var(--lens-shadow-popover)");
    expect(css).toMatch(/@container rt \(min-width: 760px\)\s*\{[^@]*grid-template-columns:\s*minmax\(0,\s*1fr\)\s*15rem;[^@]*grid-template-areas:\s*"text side" "disc side";[^@]*gap:\s*var\(--lens-space-6\);/s);
    expect(css).toMatch(/@container rt \(min-width: 760px\)\s*\{[^@]*\.lens-task-col-side > \.lens-task-section:first-child\s*\{[^}]*border-top:\s*0;[^}]*padding-top:\s*0;/s);
  });

  it("gives.lens-ticket-popup a definite inline containing block and imports action-board-list.css in ActionBoardTicketPopup", () => {
    const layer = cssRule(".lens-ticket-popup-layer", listCss);
    const popup = cssRule(".lens-ticket-popup", listCss);
    const popupTsx = readFileSync(new URL("./ActionBoardTicketPopup.tsx", import.meta.url), "utf8");

    expect(popupTsx).toMatch(/import\s+["']\.\/action-board-list\.css["']/);
    expect(popup).toContain("container: rt / inline-size");
    expect(popup).toContain("inline-size: min(860px, 100%)");

    // In Chromium, `display: grid` without an explicit non-auto `grid-template-columns`
    // collapses a child with `contain: inline-size` + `%` `inline-size` to ~2px.
    const usesGrid = /display:\s*grid/.test(layer);
    const usesFlex = /display:\s*flex/.test(layer);
    expect(usesFlex || usesGrid).toBe(true);
    if (usesGrid) {
      expect(layer).toMatch(/grid-template-columns:\s*minmax\(/);
      expect(layer).not.toMatch(/grid-template-columns:\s*(?:auto|min-content|max-content|fit-content)/);
    }
    if (usesFlex) {
      expect(popup).toMatch(/flex:\s*0 1 auto|min-inline-size:\s*0/);
    }
  });

  it("uses the primary title color for the open compact list ticket", () => {
    const title = cssRule(".lens-abl-row:is([data-selected], :hover) .lens-abl-tt", listCss);
    expect(title).toContain("color: var(--lens-text-primary)");
  });

  it("uses the selected fill and keeps the neutral Kanban card border", () => {
    const selected = cssRule('.lens-board-kanban-card[data-selected="true"]');
    expect(selected).toContain("background: var(--lens-bg-hover)");
    expect(selected).not.toMatch(/(?:box-shadow|outline|border-color):/);
    expect(cssRule(".lens-board-kanban-card")).toMatch(/border: 1px solid color-mix\(in srgb, var\(--lens-border-subtle\)/);
  });

  it.each([
    '.lens-abl .lens-abl-smc[aria-pressed="true"]', ".lens-abl .lens-abl-fl[data-set]",
  ])("uses a fill and a single quiet hairline for %s", (selector) => {
    const rule = cssRule(selector, listCss);
    expect(rule).toMatch(/background: var\(--lens-/);
    expect(rule).toMatch(/(?:border-color: |inset 0 0 0 1px )var\(--lens-border-(?:default|subtle)\)/);
    expect(rule).not.toMatch(/box-shadow: 0 0 0|border-color: var\(--lens-(?:border-focus|text-primary)\)/);
  });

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
  it("a column panel's buttons keep one-line labels and wrap as a row", () => {
    // In an opened empty column "Cancel" broke as "Can cel" beside "Delete anyway".
    expect(cssRule(".lens-board-column-delete-actions")).toMatch(/flex-wrap:\s*wrap/);
    expect(cssRule(".lens-board-column-delete-actions > button")).toMatch(/white-space:\s*nowrap/);
  });

  it("a rename field fits its column: its title can shrink and the field fills it", () => {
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

describe("A task open in the Overview panel", () => {
  // Measured in Chromium by tests/browser/dashboard-card-expand.mjs.
  it("lifts the panel's own height cap, so no scroll box surrounds the open task", () => {
    const open = css.match(/\.lens-project-action-panel-open \.lens-project-action-board,[^{}]*\{([^}]*)\}/)?.[1] ?? "";
    expect(css).toMatch(/\.lens-project-action-panel-open \.lens-project-action-cards\[data-expanded-group\] \.lens-project-action-list\s*\{/);
    expect(open).toMatch(/max-block-size:\s*none/);
    expect(open).toMatch(/overflow-y:\s*visible/);
  });

  it("wraps the open row's title and keeps a closed row's on one line", () => {
    expect(cssRule(".lens-project-action-title")).toMatch(/white-space:\s*nowrap/);
    expect(cssRule(".lens-board-triage-title")).toMatch(/white-space:\s*nowrap/);
    const open = css.match(/\.lens-project-action-item\[data-open="true"\] > \.lens-project-action-row \.lens-project-action-title,\s*\.lens-board-triage-item\[data-open="true"\] > \.lens-board-triage-row > \.lens-board-triage-title\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(open).toMatch(/white-space:\s*normal/);
    expect(open).toMatch(/overflow-wrap:\s*anywhere/);
    expect(css).toMatch(/\[data-open="true"\] \.lens-board-kanban-card-title\s*\{[^}]*display:\s*block/);
  });

  it("sets the description at the row's text size, as paragraphs, within a readable line", () => {
    expect(cssRule(".lens-task-text")).toContain("font-size: var(--lens-text-sm)");
    expect(cssRule(".lens-task-text")).toMatch(/white-space:\s*normal/);
    // The read card stays one layout while edited in place; only the full form differs.
    expect(cssRule('.lens-task-open:not([data-editing="form"]) > .u-stack > .lens-board-detail-body > .lens-task-read > *')).toMatch(/max-inline-size:/);
  });

  it("puts the subtasks beside the text when the row is wide (the mock-up's direction B)", () => {
    expect(css).toMatch(/@container task-row \(width >= 62rem\)\s*\{[^@]*grid-template-areas:\s*"text side" "disc side"/);
  });

  it("cuts long text after six lines in a Board card or a nested subtask", () => {
    expect(cssRule(".lens-task-cut[data-cut]")).toMatch(/max-block-size:\s*6lh/);
    expect(cssRule(".lens-task-cut[data-cut]")).toMatch(/overflow:\s*hidden/);
  });

  it("shows type and priority as glyphs in a nested subtask", () => {
    expect(cssRule('.lens-task-open[data-placement="nested"] .lens-task-chip-word')).toMatch(/display:\s*none/);
  });

  it("keeps the card inside its panel: every part can shrink and long words break", () => {
    expect(cssRule(".lens-task-open")).toMatch(/min-width:\s*0/);
    expect(cssRule(".lens-project-action-expand")).toMatch(/grid-template-columns:\s*minmax\(0, 1fr\)/);
    expect(cssRule(".lens-task-chip-name")).toMatch(/text-overflow:\s*ellipsis/);
    expect(cssRule(".lens-task-meta")).toMatch(/flex-wrap:\s*wrap/);
    expect(cssRule(".lens-task-text")).toMatch(/overflow-wrap:\s*anywhere/);
    expect(cssRule(".lens-task-subtask-title")).toMatch(/text-overflow:\s*ellipsis/);
  });

  it("keeps the empty discussion to one row", () => {
    expect(cssRule(".lens-task-open .lens-comments-input")).toMatch(/min-height:\s*2rem/);
    expect(cssRule(".lens-task-open .lens-comments-composer")).toMatch(/flex-flow:\s*row wrap/);
  });
});

it("aligns task refs at a fixed width and uses the secondary text token for row ages", () => {
  expect(cssRule(".lens-board-ref-column")).toMatch(/flex:\s*0 0 [0-9.]+ch/);
  expect(cssRule(".lens-project-action-age")).toContain("color: var(--lens-text-secondary)");
});
