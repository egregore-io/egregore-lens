#!/usr/bin/env node
/**
 * Sync the bundled `plugins/lens.video` copy in Lens from a commit in the
 * standalone `lens-video` repository and stamp the source commit in
 * `plugins/lens.video/UPSTREAM_SYNC.json`.
 *
 * Reads directly from Git objects (`git ls-tree` / `git cat-file`), so the
 * checked-out branch or dirty state of the `lens-video` working tree never
 * leaks into Lens.
 *
 * Usage:
 *   node scripts/sync-lens-video.mjs [--from <path>] [--ref <git-ref>] [--dest <path>]
 *   node scripts/sync-lens-video.mjs --check [--from <path>] [--ref <git-ref>] [--dest <path>]
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

export const STAMP_FILENAME = "UPSTREAM_SYNC.json";
export const EXPECTED_PLUGIN_ID = "lens.video";

const SYNC_TOP_FILES = new Set(["README.md", "lens-plugin.json"]);
const SYNC_TOP_DIRS = new Set(["assets", "lens_video", "skills", "tests", "ui"]);
const EXCLUDED_FILES = new Set(["ui/activation.test.tsx", "ui/vite-env.d.ts"]);
const IGNORED_DEST_DIRS = new Set(["__pycache__", ".pytest_cache"]);

export function shouldSyncRelativePath(relPosix) {
  if (EXCLUDED_FILES.has(relPosix)) return false;
  if (SYNC_TOP_FILES.has(relPosix)) return true;
  const slash = relPosix.indexOf("/");
  if (slash === -1) return false;
  return SYNC_TOP_DIRS.has(relPosix.slice(0, slash));
}

function isManagedDirectory(relPosix) {
  const slash = relPosix.indexOf("/");
  const top = slash === -1 ? relPosix : relPosix.slice(0, slash);
  return SYNC_TOP_DIRS.has(top);
}

function git(repoDir, args, encoding = "utf8") {
  return execFileSync("git", args, {
    cwd: repoDir,
    encoding: encoding === null ? undefined : encoding,
    maxBuffer: 64 * 1024 * 1024,
  });
}

function resolveDefaultSourceRepo(lensRoot) {
  const sibling = path.resolve(lensRoot, "..", "lens-video");
  if (fs.existsSync(path.join(sibling, ".git"))) return sibling;
  try {
    const commonDir = git(lensRoot, ["rev-parse", "--git-common-dir"]).trim();
    const resolvedCommon = path.resolve(lensRoot, commonDir);
    const mainRepoRoot = path.dirname(resolvedCommon);
    const mainSibling = path.resolve(mainRepoRoot, "..", "lens-video");
    if (fs.existsSync(path.join(mainSibling, ".git"))) return mainSibling;
  } catch {
    // Fall back to sibling path for a clear error message.
  }
  return sibling;
}

function readGitTreeEntries(sourceRepo, commitSha) {
  const raw = git(sourceRepo, ["ls-tree", "-r", "-z", commitSha], null);
  const entries = [];
  let start = 0;
  for (let i = 0; i < raw.length; i += 1) {
    if (raw[i] !== 0) continue;
    const line = raw.subarray(start, i).toString("utf8");
    start = i + 1;
    if (!line) continue;
    const tab = line.indexOf("\t");
    if (tab === -1) continue;
    const meta = line.slice(0, tab).split(" ");
    const mode = meta[0];
    const type = meta[1];
    const oid = meta[2];
    const relPosix = line.slice(tab + 1);
    if (type !== "blob") continue;
    if (!shouldSyncRelativePath(relPosix)) continue;
    entries.push({ mode, oid, relPosix });
  }
  entries.sort((a, b) => (a.relPosix < b.relPosix ? -1 : a.relPosix > b.relPosix ? 1 : 0));
  return entries;
}

function validateSourcePayload(sourceRepo, commitSha, entries) {
  const manifestEntry = entries.find((entry) => entry.relPosix === "lens-plugin.json");
  if (!manifestEntry) {
    throw new Error(
      `Source commit ${commitSha.slice(0, 9)} in ${sourceRepo} does not contain lens-plugin.json`,
    );
  }
  let manifest;
  try {
    manifest = JSON.parse(git(sourceRepo, ["cat-file", "blob", manifestEntry.oid], "utf8"));
  } catch (err) {
    throw new Error(
      `Source commit ${commitSha.slice(0, 9)} in ${sourceRepo} has invalid lens-plugin.json: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!manifest || manifest.id !== EXPECTED_PLUGIN_ID) {
    throw new Error(
      `Source commit ${commitSha.slice(0, 9)} in ${sourceRepo} has plugin id ${JSON.stringify(manifest?.id ?? null)}, expected ${JSON.stringify(EXPECTED_PLUGIN_ID)}`,
    );
  }
  const hasBackend = entries.some((entry) => entry.relPosix.startsWith("lens_video/"));
  const hasUi = entries.some((entry) => entry.relPosix.startsWith("ui/"));
  if (!hasBackend || !hasUi) {
    throw new Error(
      `Source commit ${commitSha.slice(0, 9)} in ${sourceRepo} is missing required lens_video/ or ui/ payload`,
    );
  }
}

function lstatOrNull(targetPath) {
  try {
    return fs.lstatSync(targetPath);
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && err.code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

function assertNotSymlinkPath(fullPath, displayLabel) {
  const stat = lstatOrNull(fullPath);
  if (!stat) return null;
  if (stat.isSymbolicLink()) {
    throw new Error(`Refusing symlink in destination: ${displayLabel}`);
  }
  return stat;
}

/**
 * Preflight the entire destination tree BEFORE any write, chmod, or prune:
 * - Refuse symlinks (including dangling links) at the destination root, any
 *   existing entry inside it, or any planned target component (including
 *   lens-plugin.json and UPSTREAM_SYNC.json).
 * - Refuse any non-empty destination that is a Git root or lacks a verified
 *   `lens.video` `lens-plugin.json`.
 * - Refuse any unexpected/unmanaged files or directories (such as notes/,
 *   package.json, or nested Git worktrees) so nothing outside the managed
 *   plugin payload is ever overwritten or pruned.
 */
function preflightDestinationForMutation(destDir, entries) {
  if (!destDir || !destDir.trim()) {
    throw new Error("Destination directory must be a non-empty path.");
  }
  const resolved = path.resolve(destDir);
  if (resolved === path.parse(resolved).root) {
    throw new Error(`Refusing to sync into filesystem root: ${resolved}`);
  }

  const rootStat = assertNotSymlinkPath(resolved, resolved);
  if (!rootStat) {
    return;
  }
  if (!rootStat.isDirectory()) {
    throw new Error(`Destination is not a directory: ${resolved}`);
  }
  if (lstatOrNull(path.join(resolved, ".git"))) {
    throw new Error(`Refusing to sync into a Git repository root: ${resolved}`);
  }

  const topEntries = fs.readdirSync(resolved);
  if (topEntries.length === 0) {
    return;
  }

  // Verify lens-plugin.json is a real regular file belonging to lens.video.
  const manifestPath = path.join(resolved, "lens-plugin.json");
  const manifestStat = assertNotSymlinkPath(manifestPath, "lens-plugin.json");
  if (!manifestStat || !manifestStat.isFile()) {
    throw new Error(
      `Refusing to write or prune non-empty destination without ${EXPECTED_PLUGIN_ID} lens-plugin.json: ${resolved}`,
    );
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch {
    throw new Error(
      `Refusing to write or prune destination with unreadable lens-plugin.json: ${resolved}`,
    );
  }
  if (!manifest || manifest.id !== EXPECTED_PLUGIN_ID) {
    throw new Error(
      `Refusing to write or prune destination with plugin id ${JSON.stringify(manifest?.id ?? null)} (expected ${JSON.stringify(EXPECTED_PLUGIN_ID)}): ${resolved}`,
    );
  }

  // Walk EVERY existing entry under destDir with lstatSync (never following symlinks).
  const walkAndCheck = (dir, prefix) => {
    for (const name of fs.readdirSync(dir)) {
      const rel = prefix ? `${prefix}/${name}` : name;
      const full = path.join(dir, name);
      const stat = assertNotSymlinkPath(full, rel);
      if (!stat) continue;

      if (name === ".git") {
        throw new Error(`Refusing destination containing nested Git metadata: ${rel}`);
      }

      if (stat.isDirectory()) {
        if (IGNORED_DEST_DIRS.has(name)) continue;
        if (!isManagedDirectory(rel)) {
          throw new Error(
            `Refusing destination containing unmanaged directory outside lens.video payload: ${rel}`,
          );
        }
        walkAndCheck(full, rel);
      } else if (stat.isFile()) {
        if (rel === STAMP_FILENAME) continue;
        if (!shouldSyncRelativePath(rel)) {
          throw new Error(
            `Refusing destination containing unmanaged file outside lens.video payload: ${rel}`,
          );
        }
      } else {
        throw new Error(`Refusing destination containing special filesystem entry: ${rel}`);
      }
    }
  };
  walkAndCheck(resolved, "");

  // Explicitly preflight every planned write target + ancestor component inside destDir,
  // including UPSTREAM_SYNC.json, to guard against dangling symlinks or file/dir type collisions.
  const plannedTargets = [...entries.map((entry) => entry.relPosix), STAMP_FILENAME];
  for (const rel of plannedTargets) {
    const parts = rel.split("/");
    let cur = resolved;
    for (let i = 0; i < parts.length; i += 1) {
      cur = path.join(cur, parts[i]);
      const partialRel = parts.slice(0, i + 1).join("/");
      const stat = assertNotSymlinkPath(cur, partialRel);
      if (!stat) break;
      const isLeaf = i === parts.length - 1;
      if (!isLeaf && !stat.isDirectory()) {
        throw new Error(`Planned directory component is not a directory: ${partialRel}`);
      }
      if (isLeaf && !stat.isFile()) {
        throw new Error(`Planned file target is not a regular file: ${partialRel}`);
      }
    }
  }
}

function listManagedDestFiles(destDir) {
  const found = [];
  if (!fs.existsSync(destDir)) return found;
  const walk = (dir, prefix) => {
    for (const name of fs.readdirSync(dir)) {
      const rel = prefix ? `${prefix}/${name}` : name;
      const full = path.join(dir, name);
      const stat = lstatOrNull(full);
      if (!stat) continue;
      if (stat.isDirectory()) {
        if (IGNORED_DEST_DIRS.has(name)) continue;
        if (!isManagedDirectory(rel)) continue;
        walk(full, rel);
      } else if (stat.isFile() || stat.isSymbolicLink()) {
        if (rel === STAMP_FILENAME) continue;
        if (shouldSyncRelativePath(rel)) found.push(rel);
      }
    }
  };
  walk(destDir, "");
  found.sort();
  return found;
}

function pruneEmptyManagedDirs(destDir) {
  const prune = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const name of fs.readdirSync(dir)) {
      if (IGNORED_DEST_DIRS.has(name)) continue;
      const full = path.join(dir, name);
      const stat = lstatOrNull(full);
      if (!stat || !stat.isDirectory()) continue;
      prune(full);
    }
    const remaining = fs.readdirSync(dir);
    if (remaining.length === 0) fs.rmdirSync(dir);
  };
  for (const top of SYNC_TOP_DIRS) {
    const topDir = path.join(destDir, top);
    const stat = lstatOrNull(topDir);
    if (stat && stat.isDirectory()) prune(topDir);
  }
}

export function readSyncStamp(destDir) {
  const stampPath = path.join(destDir, STAMP_FILENAME);
  const stat = lstatOrNull(stampPath);
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) return null;
  const parsed = JSON.parse(fs.readFileSync(stampPath, "utf8"));
  if (!parsed || typeof parsed !== "object") return null;
  return parsed;
}

export function formatSyncStamp({ commit, tree }) {
  return `${JSON.stringify({ repo: "lens-video", commit, tree }, null, 2)}\n`;
}

export function resolveSourceCommit(sourceRepo, ref) {
  if (!ref || !ref.trim()) {
    throw new Error("Source Git ref must be non-empty.");
  }
  const commit = git(sourceRepo, ["rev-parse", "--verify", `${ref}^{commit}`]).trim();
  const tree = git(sourceRepo, ["rev-parse", "--verify", `${commit}^{tree}`]).trim();
  return { commit, tree };
}

export function syncLensVideo({ sourceRepo, ref = "main", destDir }) {
  if (!sourceRepo || !fs.existsSync(sourceRepo)) {
    throw new Error(`lens-video repository not found at ${sourceRepo}`);
  }
  // Validate source identity AND preflight every destination component BEFORE any mutation.
  const { commit, tree } = resolveSourceCommit(sourceRepo, ref);
  const entries = readGitTreeEntries(sourceRepo, commit);
  validateSourcePayload(sourceRepo, commit, entries);
  preflightDestinationForMutation(destDir, entries);

  const expectedSet = new Set(entries.map((entry) => entry.relPosix));
  fs.mkdirSync(destDir, { recursive: true });

  let written = 0;
  let unchanged = 0;
  for (const entry of entries) {
    const content = git(sourceRepo, ["cat-file", "blob", entry.oid], null);
    const outPath = path.join(destDir, ...entry.relPosix.split("/"));
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    const wantExec = entry.mode === "100755";
    let same = false;
    const existingStat = lstatOrNull(outPath);
    if (existingStat && existingStat.isFile()) {
      const prev = fs.readFileSync(outPath);
      same = prev.equals(content);
    }
    if (same) {
      unchanged += 1;
    } else {
      fs.writeFileSync(outPath, content);
      written += 1;
    }
    if (wantExec) {
      fs.chmodSync(outPath, 0o755);
    }
  }

  let removed = 0;
  for (const existing of listManagedDestFiles(destDir)) {
    if (expectedSet.has(existing)) continue;
    fs.unlinkSync(path.join(destDir, ...existing.split("/")));
    removed += 1;
  }
  pruneEmptyManagedDirs(destDir);

  const stampPath = path.join(destDir, STAMP_FILENAME);
  fs.writeFileSync(stampPath, formatSyncStamp({ commit, tree }), "utf8");

  return {
    commit,
    tree,
    totalFiles: entries.length,
    written,
    unchanged,
    removed,
    stampPath,
  };
}

export function checkLensVideo({ sourceRepo, ref, destDir }) {
  if (!sourceRepo || !fs.existsSync(sourceRepo)) {
    return { ok: false, issues: [`lens-video repository not found at ${sourceRepo}`] };
  }
  const stamp = readSyncStamp(destDir);
  const targetRef = ref || stamp?.commit;
  if (!targetRef) {
    return {
      ok: false,
      issues: [`Missing ${STAMP_FILENAME} in ${destDir} and no --ref provided.`],
    };
  }
  const { commit, tree } = resolveSourceCommit(sourceRepo, targetRef);
  const entries = readGitTreeEntries(sourceRepo, commit);
  try {
    validateSourcePayload(sourceRepo, commit, entries);
  } catch (err) {
    return {
      ok: false,
      commit,
      tree,
      issues: [err instanceof Error ? err.message : String(err)],
    };
  }

  const issues = [];
  if (!stamp) {
    issues.push(`Missing ${STAMP_FILENAME}`);
  } else {
    if (stamp.repo !== "lens-video") issues.push(`Unexpected repo in ${STAMP_FILENAME}: ${stamp.repo}`);
    if (stamp.commit !== commit) {
      issues.push(`Recorded commit ${stamp.commit} does not match ${commit}`);
    }
    if (stamp.tree !== tree) {
      issues.push(`Recorded tree ${stamp.tree} does not match ${tree}`);
    }
  }

  const expectedSet = new Set(entries.map((entry) => entry.relPosix));
  for (const entry of entries) {
    const outPath = path.join(destDir, ...entry.relPosix.split("/"));
    const stat = lstatOrNull(outPath);
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
      issues.push(`Missing or invalid file: ${entry.relPosix}`);
      continue;
    }
    const want = git(sourceRepo, ["cat-file", "blob", entry.oid], null);
    const actual = fs.readFileSync(outPath);
    if (!actual.equals(want)) {
      issues.push(`Drifted file: ${entry.relPosix}`);
    }
  }
  for (const existing of listManagedDestFiles(destDir)) {
    if (!expectedSet.has(existing)) {
      issues.push(`Extra file not in lens-video @ ${commit.slice(0, 9)}: ${existing}`);
    }
  }

  return { ok: issues.length === 0, commit, tree, issues };
}

function readFlagValue(argv, index, flag) {
  const next = argv[index + 1];
  if (next === undefined || !next.trim() || next.startsWith("-")) {
    throw new Error(`Missing value for ${flag}`);
  }
  return next;
}

export function parseArgs(argv, lensRoot) {
  let sourceRepo = null;
  let ref = null;
  let destDir = path.resolve(lensRoot, "plugins", "lens.video");
  let check = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--check") {
      check = true;
    } else if (arg === "--from") {
      sourceRepo = path.resolve(readFlagValue(argv, i, "--from"));
      i += 1;
    } else if (arg === "--ref") {
      ref = readFlagValue(argv, i, "--ref");
      i += 1;
    } else if (arg === "--dest") {
      destDir = path.resolve(readFlagValue(argv, i, "--dest"));
      i += 1;
    } else if (arg === "--help" || arg === "-h") {
      return { help: true, sourceRepo: "", ref: null, destDir, check: false };
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return {
    help: false,
    sourceRepo: sourceRepo ?? resolveDefaultSourceRepo(lensRoot),
    ref,
    destDir,
    check,
  };
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  const lensRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  let args;
  try {
    args = parseArgs(process.argv.slice(2), lensRoot);
  } catch (err) {
    console.error(`sync-lens-video: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
  if (args.help) {
    console.log(
      "Usage: node scripts/sync-lens-video.mjs [--from <path>] [--ref <git-ref>] [--dest <path>] [--check]",
    );
    process.exit(0);
  }
  if (args.check) {
    const result = checkLensVideo({
      sourceRepo: args.sourceRepo,
      ref: args.ref,
      destDir: args.destDir,
    });
    if (!result.ok) {
      console.error("sync-lens-video: drift detected:");
      for (const issue of result.issues) console.error(`  - ${issue}`);
      process.exit(1);
    }
    console.log(
      `sync-lens-video: OK (plugins/lens.video matches lens-video @ ${result.commit.slice(0, 9)})`,
    );
  } else {
    const result = syncLensVideo({
      sourceRepo: args.sourceRepo,
      ref: args.ref ?? "main",
      destDir: args.destDir,
    });
    console.log(
      `sync-lens-video: synced ${result.totalFiles} files (${result.written} updated, ${result.unchanged} unchanged, ${result.removed} removed) from lens-video @ ${result.commit.slice(0, 9)}`,
    );
  }
}
