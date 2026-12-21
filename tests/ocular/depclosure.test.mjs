// Guard: every bare import specifier used by the ocular runner must be a Node
// builtin or explicitly declared in package.json. A clean `npm ci` container has
// no hoisted transitives to lean on (Maintainer's lab blocker: ERR_MODULE_NOT_FOUND 'ws').
import { describe, it, expect } from "vitest";
import { builtinModules } from "node:module";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(join(here, "../../package.json"), "utf-8"));
const declared = new Set([
  ...Object.keys(pkg.dependencies ?? {}),
  ...Object.keys(pkg.devDependencies ?? {}),
]);
const builtins = new Set([...builtinModules, ...builtinModules.map((m) => `node:${m}`)]);

const IMPORT_RE = /(?:^|\n)\s*import\s+(?:[^'"]*?\s+from\s+)?["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g;

function bareSpecifiers(source) {
  const out = [];
  for (const m of source.matchAll(IMPORT_RE)) {
    const spec = m[1] ?? m[2];
    if (!spec || spec.startsWith(".") || spec.startsWith("/")) continue;
    // scope down "@scope/pkg/sub" and "pkg/sub" to the package name
    const parts = spec.split("/");
    out.push(spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]);
  }
  return out;
}

describe("ocular runner dependency closure", () => {
  const files = readdirSync(here).filter((f) => f.endsWith(".mjs") && !f.endsWith(".test.mjs"));

  it("scans a non-empty runner surface", () => {
    expect(files.length).toBeGreaterThan(0);
  });

  for (const file of files) {
    it(`${file} imports resolve from declared deps or builtins`, () => {
      const source = readFileSync(join(here, file), "utf-8");
      const missing = bareSpecifiers(source).filter(
        (spec) => !builtins.has(spec) && !declared.has(spec),
      );
      expect(missing, `undeclared bare imports in ${file}`).toEqual([]);
    });
  }
});
