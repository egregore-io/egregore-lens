#!/usr/bin/env node
// Create a SELF-CONTAINED Lens feature worktree.
//
// Why this exists: a bare `git worktree add` gives a checkout with NO
// node_modules and NO `vendor/pretext/dist`. That dist stays git-ignored on
// purpose (prebuilt bloat), so it never ships in a checkout - and without it the
// app boots to a white screen ("Failed to resolve entry for @chenglou/pretext").
// This script makes every worktree stand on its OWN deps so it can never serve
// stale/confused code:
//   1. its own real node_modules (npm install - never shared/symlinked from main)
//   2. a REAL copy of vendor/pretext/dist (copied in, never a symlink to main)
//   3. @chenglou/pretext materialized in node_modules (no leftover file: symlink)
//
// The egregore Python venv stays shared on purpose: the launcher auto-resolves
// LENS_PYTHON from the main worktree, and the backend does not change per frontend
// branch, so we do not duplicate a multi-GB venv per worktree.
//
// Usage:  node scripts/worktree.mjs <name> [base-branch]      (base default: origin/nightly)
//
// House rules (see memory: no-worktrees-without-permission):
//   - core bugfixing happens in `nightly`, not here;
//   - a feature worktree is fine AS LONG AS it merges back into `nightly`.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

const [name, explicitBase] = process.argv.slice(2);
const useDefaultBase = !explicitBase;
const base = explicitBase || "origin/nightly";
if (!name || name.startsWith("-")) {
  console.error("usage: node scripts/worktree.mjs <name> [base-branch]");
  process.exit(1);
}
if (!/^[A-Za-z0-9._-]+$/.test(name) || name.includes("..")) {
  console.error("worktree name must contain only letters, numbers, dots, dashes, and underscores");
  process.exit(1);
}

const root = execFileSync("git", ["rev-parse", "--show-toplevel"], {
  encoding: "utf8",
}).trim();
const wtDir = path.join(root, ".worktrees", name);

function sh(cmd, args, opts = {}) {
  console.log(`+ ${cmd} ${args.join(" ")}`);
  execFileSync(cmd, args, { stdio: "inherit", ...opts });
}

if (fs.existsSync(wtDir)) {
  console.error(`! ${wtDir} already exists - pick another name or remove it first.`);
  process.exit(1);
}

// 1. Refresh origin/nightly for the default base, then create the branch in its own worktree.
if (useDefaultBase) {
  sh("git", ["-C", root, "fetch", "origin", "nightly"]);
}
sh("git", ["-C", root, "worktree", "add", "-b", name, wtDir, base]);

// 2. Its OWN node_modules - a real install, never shared/symlinked with main.
sh("npm", ["install"], { cwd: wtDir });

// 3. The git-ignored prebuilt dist must exist as REAL files in THIS worktree.
//    Prefer copying main's (instant); if main doesn't have it either (e.g. a
//    fresh clone), restore it from npm so the script is self-sufficient.
const dstDist = path.join(wtDir, "vendor", "pretext", "dist");
const srcDist = path.join(root, "vendor", "pretext", "dist");
if (fs.existsSync(srcDist) && fs.readdirSync(srcDist).length > 0) {
  fs.cpSync(srcDist, dstDist, { recursive: true });
  console.log(`copied vendor/pretext/dist from main (${fs.readdirSync(dstDist).length} entries)`);
} else {
  console.log("main has no vendor/pretext/dist - restoring it from npm");
  const pkg = JSON.parse(
    fs.readFileSync(path.join(wtDir, "vendor", "pretext", "package.json"), "utf8"),
  );
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pretext-"));
  sh("npm", ["pack", `${pkg.name}@${pkg.version}`], { cwd: tmp });
  const tgz = fs.readdirSync(tmp).find((f) => f.endsWith(".tgz"));
  sh("tar", ["xzf", tgz], { cwd: tmp });
  fs.cpSync(path.join(tmp, "package", "dist"), dstDist, { recursive: true });
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`restored vendor/pretext/dist from npm (${fs.readdirSync(dstDist).length} entries)`);
}

// 4. npm made node_modules/@chenglou/pretext a file: symlink to vendor/pretext.
//    Replace it with a real copy so the worktree never depends on a symlink
//    resolving. Re-running `npm install` would
//    recreate the symlink, but step 3 already populated the real dist it points
//    at, so the app boots either way.
const nmPretext = path.join(wtDir, "node_modules", "@chenglou", "pretext");
if (fs.existsSync(nmPretext) && fs.lstatSync(nmPretext).isSymbolicLink()) {
  fs.rmSync(nmPretext, { recursive: true, force: true });
  fs.cpSync(path.join(wtDir, "vendor", "pretext"), nmPretext, { recursive: true });
  console.log("materialized node_modules/@chenglou/pretext (real copy, no symlink)");
}

console.log(`\nworktree ready: ${wtDir}`);
console.log(`   branch:  ${name}  (from ${base})`);
console.log(`   launch:  ( cd ${wtDir} && LENS_DEV_PORT=<port> npm run electron:dev )`);
console.log(`   finish:  open a PR from ${name} into nightly, then after merge:`);
console.log(`            git worktree remove ${wtDir} && git branch -d ${name}`);
