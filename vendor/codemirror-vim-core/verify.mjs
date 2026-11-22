#!/usr/bin/env node
// Portable check (Node only; Linux, macOS and Windows) that an installed tree
// uses exactly the Lens-patched vim core:
//   node vendor/codemirror-vim-core/verify.mjs [project-root]
// Fails (exit 4) unless the lockfile pins the built tarball, the tree is an npm
// install, the real @replit/codemirror-vim adapter resolves the core to the
// patched vim.js, there is one copy each of the core, @codemirror/state and
// @codemirror/view, and the added core package declares no install scripts.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const V = path.dirname(fileURLToPath(import.meta.url));
const P = path.resolve(process.argv[2] ?? path.join(V, "..", ".."));
const fail = (message) => {
  console.error(`verify: ${message}`);
  process.exit(4);
};
const json = (file) => JSON.parse(readFileSync(file, "utf8"));
const sha256 = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
const prov = json(path.join(V, "provenance.json"));
const nm = path.join(P, "node_modules");

const lockFile = path.join(P, "package-lock.json");
if (!existsSync(lockFile)) fail("no package-lock.json; install with npm ci");
const entry = json(lockFile).packages?.["node_modules/@replit/codemirror-vim-core"];
if (!entry || entry.integrity !== prov.output.integrity) fail("package-lock.json does not pin the built, patched core tarball");
if (existsSync(path.join(nm, ".pnpm")) || existsSync(path.join(nm, ".modules.yaml")) || existsSync(path.join(nm, ".yarn-state.yml"))) {
  fail("node_modules was not installed by npm; the supported install is npm ci");
}

const adapterManifest = path.join(nm, "@replit", "codemirror-vim", "package.json");
if (!existsSync(adapterManifest)) fail("@replit/codemirror-vim is not installed");
let resolved;
try {
  resolved = createRequire(realpathSync(adapterManifest)).resolve("@replit/codemirror-vim-core");
} catch (error) {
  fail(`the adapter cannot resolve its core: ${error.message}`);
}
const coreSha = sha256(resolved);
if (coreSha === prov.upstream.vimJsSha256) fail(`the adapter resolves the STOCK core: ${resolved}`);
if (coreSha !== prov.output.vimJsSha256) fail(`the adapter resolves an unknown core: ${resolved} (${coreSha})`);

const counts = { "@replit/codemirror-vim-core": 0, "@codemirror/state": 0, "@codemirror/view": 0 };
const walk = (dir) => {
  if (!existsSync(dir)) return;
  for (const entryName of readdirSync(dir, { withFileTypes: true })) {
    if (entryName.name.startsWith(".")) continue;
    const full = path.join(dir, entryName.name);
    if (entryName.name.startsWith("@")) {
      for (const scoped of readdirSync(full, { withFileTypes: true })) visit(path.join(full, scoped.name));
    } else {
      visit(full);
    }
  }
};
const visit = (pkgDir) => {
  const manifest = path.join(pkgDir, "package.json");
  if (existsSync(manifest)) {
    const name = json(manifest).name;
    if (name in counts) counts[name] += 1;
  }
  walk(path.join(pkgDir, "node_modules"));
};
walk(nm);
for (const [name, count] of Object.entries(counts)) if (count !== 1) fail(`${count} copies of ${name}`);

const scripts = json(path.join(path.dirname(resolved), "package.json")).scripts ?? {};
for (const hook of ["preinstall", "install", "postinstall", "prepare"]) {
  if (scripts[hook]) fail(`the core package declares an install script: ${hook}`);
}
console.log(`verify: OK, patched core ${coreSha} at ${resolved}`);
