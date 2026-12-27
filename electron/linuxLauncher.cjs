"use strict";
const fs = require("node:fs/promises");
const { constants } = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const marker = "X-Egregore-Lens-Managed=true";

function managed(text) {
  const lines = text.split(/\r?\n/);
  if (lines.shift() !== "[Desktop Entry]") return false;
  for (const line of lines) {
    if (line.startsWith("[")) break;
    if (line === marker) return true;
  }
  return false;
}

async function installLauncher(icon, env = process.env, platform = process.platform) {
  const image = env.APPIMAGE;
  if (platform !== "linux" || !image || !image.startsWith("/") || /[\x00-\x1f\x7f]/.test(image)) return;
  const data = env.XDG_DATA_HOME?.startsWith("/") ? env.XDG_DATA_HOME : path.join(env.HOME || os.homedir(), ".local/share");
  const desktop = path.join(data, "applications/egregore-lens.desktop");
  const target = path.join(data, "icons/hicolor/512x512/apps/egregore-lens.png");
  // Escape the quoted Exec argument, then escape backslashes for the desktop file.
  const executable = image.replace(/["`$\\]/g, "\\$&").replaceAll("\\", "\\\\").replaceAll("%", "%%");
  const entry = `[Desktop Entry]
Type=Application
Name=Egregore Lens
Exec="${executable}" %U
Icon=egregore-lens
Terminal=false
StartupWMClass=egregore-lens-electron-prealpha
Categories=Development;
${marker}
`;
  await fs.mkdir(path.dirname(desktop), { recursive: true });
  // Exclusive creation protects a concurrently installed desktop entry. If one
  // exists, check and update the very same regular file through its descriptor.
  let handle;
  let created = false;
  try {
    handle = await fs.open(desktop, "wx", 0o644);
    created = true;
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    const stat = await fs.lstat(desktop);
    if (!stat.isFile() || stat.nlink !== 1) return;
    handle = await fs.open(desktop, constants.O_RDWR | constants.O_NOFOLLOW);
  }
  try {
    const old = created ? "" : await handle.readFile("utf8");
    if (!created && !managed(old)) return;
    if (old !== entry) {
      const bytes = Buffer.from(entry);
      await handle.write(bytes, 0, bytes.length, 0);
      await handle.truncate(bytes.length);
    }
    await fs.mkdir(path.dirname(target), { recursive: true });
    try {
      await fs.copyFile(icon, target, constants.COPYFILE_EXCL);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  } finally {
    await handle.close();
  }
}

module.exports = { installLauncher };
