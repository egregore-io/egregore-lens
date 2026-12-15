import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("./projects-dashboard.css", import.meta.url), "utf8");
const widgetPresentationCss = readFileSync(
  new URL("../../design/patterns/layout/widgetPresentation.css", import.meta.url),
  "utf8",
);

/** Every declaration block whose selector list ends with `selector`, joined. */
function rule(selector: string, source = css): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return [...source.matchAll(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`, "g"))].map((match) => match[1]).join("\n");
}

describe("Projects dashboard responsive contract", () => {
  it("keeps Mosaic updates in their named area beside Reports and Documents on tablets", () => {
    const showcase = readFileSync(new URL("../project-wiki/nerve-showcase.css", import.meta.url), "utf8");
    const recent = rule('.lens-nerve-bento[data-style="mosaic"] .lens-nerve-recent', showcase);
    expect(recent).toContain("grid-area: r");
    expect(recent).not.toContain("grid-column:");
    expect(showcase).toContain('"d r" "e r"');
  });

  it("bounds Horizon spacing even when there are only two recent pages", () => {
    const showcase = readFileSync(new URL("../project-wiki/nerve-showcase.css", import.meta.url), "utf8");
    const recent = rule('.lens-nerve-bento[data-style="horizon"] .lens-nerve-recent-list', showcase);
    expect(recent).toContain("align-content: start");
    expect(recent).toMatch(/gap: clamp\(/);
    expect(recent).not.toContain("space-between");
    const rail = rule('.lens-nerve-bento[data-style="horizon"] .lens-nerve-stack:last-child', showcase);
    expect(rail).toContain("minmax(min-content, clamp(");
  });

  it("sizes the page from the host pane and applies compact padding within that width", () => {
    expect(rule(".lens-projects-dashboard")).toContain("container: projects-dashboard / inline-size");
    expect(rule(".lens-projects-dashboard")).toContain("min-width: 0");
    expect(rule(".lens-projects-overview")).toContain("grid-template-columns: minmax(0, 1fr)");
    expect(css).toMatch(/@container projects-dashboard\s*\(max-width:\s*[^)]+\)\s*\{\s*\.lens-projects-dashboard-inner\s*\{[^}]*padding:\s*var\(--lens-space-3\)/);
  });

  it("sizes a widget's rows to the widget, never to its longest title (no sideways scroll at 360 px)", () => {
    expect(rule(".lens-projects-widget-rows")).toContain("grid-template-columns: minmax(0, 1fr)");
  });

  it("keeps the nerve-center row one compact line that wraps instead of widening the workbench", () => {
    // The path is copied, not printed: no rule styles a printed path any more.
    expect(rule(".lens-projects-nerve")).toContain("flex-wrap: wrap");
    expect(css).not.toContain(".lens-projects-nerve-path");
    expect(rule(".lens-projects-nerve")).toContain("justify-content: flex-start");
    expect(rule(".lens-projects-nerve > button")).not.toContain("margin-left: auto");
  });

  it("grows the Action Board tab with the board so the footer below it never overlaps task rows", () => {
    // The project-tab board has no scroller of its own (see the Action Board's
    // "Project board scroll ownership" test): a fixed or capped box here lets
    // the board overflow it and the Nerve center footer land on its rows.
    const tab = rule(".lens-projects-board-tab");
    expect(tab).toContain("min-height:");
    expect(tab).not.toMatch(/(?:^|\s)(?:max-)?height:|overflow:\s*(auto|hidden|scroll)/);
  });

  it("collapses header shortcuts by pane width and keeps the title and actions on one row", () => {
    expect(css).toMatch(/container:\s*project-header\s*\/\s*inline-size/);
    expect(rule(".lens-projects-hero-actions")).toContain("flex-wrap: nowrap");
    expect(css).toMatch(/@container project-header\s*\(max-width:\s*[\d.]+rem\)\s*\{\s*\.lens-projects-hero-secondary\s*\{\s*display: none/);
    expect(rule(".lens-projects-hero .lens-projects-title")).toContain("text-overflow: ellipsis");
    expect(rule(".lens-projects-hero")).not.toContain("flex-direction: column");
  });

  it("gives the primary header action a theme-aware high-contrast fill", () => {
    const primary = rule('.lens-projects-hero-actions [data-lens-variant="primary"]');
    expect(primary).toContain("background: var(--lens-text-primary)");
    expect(primary).toContain("color: var(--lens-bg-primary)");
  });

  it("drops the Overview's rail below the main area in a narrow pane, with no horizontal scroll", () => {
    expect(rule(".lens-projects-overview")).toContain("container-type: inline-size");
    const wide = rule(".lens-projects-overview-grid");
    expect(wide).toContain("grid-template-columns: minmax(0, 1fr) var(--lens-space-5) var(--overview-rail-width)");
    expect(rule(".lens-projects-overview-column")).toContain("align-content: start");
    const narrow = css.match(/@container \(max-width: 56rem\)\s*\{([\s\S]*?)\n {2}\}/)?.[1] ?? "";
    expect(narrow).toContain("flex-direction: column");
    expect(narrow).toContain("align-items: stretch");
    expect(narrow).toMatch(/\.lens-projects-overview-handle\s*\{\s*display: none/);
    for (const slot of [".lens-projects-overview-main", ".lens-projects-overview-below", ".lens-projects-overview-rail"]) {
      expect(css).toMatch(new RegExp(`\\${slot}[^{]*\\{[^}]*min-width: 0`));
    }
  });

  it("keeps the number and label together on a borderless strip with permanent edit space", () => {
    expect(rule(".lens-projects-stats")).toContain("display: flex");
    expect(rule(".lens-projects-stats")).toContain("flex-wrap: wrap");
    expect(rule(".lens-projects-stats li")).toContain("align-items: baseline");
    expect(rule(".lens-projects-stats li")).not.toMatch(/space-between|border:/);
    expect(rule(".lens-projects-stats-widget")).toMatch(/grid-template-columns: minmax\(0, 1fr\) /);
  });

  it("reserves the page scrollbar and aligns first headers at either rail width", () => {
    expect(rule(".lens-projects-dashboard")).toContain("scrollbar-gutter: stable");
    expect(rule(".lens-projects-overview-grid")).toContain("align-items: start");
    expect(rule(".lens-projects-widget-head")).toContain("flex-wrap: nowrap");
    expect(rule(".lens-projects-widget-head")).toContain("min-height: 2rem");
  });

  it("uses the secondary text token for values, labels, widget counts and ages", () => {
    for (const selector of [
      ".lens-projects-widget-count",
      ".lens-projects-decision-age",
      ".lens-projects-row-comments",
    ]) {
      expect(rule(selector)).toContain("color: var(--lens-text-secondary)");
    }
    // Stats strip moved onto the shared .lens-metrics-row pattern in widgetPresentation.css.
    expect(rule(".lens-metrics-row strong", widgetPresentationCss)).toContain("color: var(--lens-text-secondary)");
    expect(rule(".lens-metrics-row", widgetPresentationCss)).toContain("color: var(--lens-text-muted)");
  });

  it("lays decision cards on the Needs attention row grid and collapses them in a narrow panel", () => {
    expect(css).toMatch(/\.lens-projects-home-rows > div,\s*\.lens-projects-decision\s*\{[^}]*grid-template-columns: 6\.5rem minmax\(0, 1fr\) minmax\(7rem, auto\)/);
    expect(rule(".lens-projects-decision")).toContain('"ref title meta"');
    // The actions area (row 2, column 3) is reserved for the S3 writes and empty now.
    expect(rule(".lens-projects-decision")).toContain('". options actions"');
    expect(rule(".lens-projects-decisions")).toContain("container-type: inline-size");
    const narrow = css.match(/@container \(max-width: 520px\)\s*\{([\s\S]*?)\n {2}\}/)?.[1] ?? "";
    expect(narrow).toContain(".lens-projects-decision");
    expect(narrow).toContain('"title title"');
  });

  it("truncates a long decision title and option instead of widening the card", () => {
    const title = rule(".lens-projects-decision-title");
    expect(title).toContain("min-width: 0");
    expect(title).toContain("text-overflow: ellipsis");
    const option = rule(".lens-projects-decision-options > li");
    expect(option).toContain("min-width: 0");
    expect(option).toContain("text-overflow: ellipsis");
  });

  it("keeps the confirmed-zero line quiet and bounds an open detail body", () => {
    expect(rule(".lens-projects-widget-collapsed")).toContain("align-self: start");
    expect(rule(".lens-projects-widget-collapsed > .lens-projects-widget-head")).toContain("margin-bottom: 0");
    const body = rule(".lens-projects-decision-detail-body");
    expect(body).toContain("max-height: 20rem");
    expect(body).toContain("overflow: auto");
    expect(rule(".lens-projects-decision-context")).toContain("white-space: pre-wrap");
  });
});
