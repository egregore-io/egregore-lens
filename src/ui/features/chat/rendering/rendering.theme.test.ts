import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("./rendering.css", import.meta.url), "utf8");

describe("Markdown local-path link theme", () => {
  it("preserves the file affordance while inheriting shared Markdown link ink", () => {
    const rule = css.match(
      /\.markdown-body a\[data-lens-local-path-link="true"\],[\s\S]*?\{([^}]*)\}/,
    )?.[1];
    const hover = css.match(
      /\.markdown-body a\[data-lens-local-path-link="true"\]:hover,[\s\S]*?\{([^}]*)\}/,
    )?.[1];

    expect(rule).toContain("color: var(--lens-md-link)");
    expect(rule).toContain("var(--lens-md-link) 38%");
    expect(rule).not.toContain("color: var(--lens-text-primary)");
    expect(hover).toContain("color: var(--lens-md-link)");
  });
});
