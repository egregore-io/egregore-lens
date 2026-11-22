import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("./projects-dashboard.css", import.meta.url), "utf8");

/** Every declaration block whose selector list ends with `selector`, joined. */
function rule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return [...css.matchAll(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`, "g"))].map((match) => match[1]).join("\n");
}

describe("Projects dashboard responsive contract", () => {
  it("keeps the nerve-center row one compact line that wraps instead of widening the workbench", () => {
    // The path is copied, not printed: no rule styles a printed path any more.
    expect(rule(".lens-projects-nerve")).toContain("flex-wrap: wrap");
    expect(css).not.toContain(".lens-projects-nerve-path");
  });

  it("drops the Overview's rail below the main area in a narrow pane, with no horizontal scroll", () => {
    expect(rule(".lens-projects-overview")).toContain("container-type: inline-size");
    const wide = rule(".lens-projects-overview-grid");
    expect(wide).toContain("grid-template-columns: minmax(0, 1fr) var(--lens-space-5) var(--overview-rail-width)");
    expect(wide).toMatch(/"main handle rail"\s*"below handle rail"/);
    const narrow = css.match(/@container \(max-width: 56rem\)\s*\{([\s\S]*?)\n {2}\}/)?.[1] ?? "";
    expect(narrow).toContain("flex-direction: column");
    expect(narrow).toContain("align-items: stretch");
    expect(narrow).toMatch(/\.lens-projects-overview-handle\s*\{\s*display: none/);
    for (const slot of [".lens-projects-overview-main", ".lens-projects-overview-below", ".lens-projects-overview-rail"]) {
      expect(css).toMatch(new RegExp(`\\${slot}[^{]*\\{[^}]*min-width: 0`));
    }
  });

  it("keeps the stat strip one row of label-left, number-right cells, two by two only when very narrow", () => {
    expect(rule(".lens-projects-stats")).toContain("grid-template-columns: repeat(4, minmax(0, 1fr))");
    expect(rule(".lens-projects-stats > div")).toContain("justify-content: space-between");
    const narrow = css.match(/@container \(max-width: 40rem\)\s*\{([\s\S]*?)\n {2}\}/)?.[1] ?? "";
    expect(narrow).toContain("grid-template-columns: repeat(2, minmax(0, 1fr))");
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
    expect(rule(".lens-projects-decisions-quiet")).toContain("min-height: 0");
    const body = rule(".lens-projects-decision-detail-body");
    expect(body).toContain("max-height: 20rem");
    expect(body).toContain("overflow: auto");
    expect(rule(".lens-projects-decision-context")).toContain("white-space: pre-wrap");
  });
});
