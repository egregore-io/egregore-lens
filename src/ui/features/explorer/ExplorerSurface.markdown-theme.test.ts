import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("./ExplorerSurface.css", import.meta.url), "utf8");

describe("Files markdown theme ownership", () => {
  it("keeps only viewport layout local and delegates presentation to markdown-body", () => {
    const viewport = css.match(/\.markdown-file-preview\s*\{([^}]*)\}/s)?.[1] ?? "";
    expect(viewport).toMatch(/overflow:\s*auto/);
    expect(viewport).toMatch(/padding:/);
    expect(viewport).not.toMatch(
      /(?:color|background|border|font|line-height|white-space)\s*:/,
    );
    const previewRules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(
      ([, selector]) => selector.includes(".markdown-file-preview"),
    );
    expect(previewRules).toHaveLength(2);
    for (const [, , declarations] of previewRules) {
      expect(declarations).not.toMatch(
        /(?:color|background|border|font|line-height|white-space)\s*:/,
      );
    }
    for (const localOverride of [
      ".markdown-file-preview h1",
      ".markdown-file-preview a",
      ".markdown-file-preview code",
      ".markdown-file-preview pre",
      ".markdown-file-preview blockquote",
      ".markdown-file-preview table",
    ]) {
      expect(css).not.toContain(localOverride);
    }
  });
});
