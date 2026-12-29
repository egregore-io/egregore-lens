"use strict";

const fs = require("node:fs");
const path = require("node:path");

const CLOSE_NOTICE_STATE_FILE = "close-notice.json";
const LENS_INSTALL_FILE = "lens-install.json";

const CLOSE_NOTICE_TITLE = "Your agents keep working";
const CLOSE_NOTICE_BODY_WINDOWS =
  "Nexus runs on in the background. Open Lens again with the icon beside the clock. Windows hides new icons behind the small arrow there.";
const CLOSE_NOTICE_BODY_OTHER =
  "Nexus runs on in the background. Open Lens again with the icon beside the clock.";

/**
 * Parse and validate an external `--open-target <json>` argument passed by `nexus-tray` when
 * launching or activating Lens from the system tray.
 */
function parseOpenTargetFromArgv(argv) {
  if (!Array.isArray(argv)) return null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (typeof arg !== "string") continue;
    let raw = null;
    if (arg === "--open-target" && i + 1 < argv.length && typeof argv[i + 1] === "string") {
      raw = argv[i + 1];
    } else if (arg.startsWith("--open-target=")) {
      raw = arg.slice("--open-target=".length);
    }
    if (!raw || raw.length > 4096) continue;
    try {
      const parsed = JSON.parse(raw);
      return sanitizeOpenTarget(parsed);
    } catch {
      return null;
    }
  }
  return null;
}

function cleanString(value, maxLen = 256) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen) return null;
  return trimmed;
}

function sanitizeOpenTarget(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const target = cleanString(raw.target, 32);
  if (target === "focus" || target === "logs" || target === "needs_you_all") {
    return { target };
  }
  if (target === "agent") {
    const agentId = cleanString(raw.agent_id ?? raw.agentId, 128);
    const name = cleanString(raw.name, 128);
    const sessionId = cleanString(raw.session_id ?? raw.sessionId, 128);
    if (!agentId && !name && !sessionId) return null;
    return {
      target: "agent",
      ...(agentId ? { agentId } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(name ? { name } : {}),
    };
  }
  if (target === "needs_you") {
    const agentId = cleanString(raw.agent_id ?? raw.agentId, 128);
    const name = cleanString(raw.name, 128);
    const sessionId = cleanString(raw.session_id ?? raw.sessionId, 128);
    const decisionId = cleanString(raw.decision_id ?? raw.decisionId, 128);
    if (!agentId && !name && !sessionId && !decisionId) return null;
    return {
      target: "needs_you",
      ...(agentId ? { agentId } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(name ? { name } : {}),
      ...(decisionId ? { decisionId } : {}),
    };
  }
  return null;
}

function formatFirstCloseNotice(platform = process.platform) {
  return {
    title: CLOSE_NOTICE_TITLE,
    body: platform === "win32" ? CLOSE_NOTICE_BODY_WINDOWS : CLOSE_NOTICE_BODY_OTHER,
  };
}

/**
 * Show the one-time notice the first time the user closes Lens while Nexus runs in the
 * background service. Never asks a question; persisted once in `close-notice.json`.
 */
function showFirstCloseNoticeOnce({
  dataHome,
  Notification = null,
  platform = process.platform,
  iconPath = "",
  fsMod = fs,
} = {}) {
  if (!dataHome) return false;
  const statePath = path.join(dataHome, CLOSE_NOTICE_STATE_FILE);
  try {
    const parsed = JSON.parse(fsMod.readFileSync(statePath, "utf8"));
    if (parsed && parsed.shown === true) return false;
  } catch {
    // Not yet shown.
  }

  try {
    fsMod.mkdirSync(dataHome, { recursive: true, mode: 0o700 });
    fsMod.writeFileSync(
      statePath,
      `${JSON.stringify({ shown: true, shownAt: new Date().toISOString() }, null, 2)}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
  } catch {
    // Best-effort persistence.
  }

  const notice = formatFirstCloseNotice(platform);
  if (
    Notification &&
    typeof Notification === "function" &&
    (typeof Notification.isSupported !== "function" || Notification.isSupported())
  ) {
    try {
      const n = new Notification({
        title: notice.title,
        body: notice.body,
        ...(iconPath && fsMod.existsSync(iconPath) ? { icon: iconPath } : {}),
      });
      n.show();
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

const DEB_INSTALL_PREFIX = "/opt/egregore-lens/";
const DEB_LAUNCHER_PATH = "/opt/egregore-lens/egregore-lens-launcher";

/**
 * Resolve the persistent executable path for Lens across platforms so relaunches and
 * `<nexusHome>/lens-install.json` never point at an ephemeral AppImage mount (`/tmp/.mount_*`)
 * or a raw `.deb` binary that skips its environment launcher wrapper.
 */
function resolvePersistentExecutablePath({
  platform = process.platform,
  execPath = process.execPath,
  env = process.env,
  fsMod = fs,
} = {}) {
  const rawExec = typeof execPath === "string" ? execPath.trim() : "";
  if (platform === "linux") {
    const appImage = typeof env?.APPIMAGE === "string" ? env.APPIMAGE.trim() : "";
    if (appImage.startsWith("/") && !/[\x00-\x1f\x7f]/.test(appImage)) {
      try {
        if (fsMod.statSync(appImage).isFile()) return appImage;
      } catch {
        // Fall through to execPath resolution.
      }
    }
    if (rawExec.startsWith(DEB_INSTALL_PREFIX)) {
      try {
        if (fsMod.statSync(DEB_LAUNCHER_PATH).isFile()) return DEB_LAUNCHER_PATH;
      } catch {
        // Fall through to rawExec when launcher wrapper is absent.
      }
    }
  }
  return rawExec;
}

/**
 * Record Lens's installed executable path in `<nexusHome>/lens-install.json` so `nexus-tray`
 * can open or focus Lens reliably from the taskbar icon.
 */
function recordLensInstallPath({ nexusHome, executablePath, userDataDir, fsMod = fs } = {}) {
  if (!nexusHome || !executablePath || typeof executablePath !== "string") return false;
  const trimmed = executablePath.trim();
  if (!trimmed) return false;
  const trimmedUserDataDir =
    typeof userDataDir === "string" &&
    userDataDir.trim() &&
    !/[\x00-\x1f\x7f]/.test(userDataDir.trim())
      ? userDataDir.trim()
      : undefined;
  try {
    fsMod.mkdirSync(nexusHome, { recursive: true, mode: 0o700 });
    const target = path.join(nexusHome, LENS_INSTALL_FILE);
    const tmp = path.join(nexusHome, `${LENS_INSTALL_FILE}.${process.pid}.tmp`);
    const payload = {
      executablePath: trimmed,
      ...(trimmedUserDataDir ? { userDataDir: trimmedUserDataDir } : {}),
      updatedAt: new Date().toISOString(),
    };
    fsMod.writeFileSync(
      tmp,
      `${JSON.stringify(payload, null, 2)}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
    fsMod.renameSync(tmp, target);
    return true;
  } catch {
    return false;
  }
}

module.exports = {
  CLOSE_NOTICE_STATE_FILE,
  CLOSE_NOTICE_TITLE,
  CLOSE_NOTICE_BODY_WINDOWS,
  CLOSE_NOTICE_BODY_OTHER,
  LENS_INSTALL_FILE,
  parseOpenTargetFromArgv,
  sanitizeOpenTarget,
  formatFirstCloseNotice,
  showFirstCloseNoticeOnce,
  resolvePersistentExecutablePath,
  recordLensInstallPath,
};
