import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("./shell-base.css", import.meta.url), "utf8");

function cssRule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`, "s"));
  return match?.[1] ?? "";
}

describe("app header hit-testing", () => {
  it("lets tile chrome receive clicks through non-interactive header space", () => {
    expect(cssRule(".lens-app-header")).toMatch(/pointer-events:\s*none/);
    expect(cssRule(".lens-header-main-strip")).toMatch(
      /pointer-events:\s*none/,
    );
    expect(cssRule(".lens-header-right-zone")).toMatch(
      /pointer-events:\s*none/,
    );
    expect(css).toMatch(
      /\.lens-header-right-zone\s*>\s*:not\(\.u-flex-1\)\s*\{[^}]*pointer-events:\s*auto/s,
    );
  });
});
