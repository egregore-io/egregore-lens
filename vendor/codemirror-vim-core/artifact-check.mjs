#!/usr/bin/env node
// Checks a built Lens app (a Vite dist folder) for the vim rules:
//   node vendor/codemirror-vim-core/artifact-check.mjs <dist> release
//     no file may contain vim (adapter or core code): no chunk, import or preload;
//   node vendor/codemirror-vim-core/artifact-check.mjs <dist> preview
//     exactly one lazily loaded chunk holds the patched core, outside the
//     initial graph (not in index.html, not statically imported by the entry),
//     with no system clipboard call.
// Exit 0 and a summary when the rule holds; exit 4 with the reason otherwise.
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import process from "node:process";

const [dist, expectKind] = process.argv.slice(2);
if (!dist || !["release", "preview"].includes(expectKind)) {
  console.error("usage: artifact-check.mjs <dist> release|preview");
  process.exit(4);
}
const fail = (message) => {
  console.error(`artifact: ${message}`);
  process.exit(4);
};
const files = [];
const walk = (dir) => {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full);
    else files.push(full);
  }
};
walk(dist);
const rel = (file) => path.relative(dist, file).split(path.sep).join("/");
const text = (file) => readFileSync(file, "utf8");
const PATCHED = "Lens does not use the system clipboard in Vim";
const VIM_MARKERS = [PATCHED, "initVim", "@replit/codemirror-vim", "codemirror-vim-core", "Register already defined"];
const js = files.filter((file) => file.endsWith(".js") || file.endsWith(".mjs"));
const withVim = js.filter((file) => VIM_MARKERS.some((marker) => text(file).includes(marker)));
const html = path.join(dist, "index.html");
const indexHtml = text(html);

if (expectKind === "release") {
  const anyFile = files.filter((file) => !/\.(png|jpe?g|gif|webp|ico|woff2?|ttf|otf|wasm)$/.test(file) && VIM_MARKERS.some((marker) => text(file).includes(marker)));
  if (anyFile.length) fail(`release output contains vim: ${anyFile.map(rel).join(", ")}`);
  console.log(`artifact: release OK: ${js.length} JS files, none with vim; index.html has no vim script or preload`);
  process.exit(0);
}

const patched = js.filter((file) => text(file).includes(PATCHED));
if (patched.length !== 1) fail(`expected exactly one chunk with the patched core, found ${patched.length}: ${patched.map(rel).join(", ")}`);
const vimChunk = rel(patched[0]);
if (withVim.length !== 1 || rel(withVim[0]) !== vimChunk) fail(`vim code outside the lazy chunk: ${withVim.map(rel).join(", ")}`);
if (text(patched[0]).includes("navigator.clipboard")) fail(`the vim chunk calls the system clipboard: ${vimChunk}`);
const base = path.basename(vimChunk);
if (indexHtml.includes(base)) fail(`index.html references the vim chunk (script or preload): ${base}`);
const entries = [...indexHtml.matchAll(/<script[^>]+type="module"[^>]+src="([^"]+)"/g)].map((m) => m[1].replace(/^\.?\//, ""));
if (!entries.length) fail("no module entry script in index.html");
for (const entry of entries) {
  const code = text(path.join(dist, entry));
  const staticImports = [...code.matchAll(/(?:^|[;\n])\s*import\s*(?:[^"'()]*?from\s*)?["']([^"']+)["']/g)].map((m) => m[1]);
  if (staticImports.some((spec) => spec.endsWith(base))) fail(`the entry ${entry} statically imports the vim chunk`);
  if (!code.includes(base)) console.log(`artifact: note: entry ${entry} does not name the vim chunk directly (reached through a shared lazy chunk)`);
}
console.log(`artifact: preview OK: the patched core is only in the lazy chunk ${vimChunk}; not in index.html, not statically imported by ${entries.join(", ")}; no system clipboard call`);
