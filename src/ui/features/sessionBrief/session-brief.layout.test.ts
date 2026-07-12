import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("./session-brief.css", import.meta.url), "utf8");

function rule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`))?.[1] ?? "";
}

describe("Session Brief drill-down flex contract", () => {
  it("keeps Latest intrinsic and assigns scrolling only to history", () => {
    expect(rule(".lens-brief-current")).toContain("flex: 0 0 auto");
    expect(rule(".lens-brief-search")).toContain("flex: 0 0 auto");
    expect(rule(".lens-brief-artifact-scroll")).toContain("flex: 1 1 auto");
    expect(rule(".lens-brief-artifact-scroll")).toContain("overflow-y: auto");
    expect(
      rule('.lens-session-brief[data-tab="drilldown"] .lens-brief-body'),
    ).toContain("overflow: hidden");
  });
});
