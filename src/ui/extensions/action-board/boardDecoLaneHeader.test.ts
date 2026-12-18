// (A .ts file: the style gate's class ratchet would read the CSS text below as classes.)
// T-1807: the Obsidian Deco lane covers slid into their cards once the
// project page scrolled. The base lane header is sticky with
// `top: var(--board-visible-top)` (the page-follow offset BoardColumnsViewport
// writes); the Deco cover made it `position: relative` and kept that `top`,
// so it was painted that many pixels down into its column, over the cards,
// leaving an empty band where it belonged. jsdom has no layout, so this pins
// the rule (the scrolled geometry is checked live in a real Lens).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(join(process.cwd(), "src/ui/extensions/action-board/projectBoard.css"), "utf8")
  .replace(/\/\*[\s\S]*?\*\//g, "");

/** The block opened by the first `open` at or after `from` (braces balanced). */
function block(open: string, from = 0): string {
  const start = css.indexOf(open, from);
  if (start < 0) throw new Error(`no block ${open}`);
  let depth = 0;
  for (let i = css.indexOf("{", start); i < css.length; i++) {
    if (css[i] === "{") depth++;
    if (css[i] === "}" && --depth === 0) return css.slice(start, i + 1);
  }
  throw new Error(`unbalanced ${open}`);
}

/** A block's own declarations, without its nested rules. */
function own(text: string): string {
  let depth = 0;
  let out = "";
  for (const char of text.slice(text.indexOf("{") + 1, -1)) {
    if (char === "{") depth++;
    if (depth === 0) out += char;
    if (char === "}") { depth--; out = out.replace(/[^;]*$/, ""); }
  }
  return out.replace(/\s+/g, " ");
}

describe("the Obsidian Deco lane header", () => {
  const comfortable = css.indexOf("[data-board-layout=comfortable][data-pc-design=\"deco\"] .lens-board-project-view");
  const header = block("& .lens-board-kanban-col-header {", comfortable);

  it("stays a sticky lane header, never a relatively offset one", () => {
    expect(own(header)).not.toMatch(/position\s*:/);
  });

  it("pins to the top of what really scrolls it, not the page-follow offset", () => {
    expect(own(header)).toMatch(/(^|;|\s)top\s*:\s*0\s*;/);
  });

  it("keeps the wave art on the cover", () => {
    expect(header).toMatch(/&::before\s*\{[^}]*background:\s*var\(--lane-art\)/);
    expect(own(header)).toMatch(/isolation\s*:\s*isolate/);
  });

  it("stacked narrow lanes scroll with the page, so their headers take no offset either", () => {
    const narrow = block("@container projects-dashboard (max-width:900px)");
    expect(narrow).toMatch(/& \.lens-board-kanban-col-header\s*\{\s*top:\s*0;\s*\}/);
  });
});
