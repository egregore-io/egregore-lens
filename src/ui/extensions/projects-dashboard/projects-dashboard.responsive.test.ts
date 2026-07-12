import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("./projects-dashboard.css", import.meta.url), "utf8");

function rule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`))?.[1] ?? "";
}

describe("Projects dashboard responsive contract", () => {
  it("wraps long nerve-center paths without widening the workbench", () => {
    expect(rule(".lens-projects-nerve")).toContain("flex-wrap: wrap");
    expect(rule(".lens-projects-nerve-path")).toContain("min-width: 0");
    expect(rule(".lens-projects-nerve-path")).toContain("overflow-wrap: anywhere");
  });
});
