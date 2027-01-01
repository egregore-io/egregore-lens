import { verifyNexusPackage } from "./verify-nexus-package.mjs";
import {
  assertNoBundledClaudeBinary,
  assertPackagedCompleteness,
  readNexusVersionLock,
} from "./bundle-electron-nexus.mjs";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { renderUserLauncherEnvSnippet } from "./build-electron-deb.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function renderAppRunScript() {
  return `#!/usr/bin/env bash
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
BUNDLED_PYTHON="$HERE/usr/lib/egregore-lens/resources/python/bin/python3"
BUNDLED_NEXUS_DIR="$HERE/usr/lib/egregore-lens/resources/nexus"

if [[ -z "\${LENS_PYTHON:-}" ]]; then
  if [[ ! -x "$BUNDLED_PYTHON" ]]; then
    echo "Egregore Lens: bundled Python runtime missing at $BUNDLED_PYTHON" >&2
    exit 1
  fi
  export LENS_PYTHON="$BUNDLED_PYTHON"
  export PYTHONNOUSERSITE=1
  export PYTHONDONTWRITEBYTECODE=1
  unset PYTHONHOME VIRTUAL_ENV
fi

if [[ -z "\${LENS_BUNDLED_NEXUS_DIR:-}" && -d "$BUNDLED_NEXUS_DIR" ]]; then
  export LENS_BUNDLED_NEXUS_DIR="$BUNDLED_NEXUS_DIR"
fi

if [[ -n "\${HOME:-}" ]]; then
  for _user_bin in "$HOME/.local/bin" "$HOME/.opencode/bin" "$HOME/.bun/bin" "$HOME/.cargo/bin" "$HOME/.hermes/bin"; do
    case ":\${PATH:-}:" in
      *":$_user_bin:"*) ;;
      *) export PATH="$_user_bin\${PATH:+:$PATH}" ;;
    esac
  done
  unset _user_bin
fi

${renderUserLauncherEnvSnippet()}

export NODE_ENV=production
export LENS_BUILD_FLAVOR="\${LENS_BUILD_FLAVOR:-prealpha-dev}"
export LENS_DEV_LOGS="\${LENS_DEV_LOGS:-1}"
export LENS_PRESERVE_LOGGING="\${LENS_PRESERVE_LOGGING:-1}"
export PYTHONUNBUFFERED="\${PYTHONUNBUFFERED:-1}"
export RUST_BACKTRACE="\${RUST_BACKTRACE:-1}"
export ELECTRON_ENABLE_LOGGING="\${ELECTRON_ENABLE_LOGGING:-1}"
export ELECTRON_ENABLE_STACK_DUMPING="\${ELECTRON_ENABLE_STACK_DUMPING:-1}"
if [[ "\${LENS_ELECTRON_ENABLE_CHROME_SANDBOX:-}" == "1" ]]; then
  exec "$HERE/usr/lib/egregore-lens/egregore-lens" "$@"
fi
exec "$HERE/usr/lib/egregore-lens/egregore-lens" --no-sandbox "$@"
`;
}

async function main() {
  const packageJson = JSON.parse(
    await fs.readFile(path.join(root, "package.json"), "utf8"),
  );

  if (process.platform !== "linux") {
    throw new Error(`AppImage packaging requires linux; got ${process.platform}.`);
  }

  const appImageArch = archFor(process.arch);
  const outRoot = path.join(root, "dist-electron");
  const prealphaDir = path.join(
    outRoot,
    `egregore-lens-electron-prealpha-linux-${process.arch}`,
  );
  const appImageWorkRoot = path.join(outRoot, "appimage");
  const appDir = path.join(appImageWorkRoot, "AppDir");
  const payloadDir = path.join(appDir, "usr", "lib", "egregore-lens");
  const desktopPath = path.join(appDir, "egregore-lens.desktop");
  const runtimePath = path.join(appImageWorkRoot, `runtime-${appImageArch}`);
  const squashfsPath = path.join(appImageWorkRoot, "egregore-lens.squashfs");
  const skipPrealpha =
    process.argv.includes("--skip-prealpha") ||
    process.env.LENS_ELECTRON_APPIMAGE_SKIP_PREALPHA === "1";

  // Reusing earlier output is refused: it could predate the approved patched vim
  // core, and only a fresh build runs the vim core guard. Refused before anything
  // is copied, deleted or downloaded.
  if (skipPrealpha) {
    console.error(
      "Refused: --skip-prealpha / LENS_ELECTRON_APPIMAGE_SKIP_PREALPHA would package an existing prealpha bundle that no current build verified. Run without it so the build (and its vim core guard) runs first.",
    );
    process.exit(2);
  }

  const { requireHistorySoak, requireSoakedPayload } = await import("./history-soak.mjs");
  const soak = requireHistorySoak(root);
  const outputPath = path.join(
    outRoot,
    `${soak.trial ? "TRIAL-NOT-FOR-DISTRIBUTION-" : ""}Egregore_Lens-${packageJson.version}-prealpha-linux-${appImageArch}.AppImage`,
  );

  if (!skipPrealpha) {
    await run(process.platform === "win32" ? "npm.cmd" : "npm", [
      "run",
      "electron:prealpha",
    ]);
  }

  await assertDirectory(prealphaDir, "Electron prealpha bundle");
  requireSoakedPayload(prealphaDir, soak);
  await prepareAppDir({ prealphaDir, appDir, payloadDir, desktopPath });
  await verifyNexusPackage(payloadDir);
  const versionLock = await readNexusVersionLock({ root });
  await assertPackagedCompleteness(path.join(payloadDir, "resources", "nexus"), {
    versionLock,
    platform: process.platform,
  });
  await assertNoBundledClaudeBinary(payloadDir);
  await ensureRuntime({ appImageWorkRoot, runtimePath, appImageArch });
  await buildAppImage({ appDir, squashfsPath, runtimePath, outputPath });

  console.log(`Electron AppImage: ${path.relative(root, outputPath)}`);
}

async function prepareAppDir({ prealphaDir, appDir, payloadDir, desktopPath }) {
  const prealphaPythonDir = path.join(prealphaDir, "resources", "python");
  const prealphaNexusDir = path.join(prealphaDir, "resources", "nexus");
  await assertDirectory(prealphaPythonDir, "bundled Python runtime");
  let hasBundledNexus = false;
  try {
    hasBundledNexus = (await fs.stat(prealphaNexusDir)).isDirectory();
  } catch {
    hasBundledNexus = false;
  }

  await fs.rm(appDir, { recursive: true, force: true });
  await fs.mkdir(payloadDir, { recursive: true });
  await fs.cp(prealphaDir, payloadDir, {
    recursive: true,
    dereference: true,
    filter: (source) => {
      if (source === prealphaPythonDir || source.startsWith(prealphaPythonDir + path.sep)) {
        return false;
      }
      if (
        hasBundledNexus &&
        (source === prealphaNexusDir || source.startsWith(prealphaNexusDir + path.sep))
      ) {
        return false;
      }
      return shouldCopyPayloadFile(prealphaDir, source);
    },
  });
  // Preserve internal relative symlinks inside resources/python (e.g. python3 -> python3.x,
  // libpython3.x.so -> libpython3.x.so.1.0) so the AppImage stays compact and relocatable.
  await fs.cp(prealphaPythonDir, path.join(payloadDir, "resources", "python"), {
    recursive: true,
    dereference: false,
    verbatimSymlinks: true,
    filter: (source) => shouldCopyPayloadFile(prealphaDir, source),
  });
  await assertExecutable(
    path.join(payloadDir, "resources", "python", "bin", "python3"),
    "AppDir bundled Python interpreter",
  );
  if (hasBundledNexus) {
    await fs.cp(prealphaNexusDir, path.join(payloadDir, "resources", "nexus"), {
      recursive: true,
      dereference: false,
      verbatimSymlinks: true,
      filter: (source) => shouldCopyPayloadFile(prealphaDir, source),
    });
    await assertExecutable(
      path.join(payloadDir, "resources", "nexus", "bin", "nexus"),
      "AppDir bundled Nexus binary",
    );
  }

  await fs.mkdir(path.join(appDir, "usr", "bin"), { recursive: true });
  await fs.symlink("../lib/egregore-lens/egregore-lens", path.join(appDir, "usr", "bin", "egregore-lens"));

  const iconSource = path.join(root, "public", "lens-icon.png");
  await fs.copyFile(iconSource, path.join(appDir, "egregore-lens.png"));
  await fs.copyFile(iconSource, path.join(appDir, ".DirIcon"));
  const iconDir = path.join(appDir, "usr", "share", "icons", "hicolor", "512x512", "apps");
  await fs.mkdir(iconDir, { recursive: true });
  await fs.copyFile(iconSource, path.join(iconDir, "egregore-lens.png"));

  await fs.writeFile(
    desktopPath,
    `[Desktop Entry]
Type=Application
Name=Egregore Lens
Comment=Agentic workspace suite
Exec=egregore-lens
Icon=egregore-lens
Categories=Development;Utility;
Terminal=false
StartupWMClass=egregore-lens-electron-prealpha
`,
  );

  await fs.writeFile(
    path.join(appDir, "AppRun"),
    renderAppRunScript(),
    { mode: 0o755 },
  );
}

async function ensureRuntime({ appImageWorkRoot, runtimePath, appImageArch }) {
  if (process.env.APPIMAGE_RUNTIME) {
    await fs.copyFile(process.env.APPIMAGE_RUNTIME, runtimePath);
    await fs.chmod(runtimePath, 0o755);
    return;
  }
  try {
    const stat = await fs.stat(runtimePath);
    if (stat.isFile() && stat.size > 0) return;
  } catch {
    // download below
  }
  await fs.mkdir(appImageWorkRoot, { recursive: true });
  const runtimeUrl =
    `https://github.com/AppImage/type2-runtime/releases/download/continuous/runtime-${appImageArch}`;
  await run("curl", ["-L", "--fail", "-o", runtimePath, runtimeUrl]);
  await fs.chmod(runtimePath, 0o755);
}

async function buildAppImage({ appDir, squashfsPath, runtimePath, outputPath }) {
  await fs.rm(squashfsPath, { force: true });
  await run("mksquashfs", [
    appDir,
    squashfsPath,
    "-root-owned",
    "-noappend",
    "-comp",
    "gzip",
  ]);
  await fs.writeFile(outputPath, await fs.readFile(runtimePath));
  await fs.appendFile(outputPath, await fs.readFile(squashfsPath));
  await fs.chmod(outputPath, 0o755);
}

async function run(command, args) {
  const child = spawn(command, args, {
    cwd: root,
    stdio: "inherit",
    shell: false,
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

async function assertExecutable(filePath, label) {
  try {
    await fs.access(filePath, fs.constants.X_OK);
    return;
  } catch {
    // handled below
  }
  throw new Error(`${label} not found or not executable at ${path.relative(root, filePath)}`);
}

function shouldCopyPayloadFile(prealphaDir, source) {
  const parts = path.relative(prealphaDir, source).split(path.sep);
  if (parts.includes("__pycache__") || parts.includes(".pytest_cache")) return false;
  if (source.endsWith(".pyc") || source.endsWith(".pyo")) return false;
  return true;
}

function archFor(nodeArch) {
  if (nodeArch === "x64") return "x86_64";
  if (nodeArch === "arm64") return "aarch64";
  throw new Error(`Unsupported AppImage architecture: ${nodeArch}`);
}

const isDirectExecution =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectExecution) {
  await main();
}
