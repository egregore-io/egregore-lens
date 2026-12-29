import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

it("leaves the arrow of a native select to Lens", () => {
  const plugin = readFileSync(join(__dirname, "agentProfile.css"), "utf8");
  const core = readFileSync(join(__dirname, "../../../../src/ui/design/primitives/primitives.css"), "utf8");
  const rules = [...plugin.matchAll(/([^{}]*\.lens-select[^{}]*)\{([^}]*)\}/g)];
  expect(rules.length).toBeGreaterThan(0);
  for (const [, , body] of rules) expect(body).not.toMatch(/appearance\s*:/);
  expect(core).toMatch(/\.lens-select\[data-chevron="native"\]\s*\{[^}]*appearance:\s*auto/);
});
