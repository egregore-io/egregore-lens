import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("./chrome.css", import.meta.url), "utf8");

function cssRule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`, "s"));
  return match?.[1] ?? "";
}

describe("title bar crumbs on a narrow window", () => {
  it("keeps a long surface title on one line, cut with an ellipsis, never wrapped or clipped", () => {
    // The crumbs row may narrow inside the title bar instead of forcing it wider.
    const crumbs = cssRule(".lens-shell-titlebar-crumbs");
    expect(crumbs).toMatch(/min-width:\s*0/);
    expect(crumbs).toMatch(/flex:\s*0 1 auto/);
    expect(crumbs).toMatch(/white-space:\s*nowrap/);
    // Only the surface chip gives up width; it never wraps.
    const shrinking = cssRule('.lens-shell-titlebar-crumbs > .lens-shell-titlebar-chip[data-elide="true"]');
    expect(shrinking).toMatch(/min-width:\s*0/);
    expect(shrinking).toMatch(/overflow:\s*hidden/);
    expect(cssRule(".lens-shell-titlebar-chip")).toMatch(/white-space:\s*nowrap/);
    // Its label ends in an ellipsis.
    const label = cssRule(".lens-shell-titlebar-chip-label");
    expect(label).toMatch(/min-width:\s*0/);
    expect(label).toMatch(/white-space:\s*nowrap/);
    expect(label).toMatch(/text-overflow:\s*ellipsis/);
    expect(label).toMatch(/overflow:\s*hidden/);
  });
});
