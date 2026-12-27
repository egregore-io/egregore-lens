import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { windowLayers } from "./windowLayers";

it("knows every layer whose style covers the whole window", () => {
  const files = ["src", "plugins"].flatMap(root => readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter(file => file.endsWith(".css") && !file.includes("node_modules")).map(file => join(root, file)));
  const covering = new Set<string>();
  for (const file of files) {
    const css = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    for (const [, selector, body] of css.matchAll(/([^{};]+)\{([^{}]*)\}/g)) {
      if (!/position:\s*fixed/.test(body!) || !/(^|[;\s])inset:\s*0\s*(;|$)/.test(body!)) continue;
      for (const name of selector!.match(/\.[a-z][\w-]*/g) ?? []) covering.add(name);
    }
  }
  expect(covering.size).toBeGreaterThan(8);
  expect([...covering].filter(name => !windowLayers.includes(name))).toEqual([]);
});
