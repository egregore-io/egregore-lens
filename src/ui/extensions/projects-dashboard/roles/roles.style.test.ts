import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("./roles.css", import.meta.url), "utf8");

/** Every declaration block whose selector list ends with `selector`, joined. */
function rule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return [...css.matchAll(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`, "g"))].map((match) => match[1]).join("\n");
}

describe("Role switch dialog footer", () => {
  it("gives Switch role (primary) a raised fill and firmer weight so it never reads like Cancel", () => {
    const primary = rule('.lens-roles-dialog-foot .lens-button[data-lens-variant="primary"]');
    expect(primary).toMatch(/background:\s*color-mix\(in srgb, var\(--lens-text-primary\) 14%, transparent\)/);
    expect(primary).toMatch(/border-color:\s*color-mix\(in srgb, var\(--lens-text-primary\) 18%, transparent\)/);
    expect(primary).toContain("font-weight: 520");
    expect(rule('.lens-roles-dialog-foot .lens-button[data-lens-variant="primary"]:hover:not(:disabled)')).toContain("22%");
  });
});
