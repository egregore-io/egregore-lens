// Writes the foundation's token blocks and designTokenRegistry.json from tokenRegistry.ts.
//   npm run tokens         write them
//   npm run check:tokens   fail if they are stale, or if a name is read that nobody sets
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { LOCAL_TOKENS, TOKENS } from "../src/ui/design/tokens/tokenRegistry.ts";
import { MIXED, WHOLE } from "../src/lib/theme/mixed.ts";

const FOUNDATIONS = "src/ui/design/foundations", REGISTRY = "src/ui/design/tokens/designTokenRegistry.json", LIST = "src/ui/design/tokens/tokenRegistry.ts";
const OPEN = "/* Written from tokenRegistry.ts by `npm run tokens`. Change it there. */", CLOSE = "/* End of what is written. */";
const LOOKS = [["base", ":root"], ["matte", ':root[data-surface="matte"]'], ["light", ':root[data-theme="light"]'], ["lightMatte", ':root[data-theme="light"][data-surface="matte"]'], ["compact", ':root[data-density="compact"]']];
const worth = (token, look) => typeof token.is === "string" ? (look === "base" ? token.is : undefined) : token.is[look];
const all = Object.entries(TOKENS).flatMap(([file, tokens]) => tokens.map((token) => ({ ...token, file })));
const refs = (text) => [...new Set([...text.matchAll(/var\(\s*(--[a-z0-9-]+)/g)].map((match) => match[1]))];

function block(file) {
  const tokens = TOKENS[file], lines = [OPEN, "@layer base {"];
  for (const [look, selector] of LOOKS) {
    const set = tokens.filter((token) => worth(token, look) !== undefined);
    if (!set.length) continue;
    if (lines.length > 2) lines.push("");
    lines.push(`  ${selector} {`, ...set.map((token) => `    ${token.name}: ${worth(token, look)};${look === "base" ? ` /* ${token.for} */` : ""}`), "  }");
  }
  lines.push("}");
  const still = tokens.filter((token) => worth(token, "still") !== undefined);
  if (still.length) lines.push("", "@media (prefers-reduced-motion: reduce) {", "  :root {", ...still.map((token) => `    ${token.name}: ${worth(token, "still")};`), "  }", "}");
  return [...lines, CLOSE].join("\n");
}

function stylesheet(file, now) {
  const from = now.indexOf(OPEN), to = now.indexOf(CLOSE);
  if (from < 0 || to < from) throw new Error(`${FOUNDATIONS}/${file}.css has lost the marks around its tokens`);
  return now.slice(0, from) + block(file) + now.slice(to + CLOSE.length);
}

function registry(now) {
  const { tokens: _, ...rest } = JSON.parse(now), appearance = readFileSync("src/lib/appearance.ts", "utf8");
  // The person's own ground, ink and accent, and what Lens mixes from them.
  const mixed = new Set([...Object.values(WHOLE), ...Object.values(MIXED).flat().map(([token]) => token)].map((token) => `--lens-${token}`));
  const entry = (name, kind, file, is) => {
    const written = appearance.includes(`"${name}"`) || mixed.has(name), aliases = is === undefined ? [] : refs(is);
    return { name, kind, source: written ? "foundation-and-runtime" : aliases.length ? "alias" : "foundation", foundationFiles: [file], appearanceKeys: written ? [name.slice(2).replaceAll("-", ".")] : [],
      runtimeWriter: written && { file: "src/lib/appearance.ts", function: "applyAppearanceSettings" }, aliases, consumerScope: "app-wide" };
  };
  return `${JSON.stringify({ ...rest, tokens: [...all.map((token) => entry(token.name, token.kind, `${FOUNDATIONS}/${token.file}.css`, worth(token, "base"))), ...LOCAL_TOKENS.map((token) => entry(token.name, token.kind, token.in))] }, null, 2)}\n`;
}

const written = () => [...Object.keys(TOKENS).map((file) => [`${FOUNDATIONS}/${file}.css`, (now) => stylesheet(file, now)]), [REGISTRY, registry]];

function* sources(dir) {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) { if (entry !== "node_modules" && entry !== "__tests__") yield* sources(path); }
    else if (/\.(css|tsx?)$/.test(entry) && !/\.test\./.test(entry)) yield path;
  }
}

/** Everything that is wrong with the list, or with a place that uses it. */
export function tokenFindings() {
  const found = [], byName = new Map(all.map((token) => [token.name, token])), known = new Set([...byName.keys(), ...LOCAL_TOKENS.map((token) => token.name)]);
  if (known.size !== all.length + LOCAL_TOKENS.length) found.push(`${LIST}: a name stands in it twice`);
  for (const token of all) {
    const broader = byName.get(token.follows);
    if (token.level > 2 && !broader) found.push(`${LIST}: ${token.name} follows no broader token`);
    if (broader && !(broader.level < token.level)) found.push(`${LIST}: ${token.name} follows ${token.follows}, which is not broader`);
    if (token.level > 2 && !/^(surfaces|controls|text|overlays|drawings|window|rail|plate|tabs|button|field|switch|card|row|menu|dialog|notice|peek|chat|messageBox|chip|ticket|board|projects|settings|packs|files|drawing)(\.[a-z][A-Za-z]*)+$/.test(token.place)) found.push(`${LIST}: ${token.name} has no place in the structure`);
    if (token.place && all.some((other) => other !== token && other.place === token.place)) found.push(`${LIST}: ${token.place} stands in it twice`);
    for (const look of [...LOOKS.map(([name]) => name), "still"]) for (const name of refs(worth(token, look) ?? "")) if (!known.has(name)) found.push(`${LIST}: ${token.name} is worked out from ${name}, which is not in the list`);
  }
  for (const [path, make] of written()) { const now = readFileSync(path, "utf8"); if (make(now) !== now) found.push(`${path}: not what the list says. Run npm run tokens`); }
  for (const root of ["src", "plugins"]) for (const path of sources(root)) {
    const text = readFileSync(path, "utf8").replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "));
    for (const read of text.matchAll(/var\(\s*(--(?:lens|font|app)-[a-z0-9-]+)(?![a-z0-9-]*[$`])/g)) if (!known.has(read[1])) found.push(`${path}:${text.slice(0, read.index).split("\n").length}: ${read[1]} is set nowhere`);
  }
  return found;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.chdir(resolve(dirname(fileURLToPath(import.meta.url)), ".."));
  if (!process.argv.includes("--check")) for (const [path, make] of written()) writeFileSync(path, make(readFileSync(path, "utf8")));
const found = tokenFindings(), count = (level) => all.filter((token) => token.level === level).length;
  if (found.length) { console.error(`${found.join("\n")}\n${found.length} faults in the tokens`); process.exit(1); }
  console.log(`Tokens: whole ${count(1)}, basic ${count(2)}, group ${count(3)}, component ${count(4)}, part ${count(5)}, state ${count(6)}, and ${count("measure")} measures. ${LOCAL_TOKENS.length} are set by their own part. Every name that is read is set.`);
}
