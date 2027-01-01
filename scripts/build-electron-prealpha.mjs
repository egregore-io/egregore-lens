import { stampReleaseChannel, verifyNexusPackage } from "./verify-nexus-package.mjs";
import { bundleOfficeCli } from "./bundle-officecli.mjs";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const packageJsonPath = path.join(root, "package.json");
const packageJson = JSON.parse(await fs.readFile(packageJsonPath, "utf8"));

const supportedPlatforms = new Set(["linux", "win32"]);
if (!supportedPlatforms.has(process.platform)) {
  throw new Error(
    `Electron prealpha packaging supports linux and win32; got ${process.platform}.`,
  );
}
const isWindows = process.platform === "win32";

const skipBuild =
  process.argv.includes("--skip-build") ||
  process.env.LENS_ELECTRON_PREALPHA_SKIP_BUILD === "1";

// Reusing earlier output is refused: it could predate the approved patched vim
// core, and only a fresh build runs the vim core guard. Refused before anything
// is copied, deleted or downloaded.
if (skipBuild) {
  console.error(
    "Refused: --skip-build / LENS_ELECTRON_PREALPHA_SKIP_BUILD would package an existing dist/ that no current build verified. Run without it so the build (and its vim core guard) runs first.",
  );
  process.exit(2);
}

const { bundleDiscussionsHost } = await import("./bundle-discussions-host.mjs");
const { bundleElectronPython } = await import("./bundle-electron-python.mjs");
const { bundleElectronNexus, NEXUS_VERSION_LOCK_FILE } = await import("./bundle-electron-nexus.mjs");
const { cleanSource } = await import("./history-soak.mjs");
function stamp() {
  if (process.env.LENS_TRIAL_BUILD === "1") return null;
  try { return cleanSource(root); }
  catch { return null; } // Unstamped development bundles cannot be released.
}
const source = stamp();
if (!skipBuild) {
  const existingNodeOptions = process.env.NODE_OPTIONS || "";
  const nodeOptions = existingNodeOptions.includes("--max-old-space-size")
    ? existingNodeOptions
    : [existingNodeOptions, "--max-old-space-size=4096"].filter(Boolean).join(" ");
  await run(isWindows ? "npm.cmd" : "npm", ["run", "build"], {
    NODE_OPTIONS: nodeOptions,
    LENS_BUILD_FLAVOR: "prealpha-dev",
    LENS_PRESERVE_LOGGING: "1",
    VITE_LENS_DATA_LOGS: "1",
    VITE_LENS_DEV_LOGS: "1",
    VITE_LENS_INTERACTION_LOGS: "1",
    VITE_LENS_PRESERVE_LOGGING: "1",
    VITE_LENS_RENDERER_LOGS: "1",
  });
}

const appId = `egregore-lens-electron-prealpha-${process.platform}-${process.arch}`;
const outRoot = path.join(root, "dist-electron");
const outDir = path.join(outRoot, appId);
const resourcesDir = path.join(outDir, "resources");
const appDir = path.join(resourcesDir, "app");
const electronDist = path.join(root, "node_modules", "electron", "dist");
const electronBinary = path.join(outDir, isWindows ? "electron.exe" : "electron");
const appBinary = path.join(outDir, isWindows ? "egregore-lens.exe" : "egregore-lens");

await ensureElectronRuntime(electronDist);
await assertDirectory(electronDist, "Electron runtime");
await assertDirectory(path.join(root, "dist"), "frontend dist");
await assertDirectory(path.join(root, "electron"), "Electron main process files");
await assertDirectory(path.join(root, "src-tauri", "src-python"), "Python bridge source");
await assertDirectory(path.join(root, "plugins"), "bundled plugins");

async function ensureElectronRuntime(distDir) {
  try {
    const stat = await fs.stat(distDir);
    if (stat.isDirectory()) return;
  } catch {
    // Missing after a clean install because Electron 42 dropped postinstall.
  }
  const installScript = path.join(root, "node_modules", "electron", "install.js");
  await fs.access(installScript);
  await run(process.execPath, [installScript]);
}

await fs.rm(outDir, { recursive: true, force: true });
await fs.mkdir(outRoot, { recursive: true });
await fs.cp(electronDist, outDir, { recursive: true, dereference: true });
await fs.rm(path.join(resourcesDir, "default_app.asar"), { force: true });
await fs.rename(electronBinary, appBinary);
await fs.mkdir(appDir, { recursive: true });

await copyAppEntry("dist");
await bundleDiscussionsHost();
await copyAppEntry("electron");
await copyAppEntry(path.join("node_modules", "ws"));
await copyAppEntry(path.join("node_modules", "@egregore", "nexus-sdk"));
await copyNodePty();
await copyAppEntry(path.join("src-tauri", "src-python"));
await copyAppEntry("plugins");
await bundleOfficeCli(appDir);
// The lens-cmd command (shell shims for POSIX / Git Bash, plus .cmd shims for cmd / PowerShell).
await copyAppEntry(path.join("scripts", "lens-cmd"));
await copyAppEntry(path.join("scripts", "lens"));
await copyAppEntry(path.join("scripts", "lens-cli"));
if (isWindows) {
  await copyAppEntry(path.join("scripts", "lens-cmd.cmd"));
  await copyAppEntry(path.join("scripts", "lens.cmd"));
}
await fs.copyFile(
  path.join(root, NEXUS_VERSION_LOCK_FILE),
  path.join(appDir, NEXUS_VERSION_LOCK_FILE),
);

const bundledPython = await bundleElectronPython({ root, outDir, appDir });
const bundledNexus = await bundleElectronNexus({ root, outDir, packageJson });

// Stamp only after the staged Nexus files have passed their inventory check.
await stampReleaseChannel(outDir, Boolean(bundledNexus));
await verifyNexusPackage(outDir);

await fs.writeFile(
  path.join(appDir, "package.json"),
  JSON.stringify(
    {
      name: "egregore-lens-electron-prealpha",
      version: packageJson.version,
      private: true,
      main: "electron/main.cjs",
      description: "Egregore Lens Electron prealpha app bundle.",
    },
    null,
    2,
  ) + "\n",
);

const entrypoint = isWindows ? "run-egregore-lens.cmd" : "run-egregore-lens";
if (isWindows) {
  await fs.writeFile(
    path.join(outDir, entrypoint),
    `@echo off\r
setlocal\r
set "HERE=%~dp0"\r
set "BUNDLED_PYTHON=%HERE%resources\\python\\python.exe"\r
set "BUNDLED_NEXUS_DIR=%HERE%resources\\nexus"\r
if "%LENS_PYTHON%"=="" (\r
  if not exist "%BUNDLED_PYTHON%" (\r
    echo Egregore Lens: bundled Python runtime missing at %BUNDLED_PYTHON% 1>&2\r
    exit /b 1\r
  )\r
  set "LENS_PYTHON=%BUNDLED_PYTHON%"\r
  set "PYTHONNOUSERSITE=1"\r
  set "PYTHONHOME="\r
  set "VIRTUAL_ENV="\r
)\r
if "%LENS_BUNDLED_NEXUS_DIR%"=="" if exist "%BUNDLED_NEXUS_DIR%" set "LENS_BUNDLED_NEXUS_DIR=%BUNDLED_NEXUS_DIR%"\r
set "NODE_ENV=production"\r
if "%LENS_BUILD_FLAVOR%"=="" set "LENS_BUILD_FLAVOR=prealpha-dev"\r
if "%LENS_DEV_LOGS%"=="" set "LENS_DEV_LOGS=1"\r
if "%LENS_PRESERVE_LOGGING%"=="" set "LENS_PRESERVE_LOGGING=1"\r
if "%PYTHONUNBUFFERED%"=="" set "PYTHONUNBUFFERED=1"\r
if "%RUST_BACKTRACE%"=="" set "RUST_BACKTRACE=1"\r
"%HERE%egregore-lens.exe" %*\r
`,
    "utf8",
  );
} else {
  await fs.writeFile(
    path.join(outDir, entrypoint),
    `#!/usr/bin/env bash
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
BUNDLED_PYTHON="$HERE/resources/python/bin/python3"
BUNDLED_NEXUS_DIR="$HERE/resources/nexus"

if [[ -z "\${LENS_PYTHON:-}" ]]; then
  if [[ ! -x "$BUNDLED_PYTHON" ]]; then
    echo "Egregore Lens: bundled Python runtime missing at $BUNDLED_PYTHON" >&2
    exit 1
  fi
  export LENS_PYTHON="$BUNDLED_PYTHON"
  export PYTHONNOUSERSITE=1
  unset PYTHONHOME VIRTUAL_ENV
fi

if [[ -z "\${LENS_BUNDLED_NEXUS_DIR:-}" && -d "$BUNDLED_NEXUS_DIR" ]]; then
  export LENS_BUNDLED_NEXUS_DIR="$BUNDLED_NEXUS_DIR"
fi

export NODE_ENV=production
export LENS_BUILD_FLAVOR="\${LENS_BUILD_FLAVOR:-prealpha-dev}"
export LENS_DEV_LOGS="\${LENS_DEV_LOGS:-1}"
export LENS_PRESERVE_LOGGING="\${LENS_PRESERVE_LOGGING:-1}"
export PYTHONUNBUFFERED="\${PYTHONUNBUFFERED:-1}"
export RUST_BACKTRACE="\${RUST_BACKTRACE:-1}"
export ELECTRON_ENABLE_LOGGING="\${ELECTRON_ENABLE_LOGGING:-1}"
export ELECTRON_ENABLE_STACK_DUMPING="\${ELECTRON_ENABLE_STACK_DUMPING:-1}"
if [[ "\${LENS_ELECTRON_ENABLE_CHROME_SANDBOX:-}" == "1" ]]; then
  exec "$HERE/egregore-lens" "$@"
fi
exec "$HERE/egregore-lens" --no-sandbox "$@"
`,
    { mode: 0o755 },
  );
}

await fs.writeFile(
  path.join(outDir, "PREALPHA.md"),
  isWindows
    ? `# Egregore Lens Electron Prealpha

Version: ${packageJson.version}
Platform: ${process.platform}-${process.arch}

Run:

\`\`\`cmd
run-egregore-lens.cmd
\`\`\`

You can also launch \`egregore-lens.exe\` directly.

This prealpha bundle ships a self-contained relocatable Python ${bundledPython.version} runtime
and all Lens Python dependencies at resources\\python (set LENS_PYTHON only to override it),
plus the bundled Nexus runtime at resources\\nexus.
`
    : `# Egregore Lens Electron Prealpha

Version: ${packageJson.version}
Platform: ${process.platform}-${process.arch}

Run:

\`\`\`bash
./run-egregore-lens
\`\`\`

This prealpha bundle ships a self-contained relocatable Python ${bundledPython.version} runtime
and all Lens Python dependencies at resources/python (set LENS_PYTHON only to override it).
This dev prealpha keeps Lens data/interaction/renderer logging compiled in,
ships source maps, avoids frontend minification, forwards renderer console
messages through Electron, writes Python logs under the Lens data home, and
launches with unbuffered Python plus backtraces enabled.
The launcher passes --no-sandbox by default because this unpacked Linux build
does not install chrome-sandbox with setuid root permissions.
`,
);

await fs.writeFile(
  path.join(outDir, "build-manifest.json"),
  JSON.stringify(
    {
      name: appId,
      version: packageJson.version,
      flavor: "prealpha-dev",
      lensCommit: source && JSON.stringify(source) === JSON.stringify(stamp()) ? source.commit : null,
      archiveDigest: source?.archiveDigest,
      platform: process.platform,
      arch: process.arch,
      generatedAt: new Date().toISOString(),
      entrypoint,
      appDir: "resources/app",
      python: bundledPython.relativePython,
      pythonVersion: bundledPython.version,
      nexus: bundledNexus
        ? {
            dir: bundledNexus.relativeDir,
            binary: bundledNexus.relativeBin,
            version: bundledNexus.nexusVersion,
            binarySha256: bundledNexus.binarySha256,
          }
        : null,
      logging: {
        frontendDevLogsCompiledIn: true,
        frontendMinified: false,
        sourceMaps: true,
        pythonUnbuffered: true,
        rustBacktrace: true,
        electronConsoleForwarding: true,
      },
    },
    null,
    2,
  ) + "\n",
);

console.log(`Electron prealpha build: ${path.relative(root, outDir)}`);

async function run(command, args, env = {}) {
  const child = spawn(command, args, {
    cwd: root,
    env: { ...process.env, ...env },
    stdio: "inherit",
    shell: isWindows && command.toLowerCase().endsWith(".cmd"),
  });
  const code = await new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", resolve);
  });
  if (code !== 0) {
    throw new Error(`${command} ${args.join(" ")} exited with ${code}`);
  }
}

async function assertDirectory(dir, label) {
  try {
    const stat = await fs.stat(dir);
    if (stat.isDirectory()) return;
  } catch {
    // handled below
  }
  throw new Error(`${label} not found at ${path.relative(root, dir)}`);
}

async function copyNodePty() {
  const rel = path.join("node_modules", "node-pty");
  const source = path.join(root, rel);
  const destination = path.join(appDir, rel);
  await assertDirectory(source, "node-pty runtime dependency");
  const nativeCandidates = [
    path.join(source, "build", "Release", "pty.node"),
    path.join(source, "prebuilds", `${process.platform}-${process.arch}`, "pty.node"),
  ];
  let foundNative = null;
  for (const candidate of nativeCandidates) {
    try {
      const stat = await fs.stat(candidate);
      if (stat.isFile()) {
        foundNative = candidate;
        break;
      }
    } catch {
      // check next candidate
    }
  }
  if (!foundNative) {
    throw new Error(
      `node-pty native addon missing for ${process.platform}-${process.arch}; expected one of: ${nativeCandidates.map((p) => path.relative(root, p)).join(", ")}`,
    );
  }
  const skippedTopDirs = new Set(["src", "deps", "third_party", "typings", "scripts"]);
  await fs.cp(source, destination, {
    recursive: true,
    dereference: true,
    filter: (src) => {
      if (!shouldCopyAppFile(src)) return false;
      const inner = path.relative(source, src);
      if (!inner) return true;
      const parts = inner.split(path.sep);
      if (skippedTopDirs.has(parts[0])) return false;
      if (parts[0] === "prebuilds" && parts.length >= 2 && parts[1] !== `${process.platform}-${process.arch}`) {
        return false;
      }
      if (
        parts[0] === "build" &&
        parts.length === 2 &&
        (parts[1] === "Makefile" || parts[1] === "config.gypi" || parts[1].endsWith(".Makefile") || parts[1].endsWith(".target.mk"))
      ) {
        return false;
      }
      if (src.endsWith(".obj") || src.endsWith(".o") || src.endsWith(".a") || src.endsWith(".pdb")) {
        return false;
      }
      return true;
    },
  });
}

async function copyAppEntry(relativePath) {
  const source = path.join(root, relativePath);
  const destination = path.join(appDir, relativePath);
  await fs.cp(source, destination, {
    recursive: true,
    dereference: true,
    filter: shouldCopyAppFile,
  });
}

function shouldCopyAppFile(source) {
  const rel = path.relative(root, source);
  const parts = rel.split(path.sep);
  if (parts.includes("__pycache__") || parts.includes(".pytest_cache")) return false;
  if (parts.includes("tests") || parts.includes("__tests__")) return false;
  if (/\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(path.basename(source))) return false;
  if (source.endsWith(".pyc") || source.endsWith(".pyo")) return false;
  return true;
}
