// The comments stylesheet's load-bearing declarations (C40). jsdom applies no
// CSS, so these pin the rules; the rendered result is checked in the app.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const read = (file: string) => readFileSync(join(process.cwd(), file), "utf8");
const CSS = read("src/ui/features/comments/comment-threads.css").replace(/\/\*[\s\S]*?\*\//g, "");

/** Every declaration of the rules whose selector list names `selector` exactly. */
function declarations(selector: string): Record<string, string> {
  const found: Record<string, string> = {};
  for (const match of CSS.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = match[1].split(",").map((part) => part.trim());
    if (!selectors.includes(selector)) continue;
    for (const declaration of match[2].split(";")) {
      const colon = declaration.indexOf(":");
      if (colon < 0) continue;
      found[declaration.slice(0, colon).trim()] = declaration.slice(colon + 1).trim();
    }
  }
  return found;
}

describe("comment threads stylesheet", () => {
  it("colours the unrecognised icon and the banner lock with the warning token that is defined at runtime", () => {
    const tokens = read("src/ui/design/foundations/tokens.css");
    expect(tokens).toMatch(/^\s*--lens-warning\s*:/m);
    for (const selector of [
      '.lens-comments-mark[data-provenance="unrecognised"]',
      '.lens-comments-unavailable[data-reason="store"] .lens-comments-state-icon',
    ]) {
      expect(declarations(selector).color).toBe("var(--lens-warning)");
    }
  });

  it("gives the explanation popover a Lens focus outline instead of the browser default", () => {
    expect(declarations(".lens-comments-explain:focus").outline).toBe("none");
    expect(declarations(".lens-comments-explain:focus-visible").outline).toMatch(/var\(--lens-border-focus\)/);
  });

  it("keeps an entry's alias on its row at narrow widths: the head never wraps and the name gives way", () => {
    expect(declarations(".lens-comments-entry-head")["flex-wrap"]).toBe("nowrap");
    const alias = declarations(".lens-comments-entry-alias");
    expect(alias.flex).toBe("none");
    expect(alias["white-space"]).toBe("nowrap");
    for (const selector of [".lens-comments-time", ".lens-comments-avatar", ".lens-comments-mark"]) {
      expect(declarations(selector).flex).toBe("none");
    }
    const name = declarations(".lens-comments-author");
    expect(name["min-width"]).toBe("0");
    expect(name.overflow).toBe("hidden");
    expect(name["text-overflow"]).toBe("ellipsis");
    expect(name["white-space"]).toBe("nowrap");
  });
});
