const os = require("node:os");
const path = require("node:path");
const { fileURLToPath } = require("node:url");

function defaultLog(line, isError = false) {
  if (isError) console.error(line);
  else console.log(line);
}

/**
 * Open an http(s) URL in the OS default browser via Electron's `shell.openExternal`
 * (maps to xdg-open on Linux, NSWorkspace openURL on macOS, ShellExecute on Windows).
 * Logs both success and any refusal/error to the host log.
 */
async function openExternalWebUrl(
  url,
  shell,
  {
    platform = process.platform,
    log = defaultLog,
  } = {},
) {
  let parsed;
  try {
    parsed = new URL(String(url));
  } catch (error) {
    const message = `Refusing to open invalid URL externally: ${String(url).slice(0, 120)}`;
    log(`[lens:open-external] refused (${platform}) ${message}`, true);
    throw new Error(message, { cause: error });
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    const message = `Refusing to open non-http(s) URL externally: ${parsed.protocol}`;
    log(`[lens:open-external] refused (${platform}) ${message}`, true);
    throw new Error(message);
  }
  if (!shell || typeof shell.openExternal !== "function") {
    const message = "Electron shell.openExternal is unavailable.";
    log(`[lens:open-external] failed (${platform}) ${parsed.href}: ${message}`, true);
    throw new Error(message);
  }
  try {
    await shell.openExternal(parsed.href);
    log(`[lens:open-external] opened (${platform}) ${parsed.href}`, false);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    log(`[lens:open-external] failed (${platform}) ${parsed.href}: ${reason}`, true);
    throw error;
  }
}

/**
 * Open a local file or folder in the OS default application via Electron's `shell.openPath`
 * (works across Linux, macOS, and Windows). Refuses non-file URL schemes and logs both
 * success and any real OS error string returned by `shell.openPath`.
 */
async function openExternalPath(
  filePath,
  shell,
  {
    platform = process.platform,
    homedir = () => os.homedir(),
    log = defaultLog,
    linuxSettleMs = 750,
  } = {},
) {
  const raw = typeof filePath === "string" ? filePath.trim() : "";
  if (!raw) {
    const message = "Refusing to open an empty file path.";
    log(`[lens:open-path] refused (${platform}) ${message}`, true);
    throw new Error(message);
  }
  let target = raw;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw) && !/^[a-zA-Z]:[\\/]/.test(raw)) {
    let parsed;
    try {
      parsed = new URL(raw);
    } catch (error) {
      const message = `Refusing to open invalid path externally: ${raw.slice(0, 120)}`;
      log(`[lens:open-path] refused (${platform}) ${message}`, true);
      throw new Error(message, { cause: error });
    }
    if (parsed.protocol !== "file:") {
      const message = `Refusing to open non-file URL via openPath: ${parsed.protocol}`;
      log(`[lens:open-path] refused (${platform}) ${message}`, true);
      throw new Error(message);
    }
    target = fileURLToPath(parsed);
  } else if (raw === "~" || raw.startsWith("~/") || raw.startsWith("~\\")) {
    target = path.join(homedir(), raw.slice(1));
  }
  const resolved = path.resolve(target);
  if (!shell || typeof shell.openPath !== "function") {
    const message = "Electron shell.openPath is unavailable.";
    log(`[lens:open-path] failed (${platform}) ${resolved}: ${message}`, true);
    throw new Error(message);
  }
  log(`[lens:open-path] opening (${platform}) ${resolved}`, false);
  let returned = false;
  const openPromise = Promise.resolve().then(() => shell.openPath(resolved));
  const wrapped = openPromise.then(
    (errorMessage) => {
      if (typeof errorMessage === "string" && errorMessage.trim().length > 0) {
        const reason = errorMessage.trim();
        log(`[lens:open-path] failed (${platform}) ${resolved}: ${reason}`, true);
        if (!returned) throw new Error(reason);
        return null;
      }
      if (!returned) {
        log(`[lens:open-path] opened (${platform}) ${resolved}`, false);
      }
      return { ok: true, path: resolved };
    },
    (error) => {
      const reason = error instanceof Error ? error.message : String(error);
      log(`[lens:open-path] failed (${platform}) ${resolved}: ${reason}`, true);
      if (!returned) throw error;
      return null;
    },
  );
  if (platform !== "linux") {
    return wrapped;
  }
  // On Linux, Electron's shell.openPath calls xdg-open and may stay pending until
  // the launched foreground app exits. Wait briefly for any immediate OS refusal;
  // if still running cleanly, report opened and continue logging late errors.
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      returned = true;
      log(`[lens:open-path] opened (${platform}) ${resolved}`, false);
      resolve({ ok: true, path: resolved });
    }, linuxSettleMs);
    timer.unref?.();
    wrapped.then(
      (result) => {
        clearTimeout(timer);
        if (!returned) {
          returned = true;
          resolve(result);
        }
      },
      (error) => {
        clearTimeout(timer);
        if (!returned) {
          returned = true;
          reject(error);
        }
      },
    );
  });
}

module.exports = { openExternalWebUrl, openExternalPath };
