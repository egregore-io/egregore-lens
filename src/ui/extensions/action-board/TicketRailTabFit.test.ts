// Gate 2 fix 6: a ticket's right-rail tab ("T-766 · File comment threads
// disappear…") was clipped by the tab strip with no ellipsis. jsdom applies
// no CSS, so this pins the rules in the shared header stylesheet; the
// rendered result is checked in the app.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const CSS = readFileSync(join(process.cwd(), "src/app/styles/shell-base.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

function declarations(selector: string): Record<string, string> {
  const found: Record<string, string> = {};
  for (const match of CSS.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!match[1].split(",").map((part) => part.trim()).includes(selector)) continue;
    for (const declaration of match[2].split(";")) {
      const colon = declaration.indexOf(":");
      if (colon >= 0) found[declaration.slice(0, colon).trim()] = declaration.slice(colon + 1).trim();
    }
  }
  return found;
}

describe("a long rail tab title ends in an ellipsis", () => {
  it("lets a tab shrink inside the strip, its title giving way with an ellipsis", () => {
    const tab = declarations('.lens-header-side-tabs .lens-button[role="tab"]:not(.lens-header-brief-tab)');
    expect(tab["flex-shrink"]).toBe("1");
    // Do not shrink the icon and close control away when several tickets are open.
    expect(tab["min-inline-size"]).toBe("min(5em, 100%)");
    expect(declarations(".lens-header-side-tabs")["overflow-x"]).toBe("auto");
    const label = declarations('.lens-header-side-tabs .lens-button[role="tab"] .lens-header-pane-tab-label');
    expect(label["max-inline-size"]).toBe("100%");
    expect(label.overflow).toBe("hidden");
    // The title is the `u-truncate` span (overflow hidden, ellipsis, nowrap); as a flex item it must be allowed to shrink.
    expect(declarations(".lens-header-side-tabs .lens-header-pane-tab-label > .u-truncate")["min-inline-size"]).toBe("0");
    // The tab rule comes after the strip's general `min-inline-size: max-content`, so it wins.
    expect(CSS.indexOf(':not(.lens-header-brief-tab)')).toBeGreaterThan(CSS.indexOf("min-inline-size: max-content"));
  });
});
