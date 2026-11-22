// The comments stylesheet's load-bearing declarations (C40). jsdom applies no
// CSS, so these pin the rules; the rendered result is checked in the app.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const read = (file: string) => readFileSync(join(process.cwd(), file), "utf8");
const SOURCE = read("src/ui/features/comments/comment-threads.css").replace(/\/\*[\s\S]*?\*\//g, "");

/** The stylesheet without its `@container` blocks, and those blocks by condition. */
function splitContainers(css: string): { base: string; blocks: Record<string, string> } {
  const blocks: Record<string, string> = {};
  let base = "";
  let index = 0;
  for (;;) {
    const at = css.indexOf("@container", index);
    if (at < 0) {
      base += css.slice(index);
      break;
    }
    base += css.slice(index, at);
    const open = css.indexOf("{", at);
    const condition = css.slice(at + "@container".length, open).trim();
    let depth = 1;
    let end = open + 1;
    while (depth > 0) {
      if (css[end] === "{") depth += 1;
      else if (css[end] === "}") depth -= 1;
      end += 1;
    }
    blocks[condition] = css.slice(open + 1, end - 1);
    index = end;
  }
  return { base, blocks };
}

const { base: CSS, blocks: CONTAINERS } = splitContainers(SOURCE);

/** Every declaration of the rules whose selector list names `selector` exactly. */
function declarations(selector: string, css: string = CSS): Record<string, string> {
  const found: Record<string, string> = {};
  for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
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

  it("lays an entry's head out by the entry's own width: wrapping by default, one line when wide, stacked when very narrow", () => {
    // The entry is the container its head queries.
    expect(declarations(".lens-comments-entry")["container-type"]).toBe("inline-size");
    // Default (a 216 px panel): who on its own line, the metadata wrapping below it.
    const head = declarations(".lens-comments-entry-head");
    expect(head["flex-wrap"]).toBe("wrap");
    expect(head["min-width"]).toBe("0");
    const who = declarations(".lens-comments-entry-who");
    expect(who.flex).toBe("1 1 100%");
    expect(who["min-width"]).toBe("0");
    const meta = declarations(".lens-comments-entry-meta");
    expect(meta["flex-wrap"]).toBe("wrap");
    expect(meta["margin-inline-start"]).toBe("auto");
    const name = declarations(".lens-comments-author");
    expect(name["min-width"]).toBe("0");
    expect(name.overflow).toBe("hidden");
    expect(name["text-overflow"]).toBe("ellipsis");
    expect(name["white-space"]).toBe("nowrap");
    const alias = declarations(".lens-comments-entry-alias");
    expect(alias.flex).toBe("none");
    expect(alias["white-space"]).toBe("nowrap");
    for (const selector of [".lens-comments-time", ".lens-comments-avatar", ".lens-comments-mark"]) {
      expect(declarations(selector).flex).toBe("none");
    }
    // Wide (14rem and up): one compact line, a long name giving way.
    const wide = CONTAINERS["(min-width: 14rem)"];
    expect(wide).toBeDefined();
    expect(declarations(".lens-comments-entry-head", wide)["flex-wrap"]).toBe("nowrap");
    expect(declarations(".lens-comments-entry-who", wide).flex).toBe("1 1 auto");
    expect(declarations(".lens-comments-entry-meta", wide).flex).toBe("none");
    // Very narrow (7.25rem and below, the 117 px panel): the name keeps a
    // readable width beside the avatar; the icon and the metadata wrap.
    const narrow = CONTAINERS["(max-width: 7.25rem)"];
    expect(narrow).toBeDefined();
    expect(declarations(".lens-comments-entry-who", narrow)["flex-wrap"]).toBe("wrap");
    const narrowName = declarations(".lens-comments-entry-who .lens-comments-author", narrow);
    expect(narrowName.flex).toBe("1 1 0");
    expect(narrowName["min-width"]).toBe("min(3.5rem, 100%)");
  });

  it("draws Lens's focus ring on a control focused by script, and on the focusable heading", () => {
    for (const selector of [
      '.lens-comments-mark[data-focus-ring="auto"]',
      '.lens-comments-title[data-focus-ring="auto"]',
      ".lens-comments-title:focus-visible",
    ]) {
      const ring = declarations(selector);
      expect(ring["box-shadow"]).toBe("0 0 0 1px var(--lens-border-focus)");
      expect(ring.outline).toBe("none");
    }
    expect(declarations(".lens-comments-title:focus").outline).toBe("none");
  });
});
