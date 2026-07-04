import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = process.cwd();
const SOURCE_EXTENSIONS = new Set([".css", ".ts", ".tsx"]);
const TOKEN_REGISTRY_PATH = join(
  ROOT,
  "src",
  "ui",
  "design",
  "tokens",
  "designTokenRegistry.json",
);
const designTokenRegistry = JSON.parse(readFileSync(TOKEN_REGISTRY_PATH, "utf8"));

const auditedRoots = designTokenRegistry.auditRoots;
const foundationRoots = designTokenRegistry.foundationRoots;
const legacySemanticAliasRoots = designTokenRegistry.legacySemanticAliasRoots;
const legacySemanticAliases = designTokenRegistry.legacySemanticAliases;
const styleAllowNote = designTokenRegistry.literalStyleAllowNote;
const registeredTokens = new Map(
  designTokenRegistry.tokens.map((token) => [token.name, token]),
);
const legacySemanticAliasPattern = new RegExp(
  `(?:var\\(--(?:${legacySemanticAliases.join("|")})\\)|["']--(?:${legacySemanticAliases.join("|")})["']\\s*:|--(?:${legacySemanticAliases.join("|")})\\s*:)`,
);
const designTokenName =
  String.raw`--(?:lens|app|font)-[a-zA-Z0-9-]*[a-zA-Z0-9]|--default-(?:font-family|mono-font-family)`;
const registeredTokenPattern = new RegExp(`(${designTokenName})`, "g");
const tokenDefinitionPattern = new RegExp(`(${designTokenName})\\s*:`, "g");
const tokenWritePattern = new RegExp(`["'](${designTokenName})["']\\s*:`, "g");

const literalStylePatterns = [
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

const failures = [];

for (const root of auditedRoots) {
  for (const file of walk(join(ROOT, root))) {
    const relativeFile = normalize(relative(ROOT, file));
    if (isInsideAny(relativeFile, foundationRoots)) continue;
    const lines = readFileSync(file, "utf8").split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      const previous = lines[index - 1] ?? "";
      if (line.includes(styleAllowNote) || previous.includes(styleAllowNote)) {
        continue;
      }
      for (const { label, pattern } of literalStylePatterns) {
        if (!pattern.test(line)) continue;
        failures.push(`${relativeFile}:${index + 1} ${label}: ${line.trim()}`);
      }
    }
  }
}

for (const root of legacySemanticAliasRoots) {
  for (const file of walk(join(ROOT, root))) {
    const relativeFile = normalize(relative(ROOT, file));
    const lines = readFileSync(file, "utf8").split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      const previous = lines[index - 1] ?? "";
      if (line.includes(styleAllowNote) || previous.includes(styleAllowNote)) {
        continue;
      }
      if (!legacySemanticAliasPattern.test(line)) continue;
      failures.push(`${relativeFile}:${index + 1} legacy semantic alias: ${line.trim()}`);
    }
  }
}

for (const file of walk(join(ROOT, "src"))) {
  const relativeFile = normalize(relative(ROOT, file));
  if (relativeFile === "ui/design/tokens/designTokenRegistry.ts") continue;
  const source = readFileSync(file, "utf8");
  for (const token of source.matchAll(registeredTokenPattern)) {
    if (!registeredTokens.has(token[1])) {
      failures.push(`${relativeFile} unregistered design token: ${token[1]}`);
    }
  }
}

for (const root of foundationRoots) {
  for (const file of walk(join(ROOT, root))) {
    const relativeFile = normalize(relative(ROOT, file));
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(tokenDefinitionPattern)) {
      const token = registeredTokens.get(match[1]);
      if (!token) {
        failures.push(`${relativeFile} unregistered foundation token: ${match[1]}`);
        continue;
      }
      if (
        token.source !== "foundation" &&
        token.source !== "foundation-and-runtime" &&
        token.source !== "alias"
      ) {
        failures.push(`${relativeFile} token ${match[1]} is not foundation-owned`);
      }
    }
  }
}

const appearanceSource = readFileSync(join(ROOT, "src", "lib", "appearance.ts"), "utf8");
for (const match of appearanceSource.matchAll(tokenWritePattern)) {
  const token = registeredTokens.get(match[1]);
  if (!token) {
    failures.push(`src/lib/appearance.ts unregistered runtime token: ${match[1]}`);
    continue;
  }
  if (!token.runtimeWriter) {
    failures.push(`src/lib/appearance.ts token ${match[1]} lacks runtimeWriter binding`);
  }
}

// ---------------------------------------------------------------------------
// Tailwind ratchet (css-consolidation-plan.md). Counts Tailwind-shaped
// utility classes per file across src/ and compares against the committed
// baseline. A file may only go DOWN; new files must be zero. Regenerate the
// baseline after migrating a file: node scripts/check-ui-styles.mjs --update-baseline
// ---------------------------------------------------------------------------

const BASELINE_PATH = join(ROOT, "scripts", "style-baseline.json");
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

function countTailwindUtilities(content) {
  // Strings + template literals are where classes live; scanning the whole
  // file over-counts a little but stays MONOTONICALLY comparable, which is
  // all a ratchet needs.
  const matches = content.match(TAILWIND_UTILITY_PATTERN);
  return matches ? matches.length : 0;
}

const ratchetCounts = {};
for (const file of walk(join(ROOT, "src"))) {
  const relativeFile = normalize(relative(ROOT, file));
  if (!relativeFile.endsWith(".tsx")) continue;
  const count = countTailwindUtilities(readFileSync(file, "utf8"));
  if (count > 0) ratchetCounts[relativeFile] = count;
}

if (process.argv.includes("--update-baseline")) {
  writeFileSync(
    BASELINE_PATH,
    `${JSON.stringify(ratchetCounts, Object.keys(ratchetCounts).sort(), 2)}
`,
  );
  console.log(
    `Ratchet baseline updated: ${Object.keys(ratchetCounts).length} files, ${Object.values(ratchetCounts).reduce((a, b) => a + b, 0)} utilities.`,
  );
} else if (existsSync(BASELINE_PATH)) {
  const baseline = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
  for (const [file, count] of Object.entries(ratchetCounts)) {
    const allowed = baseline[file] ?? 0;
    if (count > allowed) {
      failures.push(
        `${file} tailwind ratchet: ${count} utilities (baseline ${allowed}). Use tokens/.lens-*/.u-* classes instead; migrating a file down? run --update-baseline.`,
      );
    }
  }
}

if (failures.length > 0) {
  console.error("UI style audit failed:");
  for (const failure of failures) console.error(`- ${failure}`);
  console.error(
    "\nMove values to src/ui/design/foundations or add a one-line lens-style-allow note for a true localized override.",
  );
  process.exit(1);
}

console.log("UI style audit passed.");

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
