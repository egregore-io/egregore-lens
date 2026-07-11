import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(
  new URL("./markdown-and-transcript.css", import.meta.url),
  "utf8",
);

describe("shared markdown theme contract", () => {
  it("has one token-driven table and rule system", () => {
    expect(css.match(/\.markdown-body table\s*\{/g)).toHaveLength(1);
    expect(css.match(/\.markdown-body hr\s*\{/g)).toHaveLength(1);
    expect(css).toContain(
      "border-bottom: 1px solid var(--lens-md-accent-line);",
    );
    expect(css).not.toContain("border-collapse: separate");
    expect(css).not.toContain("background: var(--lens-bg-tertiary) !important");
  });
});
