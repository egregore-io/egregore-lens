#!/usr/bin/env node
/**
 * Assemble a staged Windows Nexus runtime directory (`LENS_BUNDLE_NEXUS_DIR`)
 * from the win32-x64 npm tarballs and standalone win32 plugin archives.
 *
 * Works on both Linux and Windows (requires `tar` / `tar.exe` on PATH).
 *
 * Usage:
 *   node scripts/stage-win32-nexus-runtime.mjs \
 *     --pack-dir <dir-with-npm-and-plugins> \
 *     --out <dest-runtime-dir> \
 *     [--lens-archive <tar.gz>] \
 *     [--pact-plugin <dir-or-tar.gz>] \
 *     [--pact-commit <40-hex-sha>] \
 *     [--allow-missing-pact]
 */

import { assertBundledPluginsComplete } from "./bundle-electron-nexus.mjs";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const REQUIRED_BINARIES = [
  "bin/nexus.exe",
  "bin/nexus-identities.exe",
  "bin/nexus-mcp-hub.exe",
];

const CORE_PLUGINS = ["identities", "mcp-hub", "proxy"];

export function parseArgs(argv) {
  const opts = {
    packDir: null,
    outDir: null,
    nativeTgz: null,
    gatewayTgz: null,
    libsqlTgz: null,
    accountsArchive: null,
    recorderArchive: null,
    lensArchive: null,
    pactPlugin: null,
    pactCommit: null,
    allowMissingPact: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      i += 1;
      if (i >= argv.length) throw new Error(`Missing value for ${arg}`);
      return argv[i];
    };
    if (arg === "--pack-dir") opts.packDir = path.resolve(next());
    else if (arg === "--out") opts.outDir = path.resolve(next());
    else if (arg === "--native-tgz") opts.nativeTgz = path.resolve(next());
    else if (arg === "--gateway-tgz") opts.gatewayTgz = path.resolve(next());
    else if (arg === "--libsql-tgz") opts.libsqlTgz = path.resolve(next());
    else if (arg === "--accounts-archive") opts.accountsArchive = path.resolve(next());
    else if (arg === "--recorder-archive") opts.recorderArchive = path.resolve(next());
    else if (arg === "--lens-archive") opts.lensArchive = path.resolve(next());
    else if (arg === "--pact-plugin") opts.pactPlugin = path.resolve(next());
    else if (arg === "--pact-commit") opts.pactCommit = next().trim();
    else if (arg === "--allow-missing-pact") opts.allowMissingPact = true;
    else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: node scripts/stage-win32-nexus-runtime.mjs --pack-dir <DIR> --out <DIR> [--lens-archive <TGZ>] [--pact-plugin <DIR|TGZ>] [--pact-commit <SHA>] [--allow-missing-pact]",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!opts.outDir) throw new Error("--out <DIR> is required");
  return opts;
}

async function findSingleMatch(dir, pattern, label) {
  let entries;
  try {
    entries = await fs.readdir(dir);
  } catch {
    return null;
  }
  const matches = entries.filter((name) => pattern.test(name)).sort();
  if (matches.length === 0) return null;
  if (matches.length > 1) {
    throw new Error(`Ambiguous ${label} in ${dir}: ${matches.join(", ")}`);
  }
  return path.join(dir, matches[0]);
}

function extractTarGz(archivePath, destDir) {
  // On Windows, prefer System32\tar.exe (bsdtar) over Git Bash's GNU tar.exe,
  // which misinterprets drive letters like D:\... as remote hosts.
  const tarCmd =
    process.platform === "win32"
      ? path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe")
      : "tar";
  const res = spawnSync(tarCmd, ["-xzf", archivePath, "-C", destDir], {
    encoding: "utf8",
  });
  if (res.status !== 0) {
    throw new Error(
      `Failed to extract ${archivePath} with ${tarCmd} (exit ${res.status}): ${res.stderr || res.stdout}`,
    );
  }
}

async function pathExists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(await fs.readFile(filePath));
  return hash.digest("hex");
}

async function verifyStagedPlugin(pluginDir, expectedId) {
  const manifestPath = path.join(pluginDir, "nexus-plugin.json");
  const plugin = JSON.parse(await fs.readFile(manifestPath, "utf8"));
  if (plugin.id !== expectedId || !plugin.binary) {
    throw new Error(`Invalid nexus-plugin.json in ${pluginDir}: expected id=${expectedId}`);
  }
  if (!plugin.files || !Object.hasOwn(plugin.files, plugin.binary)) {
    throw new Error(`Plugin ${expectedId} manifest is missing files entry for ${plugin.binary}`);
  }
  const realDir = await fs.realpath(pluginDir);
  for (const [rel, digest] of Object.entries(plugin.files)) {
    if (path.isAbsolute(rel) || rel.split(/[\\/]/).includes("..")) {
      throw new Error(`Unsafe file path in plugin ${expectedId}: ${rel}`);
    }
    const target = await fs.realpath(path.join(pluginDir, rel));
    if (!target.startsWith(realDir + path.sep)) {
      throw new Error(`Plugin ${expectedId} file escapes plugin dir: ${rel}`);
    }
    if (typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest)) {
      throw new Error(`Plugin ${expectedId} has invalid digest for ${rel}`);
    }
    const actual = await sha256File(target);
    if (actual !== digest) {
      throw new Error(`Plugin ${expectedId} SHA-256 mismatch for ${rel}: expected ${digest}, got ${actual}`);
    }
  }
}

async function extractPluginSource(sourcePath, destDir) {
  await fs.mkdir(destDir, { recursive: true });
  const stat = await fs.stat(sourcePath);
  if (stat.isDirectory()) {
    await fs.cp(sourcePath, destDir, { recursive: true });
    return;
  }
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "lens-win32-plugin-"));
  try {
    extractTarGz(sourcePath, tmp);
    if (await pathExists(path.join(tmp, "nexus-plugin.json"))) {
      await fs.cp(tmp, destDir, { recursive: true });
      return;
    }
    const entries = await fs.readdir(tmp, { withFileTypes: true });
    const subDirs = entries.filter((e) => e.isDirectory());
    if (subDirs.length === 1 && await pathExists(path.join(tmp, subDirs[0].name, "nexus-plugin.json"))) {
      await fs.cp(path.join(tmp, subDirs[0].name), destDir, { recursive: true });
      return;
    }
    throw new Error(`Plugin archive ${sourcePath} does not contain nexus-plugin.json at root or single subdir`);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
}

export async function stageWin32NexusRuntime(opts) {
  const npmDir = opts.packDir ? path.join(opts.packDir, "npm") : null;
  const pluginsDir = opts.packDir ? path.join(opts.packDir, "plugins") : null;

  const nativeTgz =
    opts.nativeTgz ||
    (npmDir && await findSingleMatch(npmDir, /^egregore-nexus-cli-win32-x64-msvc-.*\.tgz$/, "win32 native npm tarball"));
  const gatewayTgz =
    opts.gatewayTgz ||
    (npmDir && await findSingleMatch(npmDir, /^egregore-nexus-gateway-.*\.tgz$/, "gateway npm tarball"));
  const libsqlTgz =
    opts.libsqlTgz ||
    (npmDir && await findSingleMatch(npmDir, /^libsql-win32-x64-msvc-.*\.tgz$/, "win32 @libsql npm tarball"));
  const accountsArchive =
    opts.accountsArchive ||
    (pluginsDir && await findSingleMatch(pluginsDir, /^nexus-accounts-.*-win32-x64\.tar\.gz$/, "win32 accounts archive"));
  const recorderArchive =
    opts.recorderArchive ||
    (pluginsDir && await findSingleMatch(pluginsDir, /^nexus-pact-recorder-.*-win32-x64\.tar\.gz$/, "win32 pact-recorder archive"));
  const lensArchive =
    opts.lensArchive ||
    (pluginsDir && await findSingleMatch(pluginsDir, /^nexus-lens-.*-win32-x64\.tar\.gz$/, "win32 lens archive"));

  let pactPlugin = opts.pactPlugin;
  if (!pactPlugin && pluginsDir) {
    pactPlugin =
      (await findSingleMatch(pluginsDir, /^nexus-pact-memory-.*-win32-x64\.tar\.gz$/, "win32 pact memory archive")) ||
      (await findSingleMatch(pluginsDir, /^pact-memory-.*-win32-x64\.tar\.gz$/, "win32 pact memory archive")) ||
      ((await pathExists(path.join(pluginsDir, "pact", "nexus-plugin.json"))) ? path.join(pluginsDir, "pact") : null);
  }

  if (!nativeTgz) throw new Error("Missing win32 native npm tarball (--native-tgz or <pack-dir>/npm/egregore-nexus-cli-win32-x64-msvc-*.tgz)");
  if (!gatewayTgz) throw new Error("Missing gateway npm tarball (--gateway-tgz or <pack-dir>/npm/egregore-nexus-gateway-*.tgz)");
  if (!accountsArchive) throw new Error("Missing win32 accounts archive (--accounts-archive or <pack-dir>/plugins/nexus-accounts-*-win32-x64.tar.gz)");
  if (!recorderArchive) throw new Error("Missing win32 pact-recorder archive (--recorder-archive or <pack-dir>/plugins/nexus-pact-recorder-*-win32-x64.tar.gz)");
  if (!pactPlugin && !opts.allowMissingPact) {
    throw new Error(
      "Missing win32 pact memory plugin (--pact-plugin). Pass --allow-missing-pact only for pre-release smoke builds.",
    );
  }

  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "lens-stage-win32-nexus-"));
  try {
    const nativeExtract = path.join(tmpRoot, "native");
    const gatewayExtract = path.join(tmpRoot, "gateway");
    await fs.mkdir(nativeExtract, { recursive: true });
    await fs.mkdir(gatewayExtract, { recursive: true });

    extractTarGz(nativeTgz, nativeExtract);
    extractTarGz(gatewayTgz, gatewayExtract);

    const nativePkg = path.join(nativeExtract, "package");
    const gatewayPkg = path.join(gatewayExtract, "package");

    await fs.rm(opts.outDir, { recursive: true, force: true });
    await fs.mkdir(opts.outDir, { recursive: true });

    // 1. Native binaries, ACP adapters, and core bundled plugins
    await fs.cp(path.join(nativePkg, "bin"), path.join(opts.outDir, "bin"), { recursive: true });
    await fs.cp(path.join(nativePkg, "acp"), path.join(opts.outDir, "acp"), { recursive: true });
    await fs.cp(path.join(nativePkg, "plugins"), path.join(opts.outDir, "plugins"), { recursive: true });

    // Mirror proxy at <runtime>/nexus-proxy to match desktop runtime layout.
    if (await pathExists(path.join(opts.outDir, "plugins", "proxy"))) {
      await fs.cp(
        path.join(opts.outDir, "plugins", "proxy"),
        path.join(opts.outDir, "nexus-proxy"),
        { recursive: true },
      );
    }

    // 2. Gateway + native @libsql/win32-x64-msvc addon
    await fs.cp(gatewayPkg, path.join(opts.outDir, "gateway"), { recursive: true });
    const libsqlDest = path.join(opts.outDir, "gateway", "node_modules", "@libsql", "win32-x64-msvc");
    if (libsqlTgz) {
      const libsqlExtract = path.join(tmpRoot, "libsql");
      await fs.mkdir(libsqlExtract, { recursive: true });
      extractTarGz(libsqlTgz, libsqlExtract);
      await fs.mkdir(path.dirname(libsqlDest), { recursive: true });
      await fs.cp(path.join(libsqlExtract, "package"), libsqlDest, { recursive: true });
    }
    if (!(await pathExists(path.join(libsqlDest, "index.node")))) {
      throw new Error(
        "Missing gateway/node_modules/@libsql/win32-x64-msvc/index.node after staging (--libsql-tgz or <pack-dir>/npm/libsql-win32-x64-msvc-*.tgz)",
      );
    }

    // 3. Standalone plugins: accounts, pact-recorder, optional lens, and optional pact memory
    await extractPluginSource(accountsArchive, path.join(opts.outDir, "plugins", "accounts"));
    await extractPluginSource(recorderArchive, path.join(opts.outDir, "plugins", "pact-recorder"));

    const stagedPlugins = [...CORE_PLUGINS, "accounts", "pact-recorder"];
    if (lensArchive) {
      await extractPluginSource(lensArchive, path.join(opts.outDir, "plugins", "lens"));
      stagedPlugins.push("lens");
    }
    if (pactPlugin) {
      await extractPluginSource(pactPlugin, path.join(opts.outDir, "plugins", "pact"));
      stagedPlugins.push("pact");
      let pactCommit = opts.pactCommit;
      if (!pactCommit && opts.packDir && await pathExists(path.join(opts.packDir, "PACT-MEMORY-COMMIT"))) {
        pactCommit = (await fs.readFile(path.join(opts.packDir, "PACT-MEMORY-COMMIT"), "utf8")).trim();
      }
      if (!pactCommit && await pathExists(path.join(opts.outDir, "plugins", "pact", "PACT-MEMORY-COMMIT"))) {
        pactCommit = (await fs.readFile(path.join(opts.outDir, "plugins", "pact", "PACT-MEMORY-COMMIT"), "utf8")).trim();
      }
      if (!pactCommit || !/^[0-9a-f]{40}$/.test(pactCommit)) {
        throw new Error("Staging plugins/pact requires a valid 40-hex PACT-MEMORY-COMMIT (--pact-commit)");
      }
      await fs.writeFile(path.join(opts.outDir, "PACT-MEMORY-COMMIT"), `${pactCommit}\n`, "utf8");
    }

    // 4. Write NEXUS-VERSION from gateway/package.json
    const gwPkgJson = JSON.parse(await fs.readFile(path.join(opts.outDir, "gateway", "package.json"), "utf8"));
    if (typeof gwPkgJson.version !== "string" || !gwPkgJson.version.trim()) {
      throw new Error("gateway/package.json is missing version");
    }
    await fs.writeFile(path.join(opts.outDir, "NEXUS-VERSION"), `${gwPkgJson.version.trim()}\n`, "utf8");

    // 5. Verify required binaries, gateway, ACP, and all staged plugin hashes
    for (const relBin of REQUIRED_BINARIES) {
      if (!(await pathExists(path.join(opts.outDir, relBin)))) {
        throw new Error(`Missing required win32 binary after staging: ${relBin}`);
      }
    }
    if (!(await pathExists(path.join(opts.outDir, "gateway", "scripts", "gateway-serve.mjs")))) {
      throw new Error("Missing gateway/scripts/gateway-serve.mjs after staging");
    }
    if (!(await pathExists(path.join(opts.outDir, "acp", "manifest.json")))) {
      throw new Error("Missing acp/manifest.json after staging");
    }
    await assertBundledPluginsComplete(opts.outDir, { requiredPlugins: ["proxy"], platform: "win32" });
    for (const id of stagedPlugins) {
      await verifyStagedPlugin(path.join(opts.outDir, "plugins", id), id);
    }

    return {
      outDir: opts.outDir,
      nexusVersion: gwPkgJson.version.trim(),
      plugins: stagedPlugins,
      hasLens: Boolean(lensArchive),
      hasPact: Boolean(pactPlugin),
    };
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  const summary = await stageWin32NexusRuntime(opts);
  console.log(
    `Staged win32 Nexus ${summary.nexusVersion} runtime at ${summary.outDir} (plugins: ${summary.plugins.join(", ")})`,
  );
}
