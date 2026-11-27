import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import {
  DESIGN_TOKEN_AUDIT_ROOTS,
  DESIGN_TOKEN_FOUNDATION_ROOTS,
  DESIGN_TOKEN_LEGACY_SEMANTIC_ALIASES,
  DESIGN_TOKEN_REGISTRY,
  DESIGN_TOKEN_REGISTRY_DATA,
} from "./designTokenRegistry";
import {
  compileAppearanceCss,
  DEFAULT_APPEARANCE,
  type AppearanceSettings,
} from "@/lib/appearance";

const repoRoot = process.cwd();
const tokenByName: Map<string, (typeof DESIGN_TOKEN_REGISTRY)[number]> = new Map(
  DESIGN_TOKEN_REGISTRY.map((token) => [token.name, token]),
);

function readRepoFile(relativePath: string): string {
  return readFileSync(path.join(repoRoot, relativePath), "utf8");
}

function listFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = path.join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) return listFiles(full);
    return full;
  });
}

function normalize(file: string): string {
  return path.relative(repoRoot, file).split(path.sep).join("/");
}

function cssTokenDefinitions(source: string): string[] {
  return Array.from(source.matchAll(/(--[a-zA-Z0-9-]+)\s*:/g), (match) => match[1]);
}

// Behavioral extraction: compile an everything-touched settings object and
// parse the emitted token names. Source-scanning regexes went vacuous the
// moment the writer changed shape — the compiler's actual output can't lie.
function compiledAppearanceTokenWrites(): string[] {
  const allTouched: AppearanceSettings = {
    ...DEFAULT_APPEARANCE,
    accent: "#123456", // lens-style-allow — synthetic compiler-extraction input
    background: "#101112", // lens-style-allow — synthetic compiler-extraction input
    foreground: "#fdfcfb", // lens-style-allow — synthetic compiler-extraction input
    contrast: 33,
    uiFont: "Test UI Font",
    codeFont: "Test Code Font",
    uiFontSize: 19,
    codeFontSize: 15,
    chatWidth: 61,
  };
  return Array.from(
    compileAppearanceCss(allTouched).matchAll(/(--[a-zA-Z0-9-]+)\s*:/g),
    (match) => match[1],
  );
}

describe("design token registry", () => {
  it("has unique token names and exposes audit roots from the registry", () => {
    expect(new Set(DESIGN_TOKEN_REGISTRY.map((token) => token.name)).size).toBe(
      DESIGN_TOKEN_REGISTRY.length,
    );
    expect(DESIGN_TOKEN_AUDIT_ROOTS).toEqual([
      "src",
      "plugins/lens.nexus/ui",
    ]);
    expect(DESIGN_TOKEN_FOUNDATION_ROOTS).toEqual([
      "src/ui/design/foundations",
    ]);
    expect(DESIGN_TOKEN_LEGACY_SEMANTIC_ALIASES).toContain("background");
  });

  it("lets the foundation control the UI, chat and code font defaults", () => {
    const shell = cssTokenDefinitions(readRepoFile("src/app/styles/shell-base.css"));
    const typography = readRepoFile("src/ui/design/foundations/typography.css");
    for (const role of ["ui", "chat", "code"]) {
      expect(shell).not.toContain(`--lens-font-${role}`);
      expect(shell).not.toContain(`--lens-font-${role}-size`);
    }
    expect(typography).toContain("--lens-font-chat: var(--lens-font-ui)");
    expect(typography).toContain("--lens-font-chat-size: var(--lens-font-ui-size)");
    expect(typography).toContain(`--lens-font-code-size: ${DEFAULT_APPEARANCE.codeFontSize}px`);
  });

  it("keeps the public pill radius compatible with the theme’s full radius", () => {
    expect(tokenByName.get("--lens-radius-pill")).toMatchObject({
      source: "alias", aliases: ["--lens-radius-full"],
      foundationFiles: ["src/ui/design/foundations/radius.css"],
    });
    expect(readRepoFile("src/ui/design/foundations/radius.css")).toContain(
      "--lens-radius-pill: var(--lens-radius-full)",
    );
  });

  it("renders the composer usage warning in the theme’s warning color", () => {
    const css = readRepoFile("src/ui/features/chat/composer/composer.css");
    expect(css.match(/\.lens-composer-usage-fill\[data-level="warn"\]\s*\{([^}]+)/)?.[1])
      .toContain("var(--lens-warning)");
  });

  it("is exhaustive over foundation CSS token definitions", () => {
    const definitions = DESIGN_TOKEN_FOUNDATION_ROOTS.flatMap((root) =>
      listFiles(path.join(repoRoot, root))
        .filter((file) => file.endsWith(".css"))
        .flatMap((file) =>
          cssTokenDefinitions(readFileSync(file, "utf8")).map((name) => ({
            name,
            file: normalize(file),
          })),
        ),
    );

    const missing = definitions.filter(({ name }) => !tokenByName.has(name));
    expect(missing).toEqual([]);
    for (const { name, file } of definitions) {
      expect(tokenByName.get(name)?.foundationFiles).toContain(file);
    }
  });

  it("is exhaustive over the appearance compiler's emittable tokens — both directions", () => {
    const writes = compiledAppearanceTokenWrites();
    expect(writes.length).toBeGreaterThan(30);
    const missing = writes.filter((name) => !tokenByName.has(name));
    expect(missing).toEqual([]);

    for (const name of writes) {
      expect(tokenByName.get(name)?.runtimeWriter, name).toEqual({
        file: "/home/developer/Projects/egregore-project/egregore-lens/src/lib/appearance.ts",
        function: "applyAppearanceSettings",
      });
    }

    // Reverse direction: a registry row claiming the appearance writer for a
    // token the compiler can no longer emit is a stale claim.
    const emitted = new Set(writes);
    const staleClaims = DESIGN_TOKEN_REGISTRY.filter(
      (token) => token.runtimeWriter !== false && !emitted.has(token.name),
    ).map((token) => token.name);
    expect(staleClaims).toEqual([]);
  });

  it("gives every compiler-emittable token a foundations default to fall through to", () => {
    const foundationCss = DESIGN_TOKEN_FOUNDATION_ROOTS.flatMap((root) =>
      listFiles(path.join(repoRoot, root)).filter((file) => file.endsWith(".css")),
    )
      .map((file) => readFileSync(file, "utf8"))
      .join("\n");
    const defined = new Set(cssTokenDefinitions(foundationCss));
    const missingDefaults = compiledAppearanceTokenWrites().filter(
      (name) => !defined.has(name),
    );
    expect(missingDefaults).toEqual([]);
  });

  it("keeps alias tokens pointed at registered token names", () => {
    for (const token of DESIGN_TOKEN_REGISTRY) {
      for (const alias of token.aliases) {
        expect(tokenByName.has(alias), `${token.name} -> ${alias}`).toBe(true);
      }
      if (token.source === "alias") {
        expect(token.aliases.length, token.name).toBeGreaterThan(0);
      }
    }
  });

  it("makes the style audit consume the registry instead of parallel lists", () => {
    const script = readRepoFile("scripts/check-ui-styles.mjs");
    const workflow = readRepoFile(".github/workflows/test.yaml");
    const packageJson = JSON.parse(readRepoFile("package.json")) as {
      scripts: Record<string, string>;
    };

    expect(script).toContain("designTokenRegistry.json");
    expect(script).not.toContain("const auditedRoots = [");
    expect(script).not.toContain("const legacySemanticAliases = [");
    expect(packageJson.scripts["test:ci"]).toContain("npm run check:ui-styles");
    expect(workflow).toContain("npm run test:ci");
    expect(DESIGN_TOKEN_REGISTRY_DATA.literalStyleAllowNote).toBe(
      "lens-style-allow",
    );
  });
});
