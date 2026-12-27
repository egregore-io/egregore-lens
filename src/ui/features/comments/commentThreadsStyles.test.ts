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
  it("shares the summary line with lifecycle actions while the open history spans the entire task", () => {
    const preview = declarations(".lens-comments-discussion-thread > .lens-comments-preview");
    expect(preview["grid-area"]).toBe("1 / 1 / auto / -1");
    expect(preview["grid-template-columns"]).toBe("subgrid");
    expect(declarations(".lens-comments-preview > summary")["grid-column"]).toBe("1");
    expect(declarations(".lens-comments-discussion-thread > .lens-comments-preview-actions")["grid-area"]).toBe("1 / 2");
    expect(declarations(".lens-comments-preview::details-content")["grid-column"]).toBe("1 / -1");
  });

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
    // Wide (15.5rem and up): one compact line, a long name giving way.
    const wide = CONTAINERS["(min-width: 15.5rem)"];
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
    // The alias stays whole on its own line; one longer than the line wraps
    // inside itself rather than being clipped.
    expect(declarations(".lens-comments-entry-meta", narrow)["max-width"]).toBe("100%");
    const narrowAlias = declarations(".lens-comments-entry-alias", narrow);
    expect(narrowAlias.flex).toBe("0 1 auto");
    expect(narrowAlias["min-width"]).toBe("0");
    expect(narrowAlias["max-width"]).toBe("100%");
    expect(narrowAlias["white-space"]).toBe("normal");
    expect(narrowAlias["overflow-wrap"]).toBe("anywhere");
  });

  it("fits a realistic longer alias (TH-128#12) at the measured widths", () => {
    // Measured in the live check at the default font (data/visual-*.json):
    // entry widths 278.3 (1600 px window), 179.9 (216 px panel) and 81.5
    // (117 px panel); "Unknown" 65.6; the alias at 8.4 px a character
    // ("TH-1#1" is 50.4); avatar 16; icon button 24; a time of up to "12m"
    // about 25. Gaps: --lens-space-1 (4) inside who, --lens-space-2 (8)
    // between groups and inside meta.
    const rem = 16;
    const alias = "TH-128#12".length * 8.4; // 75.6
    const who = 16 + 4 + 65.6 + 4 + 24; // avatar, "Unknown", icon: 113.6
    const meta = 25 + 8 + alias; // 108.6
    // One line from the wide threshold up: who with "Unknown" plus meta fit.
    const wideThreshold = parseFloat(Object.keys(CONTAINERS).find((key) => key.startsWith("(min-width"))!.slice(12)) * rem;
    expect(wideThreshold).toBeGreaterThanOrEqual(who + 8 + meta);
    expect(278.3).toBeGreaterThanOrEqual(wideThreshold);
    // The 216 px panel: who on its own line ("Unknown" in full), meta below.
    expect(179.9).toBeLessThan(wideThreshold);
    expect(179.9).toBeGreaterThanOrEqual(who);
    expect(179.9).toBeGreaterThanOrEqual(meta);
    // The 117 px panel: the alias whole on its own line.
    const narrowThreshold = parseFloat(Object.keys(CONTAINERS).find((key) => key.startsWith("(max-width"))!.slice(12)) * rem;
    expect(81.5).toBeLessThanOrEqual(narrowThreshold);
    expect(81.5).toBeGreaterThanOrEqual(alias);
  });

  it("in the right rail, the reply is two rows: the field full width, then @ and Send (gate 2 fix 6;: no recipient control)", () => {
    // The reply is its own named container, so the rule follows the reply's width, not the panel's.
    expect(declarations(".lens-comments-reply").container).toBe("lens-comment-reply / inline-size");
    const narrow = CONTAINERS["lens-comment-reply (max-width: 30rem)"];
    expect(narrow).toBeDefined();
    expect(declarations(".lens-comments-reply-row", narrow)["flex-wrap"]).toBe("wrap");
    // the field sits in its mention holder, which is the row's flex item.
    expect(declarations(".lens-comments-reply-row > .lens-comments-field > .lens-comments-mention-field", narrow).flex).toBe("1 1 100%");
    expect(declarations(".lens-comments-reply-row > .lens-comments-send", narrow)["margin-inline-start"]).toBe("auto");
    expect(declarations(".lens-comments-reply-row > .lens-comments-voice", narrow)["margin-inline-start"]).toBe("auto");
    // the recipient control is retired with the picker; its rules are gone too.
    expect(declarations(".lens-comments-reply-row > .lens-comments-recipient-control")).toEqual({});
    expect(SOURCE).not.toContain("lens-comments-recipient-control");
    // Wide (the dialog), the row stays one line; the narrow rule comes after the base one so it wins.
    expect(declarations(".lens-comments-reply-row")["flex-wrap"]).toBeUndefined();
    expect(declarations(".lens-comments-reply-row > .lens-comments-field > .lens-comments-mention-field").flex).toBe("1 1 8rem");
    expect(SOURCE.indexOf("@container lens-comment-reply")).toBeGreaterThan(SOURCE.indexOf(".lens-comments-reply-row > .lens-comments-field > .lens-comments-mention-field {"));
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

  it("sizes MentionText's inline chip to the running text and sets it on the text's line", () => {
    const chip = declarations('.lens-comments-mention-chip[data-inline="true"]');
    expect(chip["font-size"]).toBe("inherit");
    expect(chip["line-height"]).toBe("inherit");
    expect(chip.display).toBe("inline");
    const avatar = declarations('.lens-comments-mention-chip[data-inline="true"] > .lens-comments-avatar');
    expect(avatar.width).toBe("1em");
    expect(avatar.height).toBe("1em");
    expect(avatar["vertical-align"]).toBe("-0.125em");
  });
  it("real-app bug 1: text selected in a field under the mirror shows: the text stays transparent, the selection has the Lens selection background", () => {
    const selection = declarations(".lens-comments-mention-field > [data-mention-ink]::selection");
    expect(selection.color).toBe("transparent");
    expect(selection["background-color"]).toBe("var(--lens-surface-selected)");
  });
});
