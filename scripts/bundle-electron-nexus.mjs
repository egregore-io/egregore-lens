import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";

export const NEXUS_VERSION_LOCK_FILE = "nexus-version-lock.json";
export const NEXUS_BUNDLE_MANIFEST_FILE = "nexus-bundle-manifest.json";

const PRUNED_NAMES = new Set(["__pycache__", ".pytest_cache", ".git", ".DS_Store"]);

/**
 * Read and validate `nexus-version-lock.json` from the Lens repository root.
 */
export async function readNexusVersionLock({ root }) {
  const lockPath = path.join(root, NEXUS_VERSION_LOCK_FILE);
  const raw = await fs.readFile(lockPath, "utf8");
  const lock = JSON.parse(raw);
  if (!lock || typeof lock !== "object" || lock.schemaVersion !== 1) {
    throw new Error(`${NEXUS_VERSION_LOCK_FILE} has unsupported schemaVersion`);
  }
  for (const field of ["lensVersion", "nexusVersion"]) {
    if (typeof lock[field] !== "string" || !lock[field].trim()) {
      throw new Error(`${NEXUS_VERSION_LOCK_FILE} is missing ${field}`);
    }
  }
  if (!Array.isArray(lock.requiredBinaries) || lock.requiredBinaries.length === 0) {
    throw new Error(`${NEXUS_VERSION_LOCK_FILE} must declare requiredBinaries`);
  }
  return lock;
}

/**
 * Resolve a Nexus runtime directory to bundle into `<outDir>/resources/nexus`.
 *
 * Resolution order:
 * 1. Explicit `LENS_BUNDLE_NEXUS_DIR` (CI / release builders / sandbox tests)
 * 2. Sibling `../egregore-nexus/dist-runtime` or `../egregore-nexus/core/target/release`
 * 3. Active desktop Nexus runtime at `$HOME/.local/state/nexus/current/runtime`
 */
export async function resolveNexusSourceRoot({ root, env = process.env }) {
  if (env.LENS_BUNDLE_NEXUS_DIR && env.LENS_BUNDLE_NEXUS_DIR.trim()) {
    const explicit = path.resolve(env.LENS_BUNDLE_NEXUS_DIR.trim());
    await assertHasNexusBinary(explicit, "LENS_BUNDLE_NEXUS_DIR");
    return { rootDir: explicit, kind: "env-override" };
  }

  const siblingRuntime = path.resolve(root, "..", "egregore-nexus", "dist-runtime");
  if (await hasExecutable(path.join(siblingRuntime, "bin", "nexus"))) {
    return { rootDir: siblingRuntime, kind: "sibling-dist-runtime" };
  }

  const home = env.HOME || process.env.HOME || "";
  if (home) {
    const currentRuntime = path.join(home, ".local", "state", "nexus", "current", "runtime");
    if (await hasExecutable(path.join(currentRuntime, "bin", "nexus"))) {
      return { rootDir: await fs.realpath(currentRuntime), kind: "local-current-runtime" };
    }
  }

  return null;
}

/**
 * Package the version-locked Nexus runtime into `<outDir>/resources/nexus`,
 * write `nexus-bundle-manifest.json`, and audit relocatability + version lock.
 */
export async function bundleElectronNexus({
  root,
  outDir,
  packageJson,
  env = process.env,
}) {
  const versionLock = await readNexusVersionLock({ root });
  if (packageJson?.version && versionLock.lensVersion !== packageJson.version) {
    throw new Error(
      `${NEXUS_VERSION_LOCK_FILE} lensVersion (${versionLock.lensVersion}) does not match package.json version (${packageJson.version})`,
    );
  }

  const source = await resolveNexusSourceRoot({ root, env });
  if (!source) {
    if (env.LENS_BUNDLE_NEXUS_OPTIONAL === "1") {
      return null;
    }
    throw new Error(
      "No Nexus runtime found to bundle with Lens. Set LENS_BUNDLE_NEXUS_DIR to a Nexus runtime directory containing bin/nexus (or set LENS_BUNDLE_NEXUS_OPTIONAL=1 for dev-only packaging).",
    );
  }

  const destDir = path.join(outDir, "resources", "nexus");
  await fs.rm(destDir, { recursive: true, force: true });
  await fs.mkdir(destDir, { recursive: true });

  const bundledComponents = [];
  for (const relBin of versionLock.requiredBinaries) {
    const src = path.join(source.rootDir, relBin);
    await assertExecutable(src, `required Nexus binary ${relBin}`);
    const dst = path.join(destDir, relBin);
    await fs.mkdir(path.dirname(dst), { recursive: true });
    await fs.copyFile(src, dst);
    await fs.chmod(dst, 0o755);
    bundledComponents.push(relBin);
  }

  for (const relOpt of versionLock.optionalComponents || []) {
    const src = path.join(source.rootDir, relOpt);
    if (!(await pathExists(src))) continue;
    const dst = path.join(destDir, relOpt);
    await fs.mkdir(path.dirname(dst), { recursive: true });
    await fs.cp(src, dst, {
      recursive: true,
      dereference: false,
      verbatimSymlinks: true,
      filter: (entry) => !PRUNED_NAMES.has(path.basename(entry)),
    });
    bundledComponents.push(relOpt);
  }

  const nexusBin = path.join(destDir, "bin", "nexus");
  const detectedVersion = await detectNexusVersion({
    sourceRoot: source.rootDir,
    nexusBin,
    env,
  });
  if (detectedVersion !== versionLock.nexusVersion) {
    await fs.rm(destDir, { recursive: true, force: true });
    throw new Error(
      `Bundled Nexus version mismatch: expected ${versionLock.nexusVersion} (locked by ${NEXUS_VERSION_LOCK_FILE}), found ${detectedVersion || "unknown"}`,
    );
  }

  const sourceCommit = await readOptionalTrimmed(path.join(source.rootDir, "SOURCE-COMMIT"));
  const binarySha256 = await sha256File(nexusBin);

  const manifest = {
    schemaVersion: 1,
    lensVersion: versionLock.lensVersion,
    nexusVersion: detectedVersion,
    sourceCommit: sourceCommit || null,
    binary: "bin/nexus",
    binarySha256,
    components: bundledComponents,
    healthPath: versionLock.healthPath || "/api/v1/health",
    platform: process.platform,
    arch: process.arch,
    bundledAt: new Date().toISOString(),
  };

  await fs.writeFile(
    path.join(destDir, NEXUS_BUNDLE_MANIFEST_FILE),
    JSON.stringify(manifest, null, 2) + "\n",
    "utf8",
  );

  await auditRelocatableNexus({ destDir, hostRoot: root, versionLock });

  return {
    destDir,
    nexusBin,
    relativeDir: path.relative(outDir, destDir),
    relativeBin: path.relative(outDir, nexusBin),
    nexusVersion: detectedVersion,
    lensVersion: versionLock.lensVersion,
    binarySha256,
    sourceKind: source.kind,
    manifest,
  };
}

/**
 * Audit the bundled Nexus runtime for relocatability, version lock, and integrity.
 */
export async function auditRelocatableNexus({ destDir, hostRoot, versionLock }) {
  const realDest = await fs.realpath(destDir);
  const manifestPath = path.join(realDest, NEXUS_BUNDLE_MANIFEST_FILE);
  const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));

  if (manifest.schemaVersion !== 1) {
    throw new Error(`Unsupported ${NEXUS_BUNDLE_MANIFEST_FILE} schemaVersion`);
  }
  if (versionLock) {
    if (manifest.lensVersion !== versionLock.lensVersion) {
      throw new Error(
        `Bundled Nexus lensVersion mismatch: ${manifest.lensVersion} !== ${versionLock.lensVersion}`,
      );
    }
    if (manifest.nexusVersion !== versionLock.nexusVersion) {
      throw new Error(
        `Bundled Nexus version mismatch: ${manifest.nexusVersion} !== ${versionLock.nexusVersion}`,
      );
    }
  }

  const binPath = path.join(realDest, manifest.binary || "bin/nexus");
  await assertExecutable(binPath, "bundled Nexus binary");
  if (manifest.binarySha256) {
    const actualSha = await sha256File(binPath);
    if (actualSha !== manifest.binarySha256) {
      throw new Error("Bundled Nexus binary SHA-256 does not match manifest");
    }
  }

  await walkAndCheckSymlinks(realDest, realDest, hostRoot);
  return manifest;
}

async function detectNexusVersion({ sourceRoot, nexusBin, env }) {
  // 1. Explicit manifest or NEXUS-VERSION file in source root.
  const versionFile = await readOptionalTrimmed(path.join(sourceRoot, "NEXUS-VERSION"));
  if (versionFile) return versionFile;

  const pkgPath = path.join(sourceRoot, "gateway", "package.json");
  if (await pathExists(pkgPath)) {
    try {
      const pkg = JSON.parse(await fs.readFile(pkgPath, "utf8"));
      if (typeof pkg.version === "string" && pkg.version.trim()) {
        return pkg.version.trim();
      }
    } catch {
      // fall through to binary --version
    }
  }

  // 2. Query `nexus --version`.
  const probe = spawnSync(nexusBin, ["--version"], {
    encoding: "utf8",
    timeout: 5000,
    env: { PATH: env.PATH || "/usr/bin:/bin" },
  });
  if (probe.status === 0 && typeof probe.stdout === "string") {
    const match = probe.stdout.trim().match(/(\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?)/);
    if (match) return match[1];
  }
  return "";
}

async function walkAndCheckSymlinks(dir, rootReal, hostRoot) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      const target = await fs.readlink(full);
      if (path.isAbsolute(target)) {
        throw new Error(`Non-relocatable absolute symlink in bundled Nexus: ${full} -> ${target}`);
      }
      const resolved = path.resolve(path.dirname(full), target);
      if (!resolved.startsWith(rootReal + path.sep) && resolved !== rootReal) {
        throw new Error(`Symlink escapes bundled Nexus root: ${full} -> ${target}`);
      }
      if (hostRoot && resolved.startsWith(path.resolve(hostRoot) + path.sep)) {
        throw new Error(`Symlink points into build host root: ${full} -> ${target}`);
      }
    } else if (entry.isDirectory()) {
      await walkAndCheckSymlinks(full, rootReal, hostRoot);
    }
  }
}

async function sha256File(filePath) {
  const buf = await fs.readFile(filePath);
  return crypto.createHash("sha256").update(buf).digest("hex");
}

async function readOptionalTrimmed(filePath) {
  try {
    return (await fs.readFile(filePath, "utf8")).trim();
  } catch {
    return "";
  }
}

async function pathExists(p) {
  try {
    await fs.lstat(p);
    return true;
  } catch {
    return false;
  }
}

async function hasExecutable(p) {
  try {
    await fs.access(p, 1 /* X_OK */);
    return true;
  } catch {
    return false;
  }
}

async function assertExecutable(p, label) {
  if (!(await hasExecutable(p))) {
    throw new Error(`${label} is missing or not executable at ${p}`);
  }
}

async function assertHasNexusBinary(dir, label) {
  const bin = path.join(dir, "bin", "nexus");
  if (!(await hasExecutable(bin))) {
    throw new Error(`${label} (${dir}) does not contain an executable bin/nexus`);
  }
}
