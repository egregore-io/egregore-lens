// The one verifier for the Lens-patched vim core, shared by the CLI
// (verify.mjs), the Vite guard (vite/vimCoreGuard.ts) and the tests.
// Node only, so it runs on Linux, macOS and Windows. Every check throws a
// VimCoreVerificationError; only the CLI turns that into an exit code.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const VENDOR_DIR = path.dirname(fileURLToPath(import.meta.url));
export const CORE = "@replit/codemirror-vim-core";
export const ADAPTER = "@replit/codemirror-vim";
export const APPROVED_TARBALL = "vendor/codemirror-vim-core/replit-codemirror-vim-core-0.1.0-lens.tgz";

export class VimCoreVerificationError extends Error {
  constructor(message) {
    super(`vim core: ${message}`);
    this.name = "VimCoreVerificationError";
  }
}
const fail = (message) => {
  throw new VimCoreVerificationError(message);
};
const json = (file) => JSON.parse(readFileSync(file, "utf8"));
const sha256 = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
const sha512Integrity = (file) => `sha512-${createHash("sha512").update(readFileSync(file)).digest("base64")}`;

export function provenance() {
  return json(path.join(VENDOR_DIR, "provenance.json"));
}

/** Throws unless `file` is the approved patched vim.js; returns its sha256. */
export function assertApprovedCoreFile(file, what = "the resolved core") {
  const prov = provenance();
  if (!existsSync(file)) fail(`${what} does not exist: ${file}`);
  const sha = sha256(file);
  if (sha === prov.upstream.vimJsSha256) fail(`${what} is the STOCK core: ${file}`);
  if (sha !== prov.output.vimJsSha256) fail(`${what} is an unapproved core: ${file} (${sha})`);
  return sha;
}

/**
 * Verifies an installed project tree. `projectRoot` must be an explicit
 * absolute path. Returns { corePath, coreSha } for the in-tree core the
 * adapter selects through Node's resolver; Vite's resolver is checked
 * separately (vite/vimCoreGuard.ts).
 */
export function verifyVimCoreInstall(projectRoot) {
  if (typeof projectRoot !== "string" || !path.isAbsolute(projectRoot)) {
    fail("an explicit absolute project root is required");
  }
  const root = realpathSync(projectRoot);
  const prov = provenance();
  const nm = path.join(root, "node_modules");

  // 1. The committed lock pins exactly the local tarball, by integrity.
  const lockFile = path.join(root, "package-lock.json");
  if (!existsSync(lockFile)) fail("no package-lock.json; the supported install is npm ci");
  const lock = json(lockFile).packages ?? {};
  const pinned = lock[`node_modules/${CORE}`];
  if (!pinned) fail("package-lock.json has no entry for the core");
  if (pinned.resolved !== `file:${APPROVED_TARBALL}`) fail(`package-lock.json resolves the core to ${pinned.resolved}, not file:${APPROVED_TARBALL}`);
  if (pinned.integrity !== prov.output.integrity) fail("package-lock.json does not pin the approved tarball integrity");
  const tarball = path.join(root, APPROVED_TARBALL);
  if (!existsSync(tarball)) fail(`the approved tarball is missing: ${tarball}`);
  if (sha512Integrity(tarball) !== prov.output.integrity) fail("the in-tree tarball does not match its approved integrity");

  // 2. The installed tree came from npm against that lock: npm's own hidden
  // lockfile records the same core and adapter, and no other installer's
  // state is present.
  for (const marker of [".pnpm", ".modules.yaml", ".yarn-state.yml", ".yarn-integrity"]) {
    if (existsSync(path.join(nm, marker))) fail(`node_modules has ${marker}: not an npm install; the supported install is npm ci`);
  }
  const hiddenFile = path.join(nm, ".package-lock.json");
  if (!existsSync(hiddenFile)) fail("node_modules/.package-lock.json is missing: not an npm install of this lock");
  const hidden = json(hiddenFile).packages ?? {};
  for (const name of [CORE, ADAPTER]) {
    const want = lock[`node_modules/${name}`];
    const got = hidden[`node_modules/${name}`];
    if (!want || !got || got.integrity !== want.integrity || got.resolved !== want.resolved || got.version !== want.version) {
      fail(`node_modules was not installed from this lock for ${name}`);
    }
  }

  // 3. The in-tree core the real adapter selects (Node's resolver).
  const adapterManifest = path.join(nm, ...ADAPTER.split("/"), "package.json");
  if (!existsSync(adapterManifest)) fail(`${ADAPTER} is not installed`);
  let corePath;
  try {
    corePath = realpathSync(createRequire(realpathSync(adapterManifest)).resolve(CORE));
  } catch (error) {
    fail(`the adapter cannot resolve its core: ${error.message}`);
  }
  const inTree = realpathSync(path.join(nm, ...CORE.split("/")));
  if (!corePath.startsWith(inTree + path.sep)) fail(`the adapter resolves a core outside the tree: ${corePath}`);
  const coreSha = assertApprovedCoreFile(corePath, "the adapter's core");

  // 4. One copy each of the core and of CodeMirror's state and view.
  const counts = { [CORE]: 0, "@codemirror/state": 0, "@codemirror/view": 0 };
  const visit = (pkgDir) => {
    const manifest = path.join(pkgDir, "package.json");
    if (existsSync(manifest)) {
      const name = json(manifest).name;
      if (name in counts) counts[name] += 1;
    }
    walk(path.join(pkgDir, "node_modules"));
  };
  const walk = (dir) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const full = path.join(dir, entry.name);
      if (entry.name.startsWith("@")) {
        for (const scoped of readdirSync(full, { withFileTypes: true })) visit(path.join(full, scoped.name));
      } else {
        visit(full);
      }
    }
  };
  walk(nm);
  for (const [name, count] of Object.entries(counts)) if (count !== 1) fail(`${count} copies of ${name}`);

  // 5. The added core package declares no install scripts.
  const scripts = json(path.join(path.dirname(corePath), "package.json")).scripts ?? {};
  for (const hook of ["preinstall", "install", "postinstall", "prepare"]) {
    if (scripts[hook]) fail(`the core package declares an install script: ${hook}`);
  }
  return { corePath, coreSha };
}
