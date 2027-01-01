import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runInternalIdAudit } from "./check-no-internal-ids.mjs";

const SOURCE_EXTENSIONS = new Set([".css", ".ts", ".tsx"]);

const DESIGN_TOKEN_NAME =
  String.raw`--(?:lens|app|font)-[a-zA-Z0-9-]*[a-zA-Z0-9]|--default-(?:font-family|mono-font-family)`;
const REGISTERED_TOKEN_PATTERN = new RegExp(`(?<![a-zA-Z0-9_-])(${DESIGN_TOKEN_NAME})(?![a-zA-Z0-9_-])`, "g");
const TOKEN_DEFINITION_PATTERN = new RegExp(
  `(?<![a-zA-Z0-9_-])(${DESIGN_TOKEN_NAME})\\s*:(?!hover|focus|active|disabled|checked|not\\(|is\\(|where\\(|before|after|first-|last-|nth-)`,
  "g",
);
const TOKEN_VAR_READ_PATTERN = new RegExp(`var\\(\\s*(${DESIGN_TOKEN_NAME})(?![a-zA-Z0-9_-])`, "g");
const TOKEN_WRITE_PATTERN = new RegExp(
  `(?:=\\s*["'](${DESIGN_TOKEN_NAME})["']\\s*;|["'](${DESIGN_TOKEN_NAME})["']\\s*[:,]|setProperty\\(\\s*["'](${DESIGN_TOKEN_NAME})["'])`,
  "g",
);

const LITERAL_STYLE_PATTERNS = [
  {
    // One such rule makes the browser look at everything in there again for every element that is added.
    // Let the frame be told instead: useFrameHolds, or an attribute set where it is drawn.
    label: ":has() on the frame of the window, of a pane, of the left rail or of the board",
    pattern:
      /\.lens-(?:app-shell|tiled-(?:root|content|content-row|main|side)|surface-frame(?:-body)?|lr(?:-roll|-lift)?|board-scroll)(?:\[[^\]]*\]|:not\([^)]*\)|\.[\w-]+)*:has\(/,
  },
  {
    label: "literal color",
    pattern: /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/,
  },
  {
    label: "arbitrary literal color utility",
    pattern:
      /\b(?:bg|text|border|shadow|ring|from|via|to|fill|stroke)-\[(?!var\()[^\]]*(?:#|rgb|hsl)[^\]]*\]/,
  },
  {
    label: "arbitrary radius utility",
    pattern: /\brounded-\[(?!var\()[^\]]+\]/,
  },
  {
    label: "literal radius declaration",
    pattern: /border-radius:\s*(?!var\(|calc\(|clamp\()[0-9.]+(?:px|rem)/,
  },
  {
    label: "arbitrary spacing utility",
    pattern: /\b(?:p|px|py|pt|pr|pb|pl|m|mx|my|mt|mr|mb|ml|gap|gap-x|gap-y)-\[(?!var\()[^\]]+\]/,
  },
];

// Fixed-size px typography checks: catches px font-size,
// px font shorthands, Tailwind text-[Npx], and JSX inline fontSize: N / "Npx".
// Excludes var(--token, Npx) fallbacks and phone anti-zoom max(Npx, ...rem).
const FONT_SIZE_DECL_PATTERN = /(?<![a-zA-Z0-9-])font-size\s*:\s*([^;}\n]+)/g;
const FONT_SHORTHAND_DECL_PATTERN = /(?<![a-zA-Z0-9-])font\s*:\s*([^;}\n]+)/g;
const TAILWIND_FIXED_TYPE_PATTERN = /\btext-\[\d+(?:\.\d+)?px\]/;
const JSX_FIXED_FONT_SIZE_PATTERN =
  /\bfontSize\s*:\s*(?:\d+(?:\.\d+)?(?=\s*(?:[,}\n]|$))|["']\d+(?:\.\d+)?px["'])/;
const PX_UNIT_PATTERN = /\b\d+(?:\.\d+)?px\b/;
const SCALING_MAX_MIN_PATTERN =
  /max\(\s*(?:\d+(?:\.\d+)?px\s*,\s*[^)]*(?:\d(?:\.\d+)?(?:rem|em|vw|vh)\b|var\()|[^)]*(?:\d(?:\.\d+)?(?:rem|em|vw|vh)\b|var\()[^)]*,\s*\d+(?:\.\d+)?px)\s*\)/;

// ---------------------------------------------------------------------------
// Tailwind ratchet (css-consolidation-plan.md). Counts Tailwind-shaped
// utility classes per file across src/ and compares against the committed
// baseline. A file may only go DOWN; new files must be zero. Regenerate the
// baseline after migrating a file: node scripts/check-ui-styles.mjs --update-baseline
// ---------------------------------------------------------------------------
const TAILWIND_UTILITY_PATTERN = new RegExp(
  [
    String.raw`(?:^|[\s"'\`])(?:`,
    [
      // Lookahead requires a utility token after the final colon — a bare
      // variant word followed by whitespace is a JS object key ("active:
      // true"), not a tailwind class.
      String.raw`(?:hover|focus|active|disabled|group-hover|focus-within|focus-visible|first|last|odd|even|sm|md|lg|xl|2xl|dark)(?::[a-z-]+)*:(?=\S)`,
      String.raw`(?:bg|text|border|ring|fill|stroke|shadow|from|via|to|divide|outline|decoration|accent|caret|placeholder)-[a-z0-9[]`,
      String.raw`(?:p|px|py|pt|pr|pb|pl|m|mx|my|mt|mr|mb|ml|gap|gap-x|gap-y|space-x|space-y)-(?:\d|\[|px)`,
      String.raw`(?:w|h|size|min-w|min-h|max-w|max-h|basis|inset|top|right|bottom|left|z|leading|tracking|indent)-(?:\d|\[|px|full|auto|screen|fit|min|max)`,
      String.raw`(?:flex|grid|inline-flex|inline-grid|block|inline-block|contents)(?:$|[\s"'\`])`,
      String.raw`(?:items|justify|content|self|place)-[a-z]`,
      String.raw`(?:flex|grid)-(?:row|col|wrap|nowrap|1|auto|none|initial)`,
      String.raw`(?:col|row)-(?:span|start|end)-`,
      String.raw`rounded(?:-[a-z0-9[]|$|[\s"'\`])`,
      String.raw`font-(?:thin|light|normal|medium|semibold|bold|black|mono|sans|serif)`,
      String.raw`text-(?:xs|sm|base|lg|xl|2xl|left|right|center)`,
      String.raw`(?:absolute|relative|fixed|sticky|static)(?:$|[\s"'\`])`,
      String.raw`(?:overflow|overscroll)(?:-[xy])?-[a-z]`,
      String.raw`(?:truncate|sr-only|pointer-events-none|pointer-events-auto|select-none|shrink-0|shrink|grow|uppercase|lowercase|capitalize|italic|underline|line-through|antialiased|invisible|backdrop-blur|whitespace-nowrap|whitespace-pre-wrap|break-words|break-all|tabular-nums|cursor-pointer|cursor-default|transition|duration-\d+|ease-[a-z[]|animate-[a-z[]|opacity-\d+)`,
    ].join("|"),
    String.raw`)`,
  ].join(""),
  "g",
);

export function isTestFile(relativeFile) {
  return (
    /\.(?:test|spec)\.[cm]?[tj]sx?$/.test(relativeFile) ||
    /(?:^|\/)__tests__\//.test(relativeFile)
  );
}

/**
 * Remove balanced `var(...)` calls so CSS token fallbacks like
 * `var(--lens-text-sm, 12px)` do not false-trigger fixed-size px typography.
 */
function stripVarCalls(text) {
  let out = "";
  let index = 0;
  while (index < text.length) {
    const start = text.indexOf("var(", index);
    if (start === -1) {
      out += text.slice(index);
      break;
    }
    out += text.slice(index, start);
    let depth = 0;
    let cursor = start + 3;
    while (cursor < text.length) {
      const ch = text[cursor];
      if (ch === "(") depth += 1;
      else if (ch === ")") {
        depth -= 1;
        if (depth === 0) {
          cursor += 1;
          break;
        }
      }
      cursor += 1;
    }
    out += "var()";
    index = cursor;
  }
  return out;
}

function stripInlineComments(line, isCss) {
  let cleaned = line.replace(/\/\*.*?\*\//g, "");
  if (!isCss) {
    cleaned = cleaned.replace(/(^|\s)\/\/.*$/, "$1");
  }
  return cleaned;
}

export function hasFixedSizeTypography(line, extension) {
  const isCss = extension === ".css";
  const cleaned = stripInlineComments(line, isCss);
  if (!cleaned.trim()) return false;

  if (TAILWIND_FIXED_TYPE_PATTERN.test(cleaned)) return true;

  if (!isCss && JSX_FIXED_FONT_SIZE_PATTERN.test(cleaned)) return true;

  FONT_SIZE_DECL_PATTERN.lastIndex = 0;
  for (const match of cleaned.matchAll(FONT_SIZE_DECL_PATTERN)) {
    const value = stripVarCalls(match[1]).trim();
    if (!PX_UNIT_PATTERN.test(value)) continue;
    if (SCALING_MAX_MIN_PATTERN.test(value)) continue;
    return true;
  }

  FONT_SHORTHAND_DECL_PATTERN.lastIndex = 0;
  for (const match of cleaned.matchAll(FONT_SHORTHAND_DECL_PATTERN)) {
    const value = stripVarCalls(match[1]).trim();
    if (PX_UNIT_PATTERN.test(value)) return true;
  }

  return false;
}

function discoverPluginUiRoots(repoRoot) {
  const pluginsDir = join(repoRoot, "plugins");
  if (!existsSync(pluginsDir)) return [];
  const discovered = [];
  for (const entry of readdirSync(pluginsDir)) {
    const uiDir = join(pluginsDir, entry, "ui");
    if (existsSync(uiDir) && statSync(uiDir).isDirectory()) {
      discovered.push(normalize(relative(repoRoot, uiDir)));
    }
  }
  return discovered.sort();
}

export function runStyleAudit(repoRoot = process.cwd(), options = {}) {
  const { updateBaseline = false } = options;
  const registryPath = join(
    repoRoot,
    "src",
    "ui",
    "design",
    "tokens",
    "designTokenRegistry.json",
  );
  const designTokenRegistry = JSON.parse(readFileSync(registryPath, "utf8"));

  const configuredAuditRoots = designTokenRegistry.auditRoots;
  const foundationRoots = designTokenRegistry.foundationRoots;
  const legacySemanticAliasRoots = designTokenRegistry.legacySemanticAliasRoots;
  const legacySemanticAliases = designTokenRegistry.legacySemanticAliases;
  const styleAllowNote = designTokenRegistry.literalStyleAllowNote;
  const registeredTokens = new Map(
    designTokenRegistry.tokens.map((token) => [token.name, token]),
  );

  // Guard negative lookbehind + CSS pseudo-classes so BEM modifiers like
  // `.sl-ro-action--primary:hover` do not false-match `--primary:`.
  const legacySemanticAliasPattern = new RegExp(
    `(?:var\\(--(?:${legacySemanticAliases.join("|")})\\)|["']--(?:${legacySemanticAliases.join("|")})["']\\s*:|(?<![a-zA-Z0-9_-])--(?:${legacySemanticAliases.join("|")})\\s*:(?!hover|focus|active|disabled|checked|not\\(|is\\(|where\\(|before|after|first-|last-|nth-))`,
  );

  const productionFindings = [];
  const testFindings = [];

  const recordFinding = (file, category, message, line = null) => {
    const entry = {
      scope: isTestFile(file) ? "test" : "production",
      category,
      file,
      line,
      message,
    };
    if (entry.scope === "test") testFindings.push(entry);
    else productionFindings.push(entry);
  };

  // 1. Ensure every plugins/*/ui directory on disk is covered by auditRoots.
  const discoveredPluginUiRoots = discoverPluginUiRoots(repoRoot);
  const effectiveAuditRoots = Array.from(
    new Set([...configuredAuditRoots, ...discoveredPluginUiRoots]),
  );
  for (const pluginUiRoot of discoveredPluginUiRoots) {
    if (!configuredAuditRoots.includes(pluginUiRoot)) {
      recordFinding(
        "src/ui/design/tokens/designTokenRegistry.json",
        "plugin-audit-coverage",
        `src/ui/design/tokens/designTokenRegistry.json missing plugin UI audit root: ${pluginUiRoot}`,
      );
    }
  }

  // 2. Literal style patterns & fixed-size px typography across all audit roots.
  for (const root of effectiveAuditRoots) {
    const fullRoot = join(repoRoot, root);
    if (!existsSync(fullRoot)) continue;
    for (const file of walk(fullRoot)) {
      const relativeFile = normalize(relative(repoRoot, file));
      if (isInsideAny(relativeFile, [...foundationRoots, "src/ui/design/tokens/tokenRegistry.ts"])) continue;
      const ext = extensionOf(relativeFile);
      const lines = readFileSync(file, "utf8").split(/\r?\n/);
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index];
        const previous = lines[index - 1] ?? "";
        if (line.includes(styleAllowNote) || previous.includes(styleAllowNote)) {
          continue;
        }
        for (const { label, pattern } of LITERAL_STYLE_PATTERNS) {
          if (!pattern.test(line)) continue;
          recordFinding(
            relativeFile,
            label,
            `${relativeFile}:${index + 1} ${label}: ${line.trim()}`,
            index + 1,
          );
        }
        if (hasFixedSizeTypography(line, ext)) {
          recordFinding(
            relativeFile,
            "fixed-size typography",
            `${relativeFile}:${index + 1} fixed-size typography: ${line.trim()}`,
            index + 1,
          );
        }
      }
    }
  }

  // 3. Legacy semantic aliases across configured roots (and discovered plugin UIs).
  const effectiveLegacyRoots = Array.from(
    new Set([...legacySemanticAliasRoots, ...discoveredPluginUiRoots]),
  );
  for (const root of effectiveLegacyRoots) {
    const fullRoot = join(repoRoot, root);
    if (!existsSync(fullRoot)) continue;
    for (const file of walk(fullRoot)) {
      const relativeFile = normalize(relative(repoRoot, file));
      const lines = readFileSync(file, "utf8").split(/\r?\n/);
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index];
        const previous = lines[index - 1] ?? "";
        if (line.includes(styleAllowNote) || previous.includes(styleAllowNote)) {
          continue;
        }
        if (!legacySemanticAliasPattern.test(line)) continue;
        recordFinding(
          relativeFile,
          "legacy semantic alias",
          `${relativeFile}:${index + 1} legacy semantic alias: ${line.trim()}`,
          index + 1,
        );
      }
    }
  }

  // 4. Collect actual non-test CSS/runtime token definitions & verify all token
  // references across every audit root (src + every plugin UI).
  const cssDefinitionsByToken = new Map();
  const runtimeWritesByToken = new Map();

  for (const root of effectiveAuditRoots) {
    const fullRoot = join(repoRoot, root);
    if (!existsSync(fullRoot)) continue;
    for (const file of walk(fullRoot)) {
      const relativeFile = normalize(relative(repoRoot, file));
      if (relativeFile === "src/ui/design/tokens/designTokenRegistry.ts") continue;
      const source = readFileSync(file, "utf8");
      const ext = extensionOf(relativeFile);

      // Unregistered design tokens across src AND every plugin UI.
      const seenUnregistered = new Set();
      for (const token of source.matchAll(REGISTERED_TOKEN_PATTERN)) {
        const name = token[1];
        if (!registeredTokens.has(name) && !seenUnregistered.has(name)) {
          seenUnregistered.add(name);
          recordFinding(
            relativeFile,
            "unregistered design token",
            `${relativeFile} unregistered design token: ${name}`,
          );
        }
      }

      if (isTestFile(relativeFile)) continue;

      if (ext === ".css") {
        for (const match of source.matchAll(TOKEN_DEFINITION_PATTERN)) {
          const name = match[1];
          if (!cssDefinitionsByToken.has(name)) cssDefinitionsByToken.set(name, new Set());
          cssDefinitionsByToken.get(name).add(relativeFile);
        }
      } else {
        for (const match of source.matchAll(TOKEN_WRITE_PATTERN)) {
          const name = match[1] || match[2] || match[3];
          if (!name) continue;
          if (!runtimeWritesByToken.has(name)) runtimeWritesByToken.set(name, new Set());
          runtimeWritesByToken.get(name).add(relativeFile);
        }
      }
    }
  }

  // 5. Foundation roots ownership check.
  for (const root of foundationRoots) {
    const fullRoot = join(repoRoot, root);
    if (!existsSync(fullRoot)) continue;
    for (const file of walk(fullRoot)) {
      const relativeFile = normalize(relative(repoRoot, file));
      const source = readFileSync(file, "utf8");
      for (const match of source.matchAll(TOKEN_DEFINITION_PATTERN)) {
        const token = registeredTokens.get(match[1]);
        if (!token) {
          recordFinding(
            relativeFile,
            "unregistered foundation token",
            `${relativeFile} unregistered foundation token: ${match[1]}`,
          );
          continue;
        }
        if (
          token.source !== "foundation" &&
          token.source !== "foundation-and-runtime" &&
          token.source !== "alias"
        ) {
          recordFinding(
            relativeFile,
            "foundation token ownership",
            `${relativeFile} token ${match[1]} is not foundation-owned`,
          );
        }
      }
    }
  }

  // 6. Appearance runtime writer check.
  const appearancePath = join(repoRoot, "src", "lib", "appearance.ts");
  if (existsSync(appearancePath)) {
    const appearanceSource = readFileSync(appearancePath, "utf8");
    for (const match of appearanceSource.matchAll(TOKEN_WRITE_PATTERN)) {
      const name = match[1] || match[2] || match[3];
      if (!name) continue;
      const token = registeredTokens.get(name);
      if (!token) {
        recordFinding(
          "src/lib/appearance.ts",
          "unregistered runtime token",
          `src/lib/appearance.ts unregistered runtime token: ${name}`,
        );
        continue;
      }
      if (!token.runtimeWriter) {
        recordFinding(
          "src/lib/appearance.ts",
          "missing runtimeWriter binding",
          `src/lib/appearance.ts token ${name} lacks runtimeWriter binding`,
        );
      }
    }
  }

  // 7. Missing token definition source check:
  // Every registered token must resolve to an actual non-test CSS definition
  // or runtime writer, and every claimed foundationFiles entry must exist,
  // be non-test, and actually define that token.
  const tokensMissingSource = new Set();
  for (const token of designTokenRegistry.tokens) {
    const claimedFiles = token.foundationFiles ?? [];
    const actualCssFiles = cssDefinitionsByToken.get(token.name) ?? new Set();
    const actualRuntimeFiles = runtimeWritesByToken.get(token.name) ?? new Set();
    let hasValidClaimedSource = false;

    for (const claimed of claimedFiles) {
      if (isTestFile(claimed)) {
        recordFinding(
          "src/ui/design/tokens/designTokenRegistry.json",
          "missing token source",
          `src/ui/design/tokens/designTokenRegistry.json token ${token.name} claims test file as source: ${claimed}`,
        );
        continue;
      }
      const fullClaimed = join(repoRoot, claimed);
      if (!existsSync(fullClaimed)) {
        recordFinding(
          "src/ui/design/tokens/designTokenRegistry.json",
          "missing token source",
          `src/ui/design/tokens/designTokenRegistry.json token ${token.name} claims missing file: ${claimed}`,
        );
        continue;
      }
      if (actualCssFiles.has(claimed) || actualRuntimeFiles.has(claimed)) {
        hasValidClaimedSource = true;
      } else {
        recordFinding(
          "src/ui/design/tokens/designTokenRegistry.json",
          "missing token source",
          `src/ui/design/tokens/designTokenRegistry.json token ${token.name} is not defined in claimed source: ${claimed}`,
        );
      }
    }

    const hasAnyProductionDefinition =
      hasValidClaimedSource ||
      actualCssFiles.size > 0 ||
      actualRuntimeFiles.size > 0 ||
      Boolean(token.runtimeWriter);

    if (!hasAnyProductionDefinition) {
      tokensMissingSource.add(token.name);
      recordFinding(
        "src/ui/design/tokens/designTokenRegistry.json",
        "missing token source",
        `src/ui/design/tokens/designTokenRegistry.json missing token source: ${token.name} (registered as ${token.source} with no CSS or runtime definition)`,
      );
    }
  }

  // Also flag production consumers reading any registered token that lacks a
  // real definition source (e.g. style silent fallback bugs).
  if (tokensMissingSource.size > 0) {
    for (const root of effectiveAuditRoots) {
      const fullRoot = join(repoRoot, root);
      if (!existsSync(fullRoot)) continue;
      for (const file of walk(fullRoot)) {
        const relativeFile = normalize(relative(repoRoot, file));
        if (isTestFile(relativeFile)) continue;
        const lines = readFileSync(file, "utf8").split(/\r?\n/);
        for (let index = 0; index < lines.length; index += 1) {
          const line = lines[index];
          for (const match of line.matchAll(TOKEN_VAR_READ_PATTERN)) {
            const name = match[1];
            if (!tokensMissingSource.has(name)) continue;
            recordFinding(
              relativeFile,
              "undefined token read",
              `${relativeFile}:${index + 1} undefined token read: ${name} (no definition source)`,
              index + 1,
            );
          }
        }
      }
    }
  }

  // 8. Tailwind ratchet across src/**/*.tsx.
  const baselinePath = join(repoRoot, "scripts", "style-baseline.json");
  const ratchetCounts = {};
  const srcDir = join(repoRoot, "src");
  if (existsSync(srcDir)) {
    for (const file of walk(srcDir)) {
      const relativeFile = normalize(relative(repoRoot, file));
      if (!relativeFile.endsWith(".tsx")) continue;
      const count = countTailwindUtilities(readFileSync(file, "utf8"));
      if (count > 0) ratchetCounts[relativeFile] = count;
    }
  }

  if (updateBaseline) {
    writeFileSync(
      baselinePath,
      `${JSON.stringify(ratchetCounts, Object.keys(ratchetCounts).sort(), 2)}\n`,
    );
  } else if (existsSync(baselinePath)) {
    const baseline = JSON.parse(readFileSync(baselinePath, "utf8"));
    for (const [file, count] of Object.entries(ratchetCounts)) {
      const allowed = baseline[file] ?? 0;
      if (count > allowed) {
        recordFinding(
          file,
          "tailwind ratchet",
          `${file} tailwind ratchet: ${count} utilities (baseline ${allowed}). Use tokens/.lens-*/.u-* classes instead; migrating a file down? run --update-baseline.`,
        );
      }
    }
  }

  // 9. Internal-ID ratchet across src/ and plugins/*/ui/ (never show raw IDs in UI).
  const internalIdAudit = runInternalIdAudit(repoRoot);
  for (const finding of internalIdAudit.findings) {
    productionFindings.push(finding);
  }

  return {
    ok: productionFindings.length === 0,
    auditedRoots: effectiveAuditRoots,
    productionFindings,
    testFindings,
    ratchetSummary: {
      files: Object.keys(ratchetCounts).length,
      utilities: Object.values(ratchetCounts).reduce((a, b) => a + b, 0),
    },
    internalIdSummary: internalIdAudit.summary,
  };
}

function countTailwindUtilities(content) {
  const matches = content.match(TAILWIND_UTILITY_PATTERN);
  return matches ? matches.length : 0;
}

function* walk(path) {
  for (const entry of readdirSync(path)) {
    const fullPath = join(path, entry);
    const stat = statSync(fullPath);
    if (stat.isDirectory()) {
      yield* walk(fullPath);
      continue;
    }
    if (SOURCE_EXTENSIONS.has(extensionOf(entry))) yield fullPath;
  }
}

function extensionOf(file) {
  if (file.endsWith(".tsx")) return ".tsx";
  if (file.endsWith(".ts")) return ".ts";
  if (file.endsWith(".css")) return ".css";
  return "";
}

function isInsideAny(path, roots) {
  return roots.some((root) => path === root || path.startsWith(`${root}/`));
}

function normalize(path) {
  return path.split("\\").join("/");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const updateBaseline = process.argv.includes("--update-baseline");
  const jsonOutput = process.argv.includes("--json");
  const strictTests = process.argv.includes("--strict-tests");
  const rootFlagIdx = process.argv.indexOf("--root");
  const root =
    rootFlagIdx >= 0 && process.argv[rootFlagIdx + 1]
      ? resolve(process.argv[rootFlagIdx + 1])
      : process.cwd();

  const result = runStyleAudit(root, { updateBaseline });
  // The list of tokens: what is written from it is fresh, and every name that is read is set.
  if (root === process.cwd()) {
    const { tokenFindings } = await import("./write-tokens.mjs");
    for (const message of tokenFindings()) result.productionFindings.push({ scope: "production", category: "token list", file: message.split(":")[0], line: null, message });
  }
  const failed =
    result.productionFindings.length > 0 ||
    (strictTests && result.testFindings.length > 0);

  if (jsonOutput) {
    console.log(JSON.stringify({ ...result, ok: !failed }, null, 2));
    process.exit(failed ? 1 : 0);
  }

  if (updateBaseline) {
    console.log(
      `Ratchet baseline updated: ${result.ratchetSummary.files} files, ${result.ratchetSummary.utilities} utilities.`,
    );
  }

  if (result.productionFindings.length > 0) {
    console.error(
      `UI style audit — production findings (${result.productionFindings.length}):`,
    );
    for (const finding of result.productionFindings) {
      console.error(`- ${finding.message}`);
    }
  }

  if (result.testFindings.length > 0) {
    const log = strictTests ? console.error : console.warn;
    log(
      `\nUI style audit — test findings (${result.testFindings.length}, reported separately from production):`,
    );
    for (const finding of result.testFindings) {
      log(`- ${finding.message}`);
    }
  }

  if (failed) {
    console.error(
      `\nSummary: ${result.productionFindings.length} production finding(s), ${result.testFindings.length} test finding(s) across ${result.auditedRoots.length} audited roots (${result.auditedRoots.join(", ")}).`,
    );
    console.error(
      "Move values to src/ui/design/foundations or add a one-line lens-style-allow note for a true localized override.",
    );
    process.exit(1);
  }

  console.log(
    `UI style audit passed (0 production findings, ${result.testFindings.length} test finding(s) across ${result.auditedRoots.length} audited roots).`,
  );
}
