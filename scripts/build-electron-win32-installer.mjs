#!/usr/bin/env node
/**
 * Build the per-user one-click Windows NSIS installer (`Egregore_Lens-<ver>-win32-x64-setup.exe`)
 * from an unpacked Windows Electron prealpha bundle directory.
 *
 * Usage:
 *   node scripts/build-electron-win32-installer.mjs [--source-dir <DIR>] [--skip-prealpha]
 */

import { verifyNexusPackage } from "./verify-nexus-package.mjs";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { requireHistorySoak, requireSoakedPayload } from "./history-soak.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const soak = requireHistorySoak(root);
const packageJson = JSON.parse(
  await fs.readFile(path.join(root, "package.json"), "utf8"),
);

if (process.platform !== "win32") {
  throw new Error(`Windows installer packaging requires win32; got ${process.platform}.`);
}

let explicitSourceDir = null;
let skipPrealpha = false;
for (let i = 2; i < process.argv.length; i += 1) {
  const arg = process.argv[i];
  if (arg === "--source-dir") {
    i += 1;
    explicitSourceDir = path.resolve(process.argv[i]);
  } else if (arg === "--skip-prealpha") {
    skipPrealpha = true;
  } else {
    throw new Error(`Unknown argument: ${arg}`);
  }
}

const outRoot = path.join(root, "dist-electron");
const sourceDir =
  explicitSourceDir ||
  path.join(outRoot, `egregore-lens-electron-prealpha-win32-${process.arch}`);
const nsiScript = path.join(root, "scripts", "windows", "lens-installer.nsi");
const iconFile = path.join(root, "public", "lens-icon.ico");
const outputName = `${soak.trial ? "TRIAL-NOT-FOR-DISTRIBUTION-" : ""}Egregore_Lens-${packageJson.version}-win32-${process.arch}-setup.exe`;
const outputExe = path.join(outRoot, outputName);
const shaPath = `${outputExe}.sha256`;

if (!skipPrealpha && !explicitSourceDir) {
  await run("npm.cmd", ["run", "electron:prealpha"]);
}

await fs.access(path.join(sourceDir, "egregore-lens.exe"));
await fs.access(path.join(sourceDir, "resources", "python", "python.exe"));
await fs.access(path.join(sourceDir, "resources", "nexus", "bin", "nexus.exe"));
await fs.access(nsiScript);
await fs.access(iconFile);

requireSoakedPayload(sourceDir, soak);
await writeInstallManifest(sourceDir);
await verifyNexusPackage(sourceDir);

const makensis = await resolveMakensis();
await fs.mkdir(outRoot, { recursive: true });
await fs.rm(outputExe, { force: true });

await run(makensis, [
  `/DAPP_VERSION=${packageJson.version}`,
  `/DSOURCE_DIR=${sourceDir}`,
  `/DOUTPUT_EXE=${outputExe}`,
  `/DICON_FILE=${iconFile}`,
  nsiScript,
]);

const digest = crypto.createHash("sha256").update(await fs.readFile(outputExe)).digest("hex");
await fs.writeFile(shaPath, `${digest}  ${outputName}\n`, "utf8");

console.log(`Windows one-click installer: ${path.relative(root, outputExe)}`);
console.log(`SHA-256: ${digest}`);

async function writeInstallManifest(dir) {
  const manifestName = "install-manifest.txt";
  const entries = [];
  async function walk(current) {
    const items = await fs.readdir(current, { withFileTypes: true });
    for (const item of items) {
      const full = path.join(current, item.name);
      if (item.isDirectory()) {
        await walk(full);
      } else if (item.isFile()) {
        const rel = path.relative(dir, full).replaceAll("/", "\\");
        if (rel.toLowerCase() === manifestName) continue;
        const stat = await fs.stat(full);
        entries.push(`${rel}|${stat.size}`);
      }
    }
  }
  await walk(dir);
  entries.sort();
  await fs.writeFile(path.join(dir, manifestName), entries.join("\r\n") + "\r\n", "utf8");
}

async function resolveMakensis() {
  const candidates = [
    process.env.MAKENSIS,
    "C:\\Program Files (x86)\\NSIS\\makensis.exe",
    "C:\\Program Files\\NSIS\\makensis.exe",
    "makensis.exe",
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (candidate.includes("\\")) {
      try {
        await fs.access(candidate);
        return candidate;
      } catch {
        continue;
      }
    }
    return candidate;
  }
  throw new Error("NSIS makensis.exe not found (install NSIS or set MAKENSIS).");
}

async function run(command, args) {
  const child = spawn(command, args, {
    cwd: root,
    stdio: "inherit",
    shell: command.endsWith(".cmd"), // Node starts .cmd files only through a shell.
  });
  const code = await new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", resolve);
  });
  if (code !== 0) {
    throw new Error(`${command} ${args.join(" ")} exited with ${code}`);
  }
}
