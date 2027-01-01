import { verifyNexusPackage } from "./verify-nexus-package.mjs";
import {
  assertNoBundledClaudeBinary,
  assertPackagedCompleteness,
  readNexusVersionLock,
} from "./bundle-electron-nexus.mjs";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { requireHistorySoak, requireSoakedPayload } from "./history-soak.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const PACKAGE_NAME = "egregore-lens";
export const INSTALL_DIR = "/opt/egregore-lens";
export const LAUNCHER_PATH = `${INSTALL_DIR}/egregore-lens-launcher`;
export const BIN_LINK_PATH = "/usr/bin/egregore-lens";
export const APPARMOR_STAGE_REL = "resources/apparmor-profile";
export const APPARMOR_DEST_PATH = "/etc/apparmor.d/egregore-lens";
export const DESKTOP_ENTRY_WM_CLASS = "egregore-lens-electron-prealpha";

export const DEB_DEPENDS = [
  "curl",
  "libgtk-3-0t64 | libgtk-3-0",
  "libnotify4",
  "libnss3",
  "libxss1",
  "libxtst6",
  "xdg-utils",
  "libatspi2.0-0t64 | libatspi2.0-0",
  "libuuid1",
  "libsecret-1-0",
  "libasound2t64 | libasound2",
  "libgbm1",
  "libdrm2",
  "libxkbcommon0",
  "libcups2t64 | libcups2",
  "libatk1.0-0t64 | libatk1.0-0",
  "libatk-bridge2.0-0t64 | libatk-bridge2.0-0",
  "libglib2.0-0t64 | libglib2.0-0",
  "libcairo2",
  "libpango-1.0-0",
  "libdbus-1-3",
  "libexpat1",
  "libnspr4",
  "libxcomposite1",
  "libxdamage1",
  "libxfixes3",
  "libxrandr2",
  "libx11-6",
  "libxcb1",
  "libxext6",
  "libxi6",
  "libxcursor1",
  "libxrender1",
  "libxinerama1",
  "libwayland-client0",
  "libwayland-cursor0",
  "libwayland-egl1",
  "libepoxy0",
  "libgdk-pixbuf-2.0-0",
];

export const DEB_RECOMMENDS = [
  "libappindicator3-1 | libayatana-appindicator3-1",
];

export function debArchFor(nodeArch) {
  if (nodeArch === "x64") return "amd64";
  if (nodeArch === "arm64") return "arm64";
  throw new Error(`Unsupported Debian package architecture: ${nodeArch}`);
}

export function renderUserLauncherEnvSnippet() {
  return `# Optional user-owned launcher overrides (for example reusing an existing data
# directory without copying files). Parsed strictly without eval/source.
_lens_env_file="\${XDG_CONFIG_HOME:-\${HOME:-}/.config}/egregore-lens/launcher.env"
if [[ -n "\${HOME:-}" && -f "$_lens_env_file" && ! -L "$_lens_env_file" && -O "$_lens_env_file" ]]; then
  while IFS= read -r _lens_line || [[ -n "$_lens_line" ]]; do
    _lens_line="\${_lens_line%$'\\r'}"
    case "$_lens_line" in
      ""|\\#*) continue ;;
    esac
    _lens_key="\${_lens_line%%=*}"
    _lens_val="\${_lens_line#*=}"
    [[ "$_lens_key" == "$_lens_line" ]] && continue
    case "$_lens_key" in
      LENS_DATA_HOME|LENS_ELECTRON_USER_DATA_DIR|LENS_MOBILE_ENABLED|LENS_NEXUS_GATEWAY_URL|NEXUS_HOME|LENS_ELECTRON_DISABLE_SANDBOX)
        if [[ -z "\${!_lens_key+x}" && -n "$_lens_val" ]]; then
          export "$_lens_key=$_lens_val"
        fi
        ;;
    esac
  done < "$_lens_env_file"
  unset _lens_line _lens_key _lens_val
fi
unset _lens_env_file`;
}

export function renderLauncherScript() {
  return `#!/usr/bin/env bash
set -euo pipefail

HERE="${INSTALL_DIR}"
BUNDLED_PYTHON="$HERE/resources/python/bin/python3"
BUNDLED_NEXUS_DIR="$HERE/resources/nexus"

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

# Desktop menu / systemd-user launches do not source ~/.bashrc; include standard
# per-user tool directories unconditionally so a running Nexus daemon discovers
# newly installed CLIs immediately without a restart.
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

if [[ "\${LENS_ELECTRON_DISABLE_SANDBOX:-0}" == "1" ]]; then
  exec "$HERE/egregore-lens" --no-sandbox "$@"
fi
exec "$HERE/egregore-lens" "$@"
`;
}

const summary = "Work with Claude, Codex, Antigravity and OpenCode in one app";
const appId = "io.egregore.Lens";

export function renderAppStream() {
  return `<?xml version="1.0" encoding="UTF-8"?>
<component type="desktop-application">
  <id>${appId}</id>
  <name>Egregore Lens</name>
  <summary>${summary}</summary>
  <metadata_license>MIT</metadata_license>
  <project_license>MIT</project_license>
  <url type="homepage">https://github.com/egregore-io/egregore-lens</url>
  <categories>
    <category>Development</category>
    <category>Utility</category>
  </categories>
  <description>
    <p>${summary}. Choose a program, set it up and start a conversation in Egregore Lens.</p>
  </description>
  <launchable type="desktop-id">${PACKAGE_NAME}.desktop</launchable>
  <icon type="stock">${PACKAGE_NAME}</icon>
</component>
`;
}

export function renderDesktopEntry() {
  return `[Desktop Entry]
Type=Application
Name=Egregore Lens
Comment=${summary}.
Exec=${BIN_LINK_PATH} %U
TryExec=${BIN_LINK_PATH}
Icon=${PACKAGE_NAME}
Categories=Development;Utility;
Terminal=false
StartupNotify=true
StartupWMClass=${DESKTOP_ENTRY_WM_CLASS}
`;
}

export function renderAppArmorProfile() {
  return `# Allow unprivileged user namespaces for the Chromium sandbox on Ubuntu 24.04+.
abi <abi/4.0>,
include <tunables/global>

profile ${PACKAGE_NAME} ${INSTALL_DIR}/egregore-lens flags=(unconfined) {
  userns,

  # Site-specific additions and overrides.
  include if exists <local/${PACKAGE_NAME}>
}
`;
}

export function renderControlFile({ version, arch, installedSizeKb }) {
  return `Package: ${PACKAGE_NAME}
Version: ${version}
Section: devel
Priority: optional
Architecture: ${arch}
Installed-Size: ${installedSizeKb}
Maintainer: Egregore <support@egregore.io>
Depends: ${DEB_DEPENDS.join(", ")}
Recommends: ${DEB_RECOMMENDS.join(", ")}
Description: Egregore Lens
 ${summary}.
`;
}

export function renderPostinstScript(binDir = "/usr/bin", installDir = INSTALL_DIR) {
  return `#!/bin/sh
set -e

# Leave npm and personal commands in place, including dangling links.
if [ "$1" = configure ] && [ -x "${installDir}/resources/nexus/bin/nexus" ] &&
   [ ! -e "${binDir}/nexus" ] && [ ! -L "${binDir}/nexus" ] && ! command -v nexus >/dev/null 2>&1; then
  ln -sT "${installDir}/resources/nexus/bin/nexus" "${binDir}/nexus"
fi

SANDBOX="${INSTALL_DIR}/chrome-sandbox"
APPARMOR_SRC="${INSTALL_DIR}/${APPARMOR_STAGE_REL}"
APPARMOR_DST="${APPARMOR_DEST_PATH}"

if [ -f "$SANDBOX" ]; then
  chown root:root "$SANDBOX" || true
  chmod 4755 "$SANDBOX" || true
fi

# Install and load the AppArmor userns profile on hosts that support abi/4.0 (Ubuntu 24.04+).
if [ -f "$APPARMOR_SRC" ] && command -v apparmor_parser >/dev/null 2>&1; then
  if apparmor_status --enabled >/dev/null 2>&1 && \
     apparmor_parser --skip-kernel-load --debug "$APPARMOR_SRC" >/dev/null 2>&1; then
    mkdir -p /etc/apparmor.d
    cp -f "$APPARMOR_SRC" "$APPARMOR_DST"
    chmod 0644 "$APPARMOR_DST"
    apparmor_parser --replace --write-cache --skip-read-cache "$APPARMOR_DST" >/dev/null 2>&1 || true
  fi
fi

if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database -q /usr/share/applications >/dev/null 2>&1 || true
fi

if command -v gtk-update-icon-cache >/dev/null 2>&1; then
  gtk-update-icon-cache -q -t -f /usr/share/icons/hicolor >/dev/null 2>&1 || true
fi

# Auto-launch Egregore Lens once on fresh desktop install where a single active local
# graphical user session exists. Never runs as root, never runs in containers or upgrades,
# and never blocks or fails dpkg.
if [ "$1" = "configure" ] && [ -z "\${2:-}" ] && [ "\${LENS_DEB_NO_AUTOSTART:-0}" != "1" ] && [ ! -f /.dockerenv ]; then
  if command -v loginctl >/dev/null 2>&1 && command -v systemd-run >/dev/null 2>&1; then
    run_user_dir="\${LENS_DEB_RUN_USER_DIR:-/run/user}"
    desktop_user=""
    desktop_uid=""
    desktop_user_count=0
    seen_uids=" "
    for sid in $(loginctl list-sessions --no-legend 2>/dev/null | awk '{print $1}'); do
      stype="$(loginctl show-session "$sid" -p Type --value 2>/dev/null || true)"
      sstate="$(loginctl show-session "$sid" -p State --value 2>/dev/null || true)"
      sactive="$(loginctl show-session "$sid" -p Active --value 2>/dev/null || true)"
      sremote="$(loginctl show-session "$sid" -p Remote --value 2>/dev/null || true)"
      suid="$(loginctl show-session "$sid" -p User --value 2>/dev/null || true)"
      sname="$(loginctl show-session "$sid" -p Name --value 2>/dev/null || true)"
      if [ "$sremote" != "yes" ] && [ "$sactive" = "yes" ] && [ "$sstate" = "active" ] && \
         { [ "$stype" = "wayland" ] || [ "$stype" = "x11" ]; } && \
         [ -n "$suid" ] && [ "$suid" -ge 1000 ] 2>/dev/null && [ -n "$sname" ]; then
        case "$seen_uids" in
          *" $suid "*) ;;
          *)
            seen_uids="\${seen_uids}\${suid} "
            desktop_user_count=$((desktop_user_count + 1))
            desktop_user="$sname"
            desktop_uid="$suid"
            ;;
        esac
      fi
    done

    if [ "$desktop_user_count" -eq 1 ] && [ -n "$desktop_user" ] && [ -n "$desktop_uid" ] && \
       [ -S "$run_user_dir/$desktop_uid/bus" ]; then
      already_running=0
      if command -v pgrep >/dev/null 2>&1 && pgrep -u "$desktop_uid" -f "${INSTALL_DIR}/egregore-lens" >/dev/null 2>&1; then
        already_running=1
      fi
      if [ "$already_running" -eq 0 ]; then
        systemd-run --machine="\${desktop_user}@.host" --user --collect --no-block \
          --unit="egregore-lens-install-launch" \
          "${BIN_LINK_PATH}" >/dev/null 2>&1 || true
      fi
    fi
  fi
fi

exit 0
`;
}

export function renderPrermScript() {
  return `#!/bin/sh
set -e

INSTALL_ROOT="\${LENS_DEB_INSTALL_DIR:-${INSTALL_DIR}}"
PROC_ROOT="\${LENS_DEB_PROC_DIR:-/proc}"

read_proc_exe() {
  _exe="$(readlink "$PROC_ROOT/$1/exe" 2>/dev/null || true)"
  case "$_exe" in
    *" (deleted)") _exe="\${_exe% (deleted)}" ;;
  esac
  printf '%s' "$_exe"
}

read_proc_starttime() {
  [ -r "$PROC_ROOT/$1/stat" ] || return 0
  # Strip up to the final ") " so spaces/parens inside comm cannot shift field positions.
  # Field 20 after ") " is field 22 overall (process start time in clock ticks).
  awk '{
    i = index($0, ") ")
    rest = $0
    while ((j = index(rest, ") ")) > 0) {
      rest = substr(rest, j + 2)
    }
    if (i == 0) exit 0
    split(rest, f, " ")
    if (f[20] != "") print f[20]
  }' "$PROC_ROOT/$1/stat" 2>/dev/null || true
}

matches_owned_process() {
  _pid="$1"
  _expected_start="$2"
  [ -n "$_expected_start" ] || return 1
  _exe="$(read_proc_exe "$_pid")"
  case "$_exe" in
    "$INSTALL_ROOT"/*) ;;
    *) return 1 ;;
  esac
  _cur_start="$(read_proc_starttime "$_pid")"
  [ "$_cur_start" = "$_expected_start" ]
}

stop_owned_processes() {
  [ -d "$PROC_ROOT" ] || return 0
  owned_entries=""
  for proc_dir in "$PROC_ROOT"/[0-9]*; do
    [ -d "$proc_dir" ] || continue
    pid="\${proc_dir##*/}"
    if [ "$pid" = "$$" ] || [ "$pid" = "$PPID" ]; then
      continue
    fi
    exe="$(read_proc_exe "$pid")"
    case "$exe" in
      "$INSTALL_ROOT"/*)
        start_time="$(read_proc_starttime "$pid")"
        if [ -n "$start_time" ]; then
          owned_entries="\${owned_entries} \${pid}:\${start_time}"
        fi
        ;;
    esac
  done

  [ -n "$owned_entries" ] || return 0
  for entry in $owned_entries; do
    pid="\${entry%%:*}"
    start_time="\${entry#*:}"
    if matches_owned_process "$pid" "$start_time"; then
      kill -TERM "$pid" 2>/dev/null || true
    fi
  done

  i=0
  while [ "$i" -lt 10 ]; do
    still_alive=""
    for entry in $owned_entries; do
      pid="\${entry%%:*}"
      start_time="\${entry#*:}"
      if kill -0 "$pid" 2>/dev/null && matches_owned_process "$pid" "$start_time"; then
        still_alive="\${still_alive} \${pid}:\${start_time}"
      fi
    done
    [ -n "$still_alive" ] || return 0
    owned_entries="$still_alive"
    sleep 0.5
    i=$((i + 1))
  done

  for entry in $owned_entries; do
    pid="\${entry%%:*}"
    start_time="\${entry#*:}"
    if matches_owned_process "$pid" "$start_time"; then
      kill -KILL "$pid" 2>/dev/null || true
    fi
  done
}

if [ "$1" = "remove" ] || [ "$1" = "upgrade" ] || [ "$1" = "deconfigure" ]; then
  stop_owned_processes || true
  if [ -d "$INSTALL_ROOT/resources/python" ]; then
    find "$INSTALL_ROOT/resources/python" -type d -name "__pycache__" -exec rm -rf {} + 2>/dev/null || true
  fi
fi

exit 0
`;
}

export function renderPostrmScript(binDir = "/usr/bin", installDir = INSTALL_DIR) {
  return `#!/bin/sh
set -e

APPARMOR_DST="${APPARMOR_DEST_PATH}"

if [ "$1" = "remove" ] || [ "$1" = "purge" ]; then
  if [ "$(readlink "${binDir}/nexus" || true)" = "${installDir}/resources/nexus/bin/nexus" ]; then
    rm -f "${binDir}/nexus"
  fi
  if [ -f "$APPARMOR_DST" ]; then
    if command -v apparmor_parser >/dev/null 2>&1; then
      apparmor_parser -R "$APPARMOR_DST" >/dev/null 2>&1 || true
    fi
    rm -f "$APPARMOR_DST"
  fi
fi

if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database -q /usr/share/applications >/dev/null 2>&1 || true
fi

if command -v gtk-update-icon-cache >/dev/null 2>&1; then
  gtk-update-icon-cache -q -t -f /usr/share/icons/hicolor >/dev/null 2>&1 || true
fi

exit 0
`;
}

export function parseCliArgs(argv, env = process.env) {
  const opts = {
    appimage: env.LENS_ELECTRON_DEB_APPIMAGE || null,
    source: env.LENS_ELECTRON_DEB_SOURCE || null,
    out: env.LENS_ELECTRON_DEB_OUT || null,
    version: env.LENS_ELECTRON_DEB_VERSION || null,
    iconPng: env.LENS_ELECTRON_DEB_ICON_PNG || null,
    iconSvg: env.LENS_ELECTRON_DEB_ICON_SVG || null,
    skipPrealpha: env.LENS_ELECTRON_DEB_SKIP_PREALPHA === "1",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--appimage") {
      opts.appimage = argv[++i] ?? null;
    } else if (arg.startsWith("--appimage=")) {
      opts.appimage = arg.slice("--appimage=".length);
    } else if (arg === "--source") {
      opts.source = argv[++i] ?? null;
    } else if (arg.startsWith("--source=")) {
      opts.source = arg.slice("--source=".length);
    } else if (arg === "--out") {
      opts.out = argv[++i] ?? null;
    } else if (arg.startsWith("--out=")) {
      opts.out = arg.slice("--out=".length);
    } else if (arg === "--version") {
      opts.version = argv[++i] ?? null;
    } else if (arg.startsWith("--version=")) {
      opts.version = arg.slice("--version=".length);
    } else if (arg === "--icon-png") {
      opts.iconPng = argv[++i] ?? null;
    } else if (arg.startsWith("--icon-png=")) {
      opts.iconPng = arg.slice("--icon-png=".length);
    } else if (arg === "--icon-svg") {
      opts.iconSvg = argv[++i] ?? null;
    } else if (arg.startsWith("--icon-svg=")) {
      opts.iconSvg = arg.slice("--icon-svg=".length);
    } else if (arg === "--skip-prealpha") {
      opts.skipPrealpha = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

async function run(command, args, options = {}) {
  const child = spawn(command, args, {
    cwd: options.cwd ?? root,
    stdio: options.stdio ?? "inherit",
    shell: false,
    env: options.env ?? process.env,
  });
  const code = await new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", resolve);
  });
  if (code !== 0) {
    throw new Error(`${command} ${args.join(" ")} exited with ${code}`);
  }
}

async function exists(filePath) {
  try {
    await fs.lstat(filePath);
    return true;
  } catch {
    return false;
  }
}

export async function normalizePackagePermissions(pkgRoot) {
  async function walk(current) {
    const entries = await fs.readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      const rel = path.relative(pkgRoot, full);
      if (rel === "DEBIAN") continue;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        await fs.chmod(full, 0o755);
        await walk(full);
      } else if (entry.isFile()) {
        const st = await fs.lstat(full);
        if (rel === path.join("opt", PACKAGE_NAME, "chrome-sandbox")) {
          await fs.chmod(full, 0o4755);
        } else if ((st.mode & 0o100) !== 0) {
          await fs.chmod(full, 0o755);
        } else {
          await fs.chmod(full, 0o644);
        }
      }
    }
  }
  await walk(pkgRoot);
}

async function computeDirectorySizeKb(dir) {
  let totalBytes = 0;
  async function walk(current) {
    const entries = await fs.readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isSymbolicLink()) {
        const st = await fs.lstat(full);
        totalBytes += st.size;
      } else if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        const st = await fs.stat(full);
        totalBytes += st.size;
      }
    }
  }
  await walk(dir);
  return Math.max(1, Math.ceil(totalBytes / 1024));
}

function shouldCopyPayloadEntry(sourceRoot) {
  return (sourcePath) => {
    const rel = path.relative(sourceRoot, sourcePath);
    if (!rel) return true;
    const parts = rel.split(path.sep);
    if (parts.includes("__pycache__") || parts.includes(".pytest_cache")) return false;
    if (sourcePath.endsWith(".pyc") || sourcePath.endsWith(".pyo")) return false;
    return true;
  };
}

/** What the package puts on the PATH: Lens itself, and lens-cmd, also as lens, for the agents and the person. */
export async function linkCommands(optDir, usrBinDir) {
  const links = [[LAUNCHER_PATH, PACKAGE_NAME]];
  for (const name of ["lens-cmd", "lens"]) {
    const command = path.posix.join("resources", "app", "scripts", name);
    if (!(await exists(path.join(optDir, command)))) {
      throw new Error(`${name} is not in the Lens payload at ${path.join(optDir, command)}`);
    }
    links.push([path.posix.join(INSTALL_DIR, command), name]);
  }
  for (const [target, name] of links) await fs.symlink(target, path.join(usrBinDir, name));
}

async function main() {
  const soak = requireHistorySoak(root);
  if (process.platform !== "linux") {
    throw new Error(`Debian packaging requires linux; got ${process.platform}.`);
  }
  process.umask(0o022);

  const opts = parseCliArgs(process.argv.slice(2));
  const debArch = debArchFor(process.arch);
  const packageJson = JSON.parse(
    await fs.readFile(path.join(root, "package.json"), "utf8"),
  );

  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), "egregore-lens-deb-"));
  try {
    let payloadSourceDir;
    let extractedIconPng = null;
    let extractedIconSvg = null;

    if (opts.appimage) {
      const appImageAbs = path.resolve(opts.appimage);
      const st = await fs.stat(appImageAbs);
      if (!st.isFile()) {
        throw new Error(`AppImage not found at ${appImageAbs}`);
      }
      const extractDir = path.join(workDir, "extract");
      await fs.mkdir(extractDir, { recursive: true });
      await run(appImageAbs, ["--appimage-extract"], { cwd: extractDir, stdio: "pipe" });
      const squashRoot = path.join(extractDir, "squashfs-root");
      payloadSourceDir = path.join(squashRoot, "usr", "lib", PACKAGE_NAME);
      if (!(await exists(path.join(payloadSourceDir, PACKAGE_NAME)))) {
        throw new Error(`Extracted AppImage missing ${payloadSourceDir}/${PACKAGE_NAME}`);
      }
      const pngCandidates = [
        path.join(squashRoot, "usr", "share", "icons", "hicolor", "512x512", "apps", `${PACKAGE_NAME}.png`),
        path.join(squashRoot, `${PACKAGE_NAME}.png`),
      ];
      for (const candidate of pngCandidates) {
        if (await exists(candidate)) {
          extractedIconPng = candidate;
          break;
        }
      }
      const svgCandidate = path.join(payloadSourceDir, "resources", "app", "dist", "lens-icon.svg");
      if (await exists(svgCandidate)) {
        extractedIconSvg = svgCandidate;
      }
    } else if (opts.source) {
      payloadSourceDir = path.resolve(opts.source);
    } else {
      if (!opts.skipPrealpha) {
        await run("npm", ["run", "electron:prealpha"]);
      }
      payloadSourceDir = path.join(
        root,
        "dist-electron",
        `egregore-lens-electron-prealpha-linux-${process.arch}`,
      );
    }

    if (!(await exists(path.join(payloadSourceDir, PACKAGE_NAME)))) {
      throw new Error(`Electron payload binary not found at ${payloadSourceDir}/${PACKAGE_NAME}`);
    }

    requireSoakedPayload(payloadSourceDir, soak);
    let version = opts.version;
    if (!version) {
      const manifestPath = path.join(payloadSourceDir, "build-manifest.json");
      if (await exists(manifestPath)) {
        const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
        if (typeof manifest.version === "string" && manifest.version.trim()) {
          version = manifest.version.trim();
        }
      }
    }
    if (!version) {
      version = packageJson.version;
    }

    const requestedPath = opts.out
      ? path.resolve(opts.out)
      : path.join(root, "dist-electron", `${PACKAGE_NAME}_${version}_${debArch}.deb`);

    const outPath = soak.trial
      ? path.join(path.dirname(requestedPath), `TRIAL-NOT-FOR-DISTRIBUTION-${path.basename(requestedPath)}`)
      : requestedPath;

    const pkgRoot = path.join(workDir, "pkg");
    const optDir = path.join(pkgRoot, "opt", PACKAGE_NAME);
    const debianDir = path.join(pkgRoot, "DEBIAN");
    const usrBinDir = path.join(pkgRoot, "usr", "bin");
    const appsDir = path.join(pkgRoot, "usr", "share", "applications");
    const icon512Dir = path.join(pkgRoot, "usr", "share", "icons", "hicolor", "512x512", "apps");
    const iconSvgDir = path.join(pkgRoot, "usr", "share", "icons", "hicolor", "scalable", "apps");

    await fs.mkdir(optDir, { recursive: true });
    await fs.mkdir(debianDir, { recursive: true });
    await fs.mkdir(usrBinDir, { recursive: true });
    await fs.mkdir(appsDir, { recursive: true });
    await fs.mkdir(icon512Dir, { recursive: true });

    await fs.cp(payloadSourceDir, optDir, {
      recursive: true,
      verbatimSymlinks: true,
      filter: shouldCopyPayloadEntry(payloadSourceDir),
    });

    // Ensure chrome-sandbox carries setuid bit (root ownership applied by dpkg-deb --root-owner-group).
    const sandboxPath = path.join(optDir, "chrome-sandbox");
    if (await exists(sandboxPath)) {
      await fs.chmod(sandboxPath, 0o4755);
    }

    // Write sandbox-enabled launcher and the /usr/bin symlinks.
    const launcherDiskPath = path.join(optDir, "egregore-lens-launcher");
    await fs.writeFile(launcherDiskPath, renderLauncherScript(), { mode: 0o755 });
    await fs.chmod(launcherDiskPath, 0o755);
    await linkCommands(optDir, usrBinDir);
    await verifyNexusPackage(optDir);
    const versionLock = await readNexusVersionLock({ root });
    await assertPackagedCompleteness(path.join(optDir, "resources", "nexus"), {
      versionLock,
      platform: process.platform,
    });
    await assertNoBundledClaudeBinary(optDir);

    // Write AppArmor userns profile inside resources/ for postinst to install conditionally.
    const apparmorStagePath = path.join(optDir, APPARMOR_STAGE_REL);
    await fs.mkdir(path.dirname(apparmorStagePath), { recursive: true });
    await fs.writeFile(apparmorStagePath, renderAppArmorProfile(), { mode: 0o644 });

    const metainfo = path.join(pkgRoot, "usr", "share", "metainfo");
    await fs.mkdir(metainfo, { recursive: true });
    await fs.writeFile(path.join(metainfo, `${appId}.metainfo.xml`), renderAppStream(), { mode: 0o644 });

    // Install desktop entry and icons.
    await fs.writeFile(path.join(appsDir, `${PACKAGE_NAME}.desktop`), renderDesktopEntry(), {
      mode: 0o644,
    });
    const iconPngSrc = opts.iconPng
      ? path.resolve(opts.iconPng)
      : extractedIconPng ??
        (await exists(path.join(root, "public", "lens-icon.png"))
          ? path.join(root, "public", "lens-icon.png")
          : path.join(root, "public", "black-sigil.png"));
    await fs.copyFile(iconPngSrc, path.join(icon512Dir, `${PACKAGE_NAME}.png`));
    await fs.chmod(path.join(icon512Dir, `${PACKAGE_NAME}.png`), 0o644);
    if (opts.iconPng) {
      const appDistIcon = path.join(optDir, "resources", "app", "dist", "lens-icon.png");
      if (await exists(appDistIcon)) {
        await fs.copyFile(iconPngSrc, appDistIcon);
        await fs.chmod(appDistIcon, 0o644);
      }
    }

    // Only install a scalable SVG when explicitly requested via --icon-svg; otherwise
    // GNOME/GTK prefers scalable SVGs over 512x512 PNGs, and monochrome adaptive marks
    // (using CSS prefers-color-scheme) do not render with the dark rounded app tile.
    const iconSvgSrc = opts.iconSvg ? path.resolve(opts.iconSvg) : null;
    if (iconSvgSrc) {
      await fs.mkdir(iconSvgDir, { recursive: true });
      await fs.copyFile(iconSvgSrc, path.join(iconSvgDir, `${PACKAGE_NAME}.svg`));
      await fs.chmod(path.join(iconSvgDir, `${PACKAGE_NAME}.svg`), 0o644);
    }

    // Normalize all payload permissions for root:root installation (no 0600/0700 files
    // left unreadable to non-root desktop users under /opt/egregore-lens).
    await normalizePackagePermissions(pkgRoot);

    // Write DEBIAN/control, postinst, prerm, postrm.
    const installedSizeKb = await computeDirectorySizeKb(pkgRoot);
    await fs.writeFile(
      path.join(debianDir, "control"),
      renderControlFile({ version, arch: debArch, installedSizeKb }),
      { mode: 0o644 },
    );
    await fs.writeFile(path.join(debianDir, "postinst"), renderPostinstScript(), { mode: 0o755 });
    await fs.chmod(path.join(debianDir, "postinst"), 0o755);
    await fs.writeFile(path.join(debianDir, "prerm"), renderPrermScript(), { mode: 0o755 });
    await fs.chmod(path.join(debianDir, "prerm"), 0o755);
    await fs.writeFile(path.join(debianDir, "postrm"), renderPostrmScript(), { mode: 0o755 });
    await fs.chmod(path.join(debianDir, "postrm"), 0o755);

    await fs.mkdir(path.dirname(outPath), { recursive: true });
    await fs.rm(outPath, { force: true });
    await run("dpkg-deb", ["--root-owner-group", "-Zxz", "--build", pkgRoot, outPath]);
    console.log(`Debian installer: ${outPath}`);
  } finally {
    await fs.rm(workDir, { recursive: true, force: true });
  }
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  await main();
}
