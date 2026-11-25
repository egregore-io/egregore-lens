import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("./rendering.css", import.meta.url), "utf8");
const chips = readFileSync(new URL("../../references/chips/chips.css", import.meta.url), "utf8");

describe("Markdown local-path link theme", () => {
  // A local file link is a file chip now (approved reference styles, Earl
  // 2026-11-25): the old cyan outline applies only to anything that is not one,
  // and the chip takes the file kind's gold tint from --lens-md-code.
  it("keeps the old outline off chips; a file chip is tinted by the file kind's token", () => {
    const rule = css.match(
      /\.markdown-body a\[data-lens-local-path-link="true"\]:not\(\.lens-refchip\),[\s\S]*?\{([^}]*)\}/,
    )?.[1];
    expect(rule).toContain("var(--lens-md-link) 38%");
    const file = chips.match(/\.lens-refchip--file \{([^}]*)\}/)?.[1];
    expect(file).toContain("var(--lens-md-code) 12%");
    expect(file).toContain("--lens-refchip-ink: var(--lens-md-code)");
  });
});
