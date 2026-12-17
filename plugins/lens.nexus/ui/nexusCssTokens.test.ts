import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// Every var(--lens-*) the Nexus stylesheet reads must be declared by Lens
// (design foundations, app CSS, or a runtime-set token). An undefined token
// silently resolves to nothing: the Remote access switch knob vanished that way.

const repoRoot = join(__dirname, "../../..");
const nexusCss = readFileSync(join(__dirname, "nexus.css"), "utf8");

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return walk(path);
    return /\.(css|ts|tsx)$/.test(path) && !/\.test\.(ts|tsx)$/.test(path) ? [path] : [];
  });
}

function definedLensTokens(): Set<string> {
  const defined = new Set<string>();
  for (const file of walk(join(repoRoot, "src"))) {
    const src = readFileSync(file, "utf8");
    for (const m of src.matchAll(/(--lens-[a-zA-Z0-9-]*[a-zA-Z0-9])\s*:/g)) defined.add(m[1]!);
    for (const m of src.matchAll(/["'](--lens-[a-zA-Z0-9-]*[a-zA-Z0-9])["']/g)) defined.add(m[1]!);
  }
  for (const m of nexusCss.matchAll(/(--lens-[a-zA-Z0-9-]*[a-zA-Z0-9])\s*:/g)) defined.add(m[1]!);
  return defined;
}

function tokensRead(css: string): string[] {
  return [...css.matchAll(/var\(\s*(--lens-[a-zA-Z0-9-]*[a-zA-Z0-9])/g)].map((m) => m[1]!);
}

/** Rules whose selector contains any of the given class names. */
function rulesFor(css: string, classes: readonly string[]): string {
  const rules = css.split("}").filter((chunk) => {
    const open = chunk.lastIndexOf("{");
    const selector = open >= 0 ? chunk.slice(0, open).split(/[{;]/).pop() ?? "" : "";
    return classes.some((cls) => selector.includes(cls));
  });
  return rules.join("}\n");
}

// Undefined tokens that predate the Devices redesign and sit in rules it does
// not use. Listed so nothing new joins them; fix them where they live.
const KNOWN_UNDEFINED_ELSEWHERE = new Set([
  "--lens-accent-text",
  "--lens-bg-base",
  "--lens-bg-elevated",
  "--lens-bg-surface",
  "--lens-border",
  "--lens-focus-ring",
  "--lens-shadow-md",
  "--lens-shadow-sm",
  "--lens-success",
  "--lens-surface-base",
  "--lens-text-2xl",
  "--lens-text-lg",
  "--lens-warn",
]);

describe("nexus.css design tokens", () => {
  it("the Devices page rules (and the switch it uses) read only defined tokens", () => {
    const defined = definedLensTokens();
    const devicesRules = rulesFor(nexusCss, [".nx-dev-", ".nx-switch"]);
    const missing = [...new Set(tokensRead(devicesRules))].filter((t) => !defined.has(t));
    expect(missing).toEqual([]);
  });

  it("adds no undefined tokens beyond the known pre-existing list", () => {
    const defined = definedLensTokens();
    const missing = [...new Set(tokensRead(nexusCss))].filter((t) => !defined.has(t));
    expect(missing.filter((t) => !KNOWN_UNDEFINED_ELSEWHERE.has(t))).toEqual([]);
  });

  it("draws the on switch as the mock-up: green track, light knob", () => {
    const on = rulesFor(nexusCss, ['.nx-switch[data-on="true"]']);
    expect(on).toMatch(/\.nx-switch\[data-on="true"\]\s*\{[^}]*background:\s*var\(--lens-good\)/);
    expect(on).toMatch(/\.nx-switch\[data-on="true"\]::after\s*\{[^}]*background:\s*var\(--lens-text-on-accent\)/);
  });
});

describe("Nexus typography follows Lens appearance", () => {
  it("keeps plugin styles free of fixed pixel text sizes", () => {
    const fixed = walk(__dirname).filter(path => path.endsWith(".css")).flatMap(path =>
      [...readFileSync(path, "utf8").matchAll(/(?:font-size:\s*|font:\s*(?:\d{3}\s+)?)[\d.]+px\b/g)]
        .map(match => [path, match[0]]),
    );
    expect(fixed).toEqual([]);
  });
});
