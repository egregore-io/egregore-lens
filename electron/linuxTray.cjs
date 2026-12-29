"use strict";

const { spawn: defaultSpawn } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const MANAGED_MARKER = "X-Egregore-Lens-Managed=true";
const AUTOSTART_FILE = "egregore-nexus-tray.desktop";
const PERSISTENT_DEB_PREFIX = "/opt/egregore-lens/";

function isSafeAbsolutePath(value) {
  return typeof value === "string" && value.startsWith("/") && !/[\x00-\x1f\x7f]/.test(value);
}

function escapeDesktopExecArg(value) {
  return value.replace(/["`$\\]/g, "\\$&").replaceAll("\\", "\\\\").replaceAll("%", "%%");
}

function desktopEntrySection(text) {
  const lines = text.split(/\r?\n/);
  if (lines.shift() !== "[Desktop Entry]") return null;
  const sectionLines = [];
  for (const line of lines) {
    if (line.startsWith("[")) break;
    sectionLines.push(line);
  }
  return sectionLines;
}

function isManagedDesktopEntry(text) {
  const section = desktopEntrySection(text);
  return section !== null && section.some((line) => line === MANAGED_MARKER);
}

function readAutostartOptOuts(text) {
  const section = desktopEntrySection(text) ?? [];
  let hidden = false;
  let gnomeDisabled = false;
  for (const line of section) {
    const trimmed = line.trim();
    if (/^Hidden\s*=\s*true$/i.test(trimmed)) hidden = true;
    if (/^X-GNOME-Autostart-enabled\s*=\s*false$/i.test(trimmed)) gnomeDisabled = true;
  }
  return { hidden, gnomeDisabled };
}

function buildAutostartEntry({ trayPath, nexusHome, hidden = false, gnomeDisabled = false }) {
  const execParts = [`"${escapeDesktopExecArg(trayPath)}"`];
  if (isSafeAbsolutePath(nexusHome)) {
    execParts.push("--nexus-home", `"${escapeDesktopExecArg(nexusHome)}"`);
  }
  const lines = [
    "[Desktop Entry]",
    "Type=Application",
    "Name=Egregore Nexus Tray",
    "Comment=Background status icon for Egregore Nexus",
    `Exec=${execParts.join(" ")}`,
    "Icon=egregore-lens",
    "Terminal=false",
    `X-GNOME-Autostart-enabled=${gnomeDisabled ? "false" : "true"}`,
  ];
  if (hidden) lines.push("Hidden=true");
  lines.push(MANAGED_MARKER);
  return `${lines.join("\n")}\n`;
}

function sha256File(filePath, fsMod = fs) {
  const hash = crypto.createHash("sha256");
  hash.update(fsMod.readFileSync(filePath));
  return hash.digest("hex");
}

/**
 * Return a persistent path for the bundled Linux `nexus-tray` binary.
 * `.deb` installs already live at a stable path under `/opt/egregore-lens/`;
 * AppImage mounts vanish on exit, so stage a persistent copy under XDG_DATA_HOME.
 */
function stageLinuxTrayBinary({
  bundledTrayPath,
  env = process.env,
  fsMod = fs,
  homedirFn = os.homedir,
} = {}) {
  if (!isSafeAbsolutePath(bundledTrayPath)) return null;
  try {
    if (!fsMod.statSync(bundledTrayPath).isFile()) return null;
  } catch {
    return null;
  }

  if (bundledTrayPath.startsWith(PERSISTENT_DEB_PREFIX)) {
    return bundledTrayPath;
  }

  const dataHome = isSafeAbsolutePath(env?.XDG_DATA_HOME)
    ? env.XDG_DATA_HOME
    : path.join(env?.HOME || homedirFn(), ".local", "share");
  const destDir = path.join(dataHome, "egregore-lens", "bin");
  const destPath = path.join(destDir, "nexus-tray");
  fsMod.mkdirSync(destDir, { recursive: true, mode: 0o700 });

  let needsCopy = true;
  try {
    const destStat = fsMod.lstatSync(destPath);
    if (destStat.isSymbolicLink() || !destStat.isFile()) {
      return null;
    }
    const srcStat = fsMod.statSync(bundledTrayPath);
    if (
      destStat.size === srcStat.size &&
      sha256File(destPath, fsMod) === sha256File(bundledTrayPath, fsMod)
    ) {
      needsCopy = false;
    }
  } catch (error) {
    if (error && error.code !== "ENOENT") return null;
  }

  if (needsCopy) {
    const tmpPath = path.join(destDir, `.nexus-tray.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`);
    const bytes = fsMod.readFileSync(bundledTrayPath);
    const openFlags =
      fs.constants.O_WRONLY |
      fs.constants.O_CREAT |
      fs.constants.O_EXCL |
      (fs.constants.O_NOFOLLOW || 0);
    const fd = fsMod.openSync(tmpPath, openFlags, 0o755);
    try {
      fsMod.writeFileSync(fd, bytes);
    } catch (error) {
      try {
        fsMod.unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup failure.
      }
      throw error;
    } finally {
      fsMod.closeSync(fd);
    }
    fsMod.chmodSync(tmpPath, 0o755);
    fsMod.renameSync(tmpPath, destPath);
  } else {
    try {
      fsMod.chmodSync(destPath, 0o755);
    } catch {
      // Ignore chmod errors when already executable.
    }
  }

  return destPath;
}

/**
 * Install or update the user XDG autostart desktop entry for `nexus-tray`.
 * Never overwrites a user-created file that lacks `X-Egregore-Lens-Managed=true`.
 */
async function installLinuxTrayAutostart({
  trayPath,
  nexusHome,
  env = process.env,
  platform = process.platform,
  homedirFn = os.homedir,
} = {}) {
  if (platform !== "linux" || !isSafeAbsolutePath(trayPath)) return false;
  const configHome = isSafeAbsolutePath(env?.XDG_CONFIG_HOME)
    ? env.XDG_CONFIG_HOME
    : path.join(env?.HOME || homedirFn(), ".config");
  const desktopPath = path.join(configHome, "autostart", AUTOSTART_FILE);

  await fsp.mkdir(path.dirname(desktopPath), { recursive: true });
  let handle;
  let created = false;
  try {
    handle = await fsp.open(desktopPath, "wx", 0o644);
    created = true;
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    const stat = await fsp.lstat(desktopPath);
    if (!stat.isFile() || stat.nlink !== 1) return false;
    handle = await fsp.open(desktopPath, fs.constants.O_RDWR | fs.constants.O_NOFOLLOW);
  }

  try {
    const old = created ? "" : await handle.readFile("utf8");
    if (!created && !isManagedDesktopEntry(old)) return false;
    const optOuts = created ? { hidden: false, gnomeDisabled: false } : readAutostartOptOuts(old);
    const entry = buildAutostartEntry({
      trayPath,
      nexusHome,
      hidden: optOuts.hidden,
      gnomeDisabled: optOuts.gnomeDisabled,
    });
    if (old !== entry) {
      const bytes = Buffer.from(entry);
      await handle.write(bytes, 0, bytes.length, 0);
      await handle.truncate(bytes.length);
    }
    return true;
  } finally {
    await handle.close();
  }
}

function waitForChildSpawn(child) {
  if (!child || typeof child.once !== "function") {
    return Promise.resolve({ ok: false, error: "invalid child process handle" });
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      if (typeof child.removeListener === "function") {
        child.removeListener("spawn", onSpawn);
        child.removeListener("error", onError);
      }
      resolve(outcome);
    };
    const onSpawn = () => finish({ ok: true });
    const onError = (err) => finish({ ok: false, error: err && err.message ? err.message : String(err) });
    child.once("spawn", onSpawn);
    child.once("error", onError);
  });
}

/**
 * Ensure the bundled Linux `nexus-tray` binary is staged persistently, registered in
 * XDG autostart, and launched detached for the current graphical session.
 * `nexus-tray` holds a per-NEXUS_HOME flock, so repeated launches are idempotent.
 */
async function ensureLinuxTrayRunning({
  bundledTrayPath,
  nexusHome,
  env = process.env,
  platform = process.platform,
  spawnFn = defaultSpawn,
  fsMod = fs,
  homedirFn = os.homedir,
} = {}) {
  if (platform !== "linux") return { started: false, reason: "unsupported-platform" };
  if (env?.LENS_DISABLE_LINUX_TRAY === "1") return { started: false, reason: "disabled" };
  if (!env?.DISPLAY && !env?.WAYLAND_DISPLAY) return { started: false, reason: "headless" };

  const persistentTrayPath = stageLinuxTrayBinary({
    bundledTrayPath,
    env,
    fsMod,
    homedirFn,
  });
  if (!persistentTrayPath) return { started: false, reason: "missing-binary" };

  let autostartInstalled = false;
  try {
    autostartInstalled = await installLinuxTrayAutostart({
      trayPath: persistentTrayPath,
      nexusHome,
      env,
      platform,
      homedirFn,
    });
  } catch {
    autostartInstalled = false;
  }

  const args = isSafeAbsolutePath(nexusHome) ? ["--nexus-home", nexusHome] : [];
  let child;
  try {
    child = spawnFn(persistentTrayPath, args, {
      detached: true,
      stdio: "ignore",
      env: { ...env },
    });
  } catch (error) {
    return {
      started: false,
      reason: "spawn-error",
      error: error && error.message ? error.message : String(error),
      trayPath: persistentTrayPath,
      autostartInstalled,
    };
  }

  const spawned = await waitForChildSpawn(child);
  if (!spawned.ok) {
    return {
      started: false,
      reason: "spawn-error",
      error: spawned.error,
      trayPath: persistentTrayPath,
      autostartInstalled,
    };
  }

  if (typeof child.unref === "function") {
    child.unref();
  }

  return {
    started: true,
    trayPath: persistentTrayPath,
    autostartInstalled,
  };
}

module.exports = {
  AUTOSTART_FILE,
  MANAGED_MARKER,
  stageLinuxTrayBinary,
  installLinuxTrayAutostart,
  ensureLinuxTrayRunning,
};
