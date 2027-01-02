import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";

export const NEXUS_VERSION_LOCK_FILE = "nexus-version-lock.json";
export const NEXUS_BUNDLE_MANIFEST_FILE = "nexus-bundle-manifest.json";

export function gatewayLibsqlPackageFor(platform = process.platform, arch = process.arch) {
  if (platform === "linux" && arch === "x64") return "@libsql/linux-x64-gnu";
  if (platform === "linux" && arch === "arm64") return "@libsql/linux-arm64-gnu";
  if (platform === "darwin" && arch === "x64") return "@libsql/darwin-x64";
  if (platform === "darwin" && arch === "arm64") return "@libsql/darwin-arm64";
  if (platform === "win32" && arch === "x64") return "@libsql/win32-x64-msvc";
  return null;
}

export const KNOWN_BUNDLED_DIGESTS_REL = path.join("plugins", "known-bundled-digests.json");

export const REQUIRED_PLUGIN_BINARIES = Object.freeze([
  path.join("bin", "nexus-mcp-hub"),
  path.join("plugins", "proxy", "bin", "nexus-proxy"),
  path.join("plugins", "mcp-hub", "bin", "nexus-mcp-hub"),
  path.join("plugins", "pact-recorder", "bin", "nexus-pact-recorder"),
]);

const FORBIDDEN_CLAUDE_BINARY_RE = /^claude(?:-code)?(?:\.exe)?$/i;

export async function assertRequiredRuntimeBinaries(
  destDir,
  { platform = process.platform } = {},
) {
  for (const rel of REQUIRED_PLUGIN_BINARIES) {
    const platRel = platformBinaryRelPath(rel, platform);
    const full = path.join(destDir, platRel);
    const checkAccess = platform === "win32" ? 0 /* F_OK */ : 1 /* X_OK */;
    let ok = false;
    try {
      await fs.access(full, checkAccess);
      ok = true;
    } catch {
      ok = false;
    }
    if (!ok) {
      throw new Error(
        `Bundled Nexus runtime is missing required executable ${platRel}`,
      );
    }
  }
  for (const rel of [path.join("acp", "bin", "claude-agent-acp.mjs"), path.join("acp", "manifest.json")]) {
    if (!(await pathExists(path.join(destDir, rel)))) {
      throw new Error(`Bundled Nexus runtime is missing required ACP file ${rel}`);
    }
  }
}

export async function assertBundledPluginsComplete(
  destDir,
  { requiredPlugins = [], platform = process.platform } = {},
) {
  const checkAccess = platform === "win32" ? 0 /* F_OK */ : 1 /* X_OK */;
  const entries = requiredPlugins.map(id => [id, path.join(destDir, "plugins", id)]);
  // The supervisor can also discover the standalone mirror when it is shipped.
  const mirror = path.join(destDir, "nexus-proxy");
  if (requiredPlugins.includes("proxy") && await pathExists(mirror)) entries.push(["proxy", mirror]);
  for (const [id, dir] of entries) {
    const manifestPath = path.join(dir, "nexus-plugin.json");
    let plugin;
    try {
      plugin = JSON.parse(await fs.readFile(manifestPath, "utf8"));
    } catch (err) {
      throw new Error(`Bundled plugin ${id} is missing or has invalid nexus-plugin.json: ${err.message}`);
    }
    if (plugin?.id !== id || typeof plugin.binary !== "string" || !plugin.binary.trim()) {
      throw new Error(`Bundled plugin ${id} has invalid manifest (id/binary)`);
    }
    if (id === "proxy") {
      const expected = platformBinaryRelPath("bin/nexus-proxy", platform);
      if (plugin.binary !== expected || !Object.hasOwn(plugin.files ?? {}, expected)) {
        throw new Error(`Bundled proxy manifest must select and list ${expected} in ${dir}`);
      }
      const packagePath = path.join(dir, "package.json");
      if (await pathExists(packagePath)) {
        const pkg = JSON.parse(await fs.readFile(packagePath, "utf8"));
        if (pkg.bin?.["nexus-proxy"] !== expected) {
          throw new Error(`Bundled proxy package.json must select ${expected} in ${dir}`);
        }
      }
    }
    for (const rel of Object.keys(plugin.files ?? {})) {
      if (path.win32.isAbsolute(rel) || rel.split(/[\\/]/).includes("..") ||
          !(await fs.stat(path.join(dir, rel)).catch(() => null))?.isFile()) {
        throw new Error(`Bundled plugin ${id} has a missing or invalid manifest file: ${rel}`);
      }
    }
    const binPath = path.join(dir, plugin.binary);
    let ok = false;
    try {
      await fs.access(binPath, checkAccess);
      ok = true;
    } catch {
      ok = false;
    }
    if (!ok) {
      throw new Error(`Bundled plugin ${id} binary is missing or not executable: ${plugin.binary}`);
    }
  }
}

export async function assertNoBundledClaudeBinary(rootDir) {
  async function walk(dir) {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (FORBIDDEN_CLAUDE_BINARY_RE.test(entry.name) && (entry.isFile() || entry.isSymbolicLink())) {
        throw new Error(
          `Forbidden Claude program found inside package: ${path.relative(rootDir, full)}`,
        );
      }
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        await walk(full);
      }
    }
  }
  await walk(rootDir);
}

export async function assertPackagedCompleteness(
  destDir,
  { versionLock = null, requiredPlugins = null, platform = process.platform } = {},
) {
  const plugins = requiredPlugins ?? versionLock?.bundledPlugins ?? [];
  await assertRequiredRuntimeBinaries(destDir, { platform });
  await assertBundledPluginsComplete(destDir, { requiredPlugins: [...new Set(["proxy", ...plugins])], platform });
  await assertNoBundledClaudeBinary(destDir);
}

export async function assertKnownBundledDigestsBundled(destDir) {
  const filePath = path.join(destDir, KNOWN_BUNDLED_DIGESTS_REL);
  let parsed;
  try {
    parsed = JSON.parse(await fs.readFile(filePath, "utf8"));
  } catch (err) {
    throw new Error(
      `Bundled Nexus runtime is missing or has invalid ${KNOWN_BUNDLED_DIGESTS_REL}: ${err.message}`,
    );
  }
  if (
    !parsed ||
    parsed.schemaVersion !== 1 ||
    !parsed.digests ||
    typeof parsed.digests !== "object" ||
    Array.isArray(parsed.digests) ||
    Object.keys(parsed.digests).length === 0
  ) {
    throw new Error(
      `Bundled Nexus runtime ${KNOWN_BUNDLED_DIGESTS_REL} must declare schemaVersion 1 and non-empty digests`,
    );
  }
  return filePath;
}

export async function assertGatewayLibsqlBundled(destDir, platform = process.platform, arch = process.arch) {
  const pkg = gatewayLibsqlPackageFor(platform, arch);
  if (!pkg) return null;
  const addonPath = path.join(destDir, "gateway", "node_modules", pkg, "index.node");
  if (!(await pathExists(addonPath))) {
    throw new Error(
      `Bundled Gateway is missing native ${pkg} addon at ${path.relative(destDir, addonPath)}`,
    );
  }
  return pkg;
}

const PRUNED_NAMES = new Set(["__pycache__", ".pytest_cache", ".git", ".DS_Store"]);

export function platformBinaryRelPath(relPath, platform = process.platform) {
  if (platform !== "win32") return relPath;
  if (/\.(?:exe|cmd|bat|mjs|cjs|js)$/i.test(relPath)) return relPath;
  return `${relPath}.exe`;
}

export function resolveWin32NodeExe({
  env = process.env,
  execPath = process.execPath,
} = {}) {
  if (env.LENS_BUNDLE_NODE_EXE && env.LENS_BUNDLE_NODE_EXE.trim()) {
    return path.resolve(env.LENS_BUNDLE_NODE_EXE.trim());
  }
  if (execPath && /(?:^|[\\/])node\.exe$/i.test(execPath)) {
    return execPath;
  }
  return null;
}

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

  const nexusRel = platformBinaryRelPath(path.join("bin", "nexus"));
  const siblingRuntime = path.resolve(root, "..", "egregore-nexus", "dist-runtime");
  if (await hasExecutable(path.join(siblingRuntime, nexusRel))) {
    return { rootDir: siblingRuntime, kind: "sibling-dist-runtime" };
  }

  const home = env.HOME || env.USERPROFILE || process.env.HOME || process.env.USERPROFILE || "";
  if (home) {
    const currentRuntime = path.join(home, ".local", "state", "nexus", "current", "runtime");
    if (await hasExecutable(path.join(currentRuntime, nexusRel))) {
      return { rootDir: await fs.realpath(currentRuntime), kind: "local-current-runtime" };
    }
  }

  return null;
}

export async function stageOptionalTrayBinary({
  sourceRootDir,
  destDir,
  platform = process.platform,
}) {
  if (platform !== "win32" && platform !== "linux") return null;
  const trayRel = path.join("bin", platform === "win32" ? "nexus-tray.exe" : "nexus-tray");
  const traySrc = path.join(sourceRootDir, trayRel);
  if (!(await pathExists(traySrc))) return null;
  const trayDst = path.join(destDir, trayRel);
  await fs.mkdir(path.dirname(trayDst), { recursive: true });
  await fs.copyFile(traySrc, trayDst);
  if (platform !== "win32") {
    await fs.chmod(trayDst, 0o755);
  }
  return trayRel;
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
    const platRel = platformBinaryRelPath(relBin);
    const src = path.join(source.rootDir, platRel);
    await assertExecutable(src, `required Nexus binary ${platRel}`);
    const dst = path.join(destDir, platRel);
    await fs.mkdir(path.dirname(dst), { recursive: true });
    await fs.copyFile(src, dst);
    if (process.platform !== "win32") {
      await fs.chmod(dst, 0o755);
    }
    bundledComponents.push(platRel);
  }

  // Bundle the native per-user tray host on Windows (`nexus-tray.exe`) and Linux (`nexus-tray`) when present.
  const stagedTrayRel = await stageOptionalTrayBinary({
    sourceRootDir: source.rootDir,
    destDir,
    platform: process.platform,
  });
  if (stagedTrayRel) {
    bundledComponents.push(stagedTrayRel);
  }

  // The proxy is launched via Rust Command::new("node") (which requires a native .exe on Windows).
  // Keep this fallback out of the user's shell and the Python bridge.
  if (process.platform === "linux") {
    await fs.mkdir(path.join(destDir, "node-runtime"));
    await fs.writeFile(path.join(destDir, "node-runtime", "node"),
      '#!/bin/sh\nexport ELECTRON_RUN_AS_NODE=1\nexec "${0%/*}/../../../egregore-lens" "$@"\n',
      { mode: 0o755 });
  } else if (process.platform === "win32") {
    const nodeSource = resolveWin32NodeExe({ env });
    if (!nodeSource) {
      throw new Error(
        "Windows bundle requires a native node.exe for the bundled proxy runtime. Run packaging with node.exe or set LENS_BUNDLE_NODE_EXE.",
      );
    }
    await fs.mkdir(path.join(destDir, "node-runtime"));
    await fs.copyFile(nodeSource, path.join(destDir, "node-runtime", "node.exe"));
  }
  const allowMissingWin32Pact =
    process.platform === "win32" && env.LENS_BUNDLE_WIN32_ALLOW_MISSING_PACT === "1";
  const hasSourcePact =
    (await pathExists(path.join(source.rootDir, "plugins", "pact"))) ||
    (await pathExists(path.join(source.rootDir, "staged-plugins", "pact")));
  const hasSourceLens = await pathExists(path.join(source.rootDir, "plugins", "lens"));
  const omitPact = allowMissingWin32Pact && !hasSourcePact;
  const baseDefaults = omitPact
    ? versionLock.bundledPlugins.filter((id) => id !== "pact")
    : [...versionLock.bundledPlugins];
  const defaults =
    hasSourceLens && !baseDefaults.includes("lens")
      ? [...baseDefaults, "lens"]
      : baseDefaults;
  const requiredComponents = omitPact
    ? versionLock.requiredComponents.filter((c) => c !== "PACT-MEMORY-COMMIT")
    : versionLock.requiredComponents;
  await fs.mkdir(path.join(destDir, "empty-plugins"));
  const required = [...requiredComponents, ...defaults.map(id => `plugins/${id}`)];
  for (const component of [...required, ...versionLock.optionalComponents]) {
    let src = path.join(source.rootDir, component);
    // Desktop runtime archives stage memory separately from the recorder.
    if (component === "plugins/pact" && !(await pathExists(src))) {
      src = path.join(source.rootDir, "staged-plugins", "pact");
    }
    if (!(await pathExists(src))) {
      if (required.includes(component)) throw new Error(`Missing required Nexus component ${component}`);
      continue;
    }
    const dst = path.join(destDir, component);
    await fs.mkdir(path.dirname(dst), { recursive: true });
    await fs.cp(src, dst, {
      recursive: true,
      dereference: false,
      verbatimSymlinks: true,
      filter: (entry) => !PRUNED_NAMES.has(path.basename(entry)),
    });
    bundledComponents.push(component);
  }

  await fs.access(path.join(destDir, "gateway", "scripts", "gateway-serve.mjs"));
  await assertGatewayLibsqlBundled(destDir);
  await assertKnownBundledDigestsBundled(destDir);
  const memoryCommit = await readOptionalTrimmed(path.join(destDir, "PACT-MEMORY-COMMIT"));
  if (!omitPact && !/^[0-9a-f]{40}$/.test(memoryCommit || "")) {
    throw new Error("Invalid PACT-MEMORY-COMMIT");
  }
  for (const id of defaults) {
    const dir = path.join(destDir, "plugins", id);
    const plugin = JSON.parse(await fs.readFile(path.join(dir, "nexus-plugin.json"), "utf8"));
    if (plugin.id !== id || !plugin.binary) throw new Error(`Invalid bundled plugin manifest for ${id}`);
    if (!plugin.files || !Object.hasOwn(plugin.files, plugin.binary)) {
      throw new Error(`Bundled plugin ${id} has no SHA-256 for its binary`);
    }
    const realDir = await fs.realpath(dir);
    for (const [rel, digest] of Object.entries(plugin.files)) {
      if (path.isAbsolute(rel) || rel.split(/[\\/]/).includes("..")) {
        throw new Error(`Invalid bundled plugin path for ${id}: ${rel}`);
      }
      const file = await fs.realpath(path.join(dir, rel));
      const prefix = realDir + path.sep;
      const inside =
        process.platform === "win32"
          ? file.toLowerCase().startsWith(prefix.toLowerCase())
          : file.startsWith(prefix);
      if (!inside || typeof digest !== "string"
          || !/^[0-9a-f]{64}$/.test(digest) || await sha256File(file) !== digest) {
        throw new Error(`Bundled plugin ${id} file ${rel} failed SHA-256 verification`);
      }
    }
    await assertExecutable(path.join(dir, plugin.binary), `plugin ${id}`);
  }

  const nexusRelBin = platformBinaryRelPath("bin/nexus");
  const nexusBin = path.join(destDir, nexusRelBin);
  const sourceCommit = await readOptionalTrimmed(path.join(source.rootDir, "SOURCE-COMMIT"));
  if (process.platform === "linux" && process.arch === "x64") {
    await verifyLinuxRelease(source.rootDir, destDir, sourceCommit, versionLock.linuxX64Release);
  }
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

  const binarySha256 = await sha256File(nexusBin);

  const manifest = {
    schemaVersion: 1,
    lensVersion: versionLock.lensVersion,
    nexusVersion: detectedVersion,
    sourceCommit: sourceCommit || null,
    binary: nexusRelBin,
    binarySha256,
    components: bundledComponents,
    defaultPlugins: defaults,
    memoryCommit,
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

  await assertPackagedCompleteness(destDir, {
    requiredPlugins: defaults,
    platform: process.platform,
  });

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

// Nexus embeds the ACP manifest but no git revision. Bind the revision and
// binary together through the release inventory pinned outside the stage.
export function matchesLinuxSourceCommit(
  rawSourceCommit,
  expectedCommit,
  expectedGatewayCommit = expectedCommit,
) {
  const actual = typeof rawSourceCommit === "string" ? rawSourceCommit.trim() : "";
  const expected = typeof expectedCommit === "string" ? expectedCommit.trim() : "";
  const expectedGw =
    typeof expectedGatewayCommit === "string" ? expectedGatewayCommit.trim() : "";
  if (
    !actual ||
    !expected ||
    !/^[0-9a-f]{40}$/i.test(expected) ||
    !expectedGw ||
    !/^[0-9a-f]{40}$/i.test(expectedGw)
  ) {
    return false;
  }
  if (actual === `${expected} (gateway: ${expectedGw})`) return true;
  return expectedGw === expected && actual === expected;
}

export function parseSha256Sums(text) {
  const expected = new Map();
  const content = typeof text === "string" ? text.replace(/\r?\n$/, "") : "";
  if (!content) return expected;
  for (const line of content.split(/\r?\n/)) {
    const match = /^([0-9a-f]{64})  (.+)$/.exec(line);
    if (!match) {
      throw new Error(`Malformed SHA256SUMS line: ${line}`);
    }
    const [, digest, rawName] = match;
    const name = rawName.startsWith("./") ? rawName.slice(2) : rawName;
    if (!name) {
      throw new Error(`Malformed SHA256SUMS entry name: ${rawName}`);
    }
    if (expected.has(name)) {
      throw new Error(`Duplicate SHA256SUMS entry: ${name}`);
    }
    expected.set(name, digest);
  }
  return expected;
}

export async function verifyLinuxRelease(stage, dest, sourceCommit, release) {
  const expectedGateway = release?.gatewaySourceCommit ?? release?.sourceCommit;
  const sums = await fs.readFile(path.join(stage, "SHA256SUMS"));
  if (crypto.createHash("sha256").update(sums).digest("hex") !== release.checksumsSha256) {
    throw new Error("Unrecognized Linux x64 SHA256SUMS");
  }
  const expected = parseSha256Sums(sums.toString("utf8"));
  const hasSeparateGatewayCommit =
    expected.has("GATEWAY-COMMIT") || await pathExists(path.join(stage, "GATEWAY-COMMIT"));
  const strictSeparateCommits =
    hasSeparateGatewayCommit ||
    Boolean(release?.traySourceCommit) ||
    Boolean(release?.mcpHubSourceCommit);
  if (strictSeparateCommits) {
    const actualSource = typeof sourceCommit === "string" ? sourceCommit.trim() : "";
    const expectedSource = typeof release?.sourceCommit === "string" ? release.sourceCommit.trim() : "";
    if (!/^[0-9a-f]{40}$/i.test(actualSource) || actualSource.toLowerCase() !== expectedSource.toLowerCase()) {
      throw new Error("SOURCE-COMMIT does not match the locked Linux x64 release");
    }
  } else if (!matchesLinuxSourceCommit(sourceCommit, release?.sourceCommit, expectedGateway)) {
    throw new Error("SOURCE-COMMIT does not match the locked Linux x64 release");
  }
  for (const name of ["SOURCE-COMMIT", "NEXUS-VERSION"]) {
    if (await sha256File(path.join(stage, name)) !== expected.get(name)) {
      throw new Error("Release mismatch: " + name);
    }
    expected.delete(name);
  }
  const partCommitChecks = [
    ["GATEWAY-COMMIT", expectedGateway, strictSeparateCommits],
    ["TRAY-COMMIT", release?.traySourceCommit, Boolean(release?.traySourceCommit)],
    ["MCP-HUB-COMMIT", release?.mcpHubSourceCommit, Boolean(release?.mcpHubSourceCommit)],
    ["ACCOUNTS-PLUGIN-COMMIT", release?.accountsSourceCommit, Boolean(release?.accountsSourceCommit)],
    ["IDENTITIES-COMMIT", release?.identitiesSourceCommit, Boolean(release?.identitiesSourceCommit)],
    ["PROXY-COMMIT", release?.proxySourceCommit, Boolean(release?.proxySourceCommit)],
    ["RECORDER-COMMIT", release?.recorderSourceCommit, Boolean(release?.recorderSourceCommit)],
    ["PACT-MEMORY-COMMIT", release?.pactMemorySourceCommit, Boolean(release?.pactMemorySourceCommit)],
    ["BRIDGE-COMMIT", release?.bridgeSourceCommit, Boolean(release?.bridgeSourceCommit)],
  ];
  for (const [fileName, expectedSha, required] of partCommitChecks) {
    const inStage = expected.has(fileName) || await pathExists(path.join(stage, fileName));
    if (!required && !inStage) continue;
    const stagePath = path.join(stage, fileName);
    if (!expected.has(fileName) || !(await pathExists(stagePath))) {
      throw new Error(`Missing required per-part commit file: ${fileName}`);
    }
    if (await sha256File(stagePath) !== expected.get(fileName)) {
      throw new Error("Release mismatch: " + fileName);
    }
    const actualSha = (await readOptionalTrimmed(stagePath)) || "";
    if (!/^[0-9a-f]{40}$/i.test(actualSha)) {
      throw new Error(`Invalid 40-char commit SHA in ${fileName}`);
    }
    if (typeof expectedSha === "string" && expectedSha.trim()) {
      if (actualSha.toLowerCase() !== expectedSha.trim().toLowerCase()) {
        throw new Error(`${fileName} does not match the locked Linux x64 release`);
      }
    }
    if (!(await pathExists(path.join(dest, fileName)))) {
      expected.delete(fileName);
    }
  }
  // The upstream inventory omits the nested checksum list.
  expected.set("acp/SHA256SUMS", release.acpChecksumsSha256);
  const binary = await fs.readFile(path.join(dest, "bin/nexus"));
  const manifest = await fs.readFile(path.join(dest, "acp/manifest.json"));
  if (!manifest.length || !binary.includes(manifest)) {
    throw new Error("acp/manifest.json does not match the bundled Nexus binary");
  }
  async function verifyDirectory(relative) {
    for (const entry of await fs.readdir(path.join(dest, relative), { withFileTypes: true })) {
      const name = path.join(relative, entry.name);
      if (entry.isDirectory()) {
        await verifyDirectory(name);
      } else if (name !== "node-runtime/node") {
        if (!entry.isFile() || await sha256File(path.join(dest, name)) !== expected.get(name)) {
          throw new Error("Release mismatch: " + name);
        }
        expected.delete(name);
      }
    }
  }
  await verifyDirectory("");
  if (expected.size) throw new Error("Missing release file: " + expected.keys().next().value);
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
  const probeEnv = process.platform === "win32"
    ? {
        PATH: env.PATH || process.env.PATH || "",
        SystemRoot: env.SystemRoot || process.env.SystemRoot || "C:\\Windows",
        SYSTEMROOT: env.SYSTEMROOT || process.env.SYSTEMROOT || "C:\\Windows",
      }
    : { PATH: env.PATH || "/usr/bin:/bin" };
  const probe = spawnSync(nexusBin, ["--version"], {
    encoding: "utf8",
    timeout: 5000,
    env: probeEnv,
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
    await fs.access(p, process.platform === "win32" ? 0 /* F_OK */ : 1 /* X_OK */);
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
  const rel = platformBinaryRelPath(path.join("bin", "nexus"));
  const bin = path.join(dir, rel);
  if (!(await hasExecutable(bin))) {
    throw new Error(`${label} (${dir}) does not contain an executable ${rel}`);
  }
}
