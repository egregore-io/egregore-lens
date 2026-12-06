const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { fileURLToPath } = require("node:url");

function defaultLog(line, isError = false) {
  if (isError) console.error(line);
  else console.log(line);
}

/**
 * Decode a `file://` URL to a local filesystem path WITHOUT letting `new URL()`
 * lexically collapse `..` segments before filesystem symlink resolution (R4).
 */
function rawFileUrlToPath(raw, platform) {
  const match = /^file:\/\/([^/?#]*)(\/[^?#]*)(?:[?#].*)?$/i.exec(raw);
  if (!match) {
    return fileURLToPath(new URL(raw));
  }
  const host = match[1];
  const rawPathname = match[2];
  if (host && host.toLowerCase() !== "localhost") {
    if (platform === "win32") {
      return `\\\\${host}${decodeURIComponent(rawPathname).replace(/\//g, "\\")}`;
    }
    throw new Error(`Refusing remote file:// host: ${host}`);
  }
  const decoded = rawPathname
    .split("/")
    .map((segment) => {
      const text = decodeURIComponent(segment);
      if (text.includes("/") || (platform === "win32" && text.includes("\\"))) {
        throw new Error("Refusing encoded path separator inside file:// URL.");
      }
      return text;
    })
    .join("/");
  if (platform === "win32" && /^\/[a-zA-Z]:/.test(decoded)) {
    return decoded.slice(1).replace(/\//g, "\\");
  }
  return decoded;
}

/**
 * Filesystem-aware canonicalization: walks path segments and resolves existing
 * symlinks BEFORE collapsing `..`, so `/repo/link/../report.md` (where
 * `link -> /outside/subdir`) resolves to `/outside/report.md` rather than
 * lexically collapsing to `/repo/report.md`.
 *
 * Fail-closed on resolution errors: non-`ENOENT` errors (e.g. `ELOOP`, `EACCES`,
 * `ENOTDIR`) are rethrown immediately, and `..` is never allowed to collapse
 * across an unresolved (`ENOENT`) prefix such as a dangling symlink or missing
 * directory so an invalid path can never silently open a lexical decoy.
 */
function resolveFilesystemPath(
  target,
  {
    platform = process.platform,
    cwd = () => process.cwd(),
    realpathSync = fs.realpathSync.native,
  } = {},
) {
  const pathOps = platform === "win32" ? path.win32 : path.posix;
  const sep = platform === "win32" ? "\\" : "/";
  const normalizedInput = platform === "win32" ? target.replace(/\//g, "\\") : target;
  const parsed = pathOps.parse(normalizedInput);
  let current;
  let remainder;
  let unresolved = false;
  if (parsed.root) {
    current = parsed.root;
    remainder = normalizedInput.slice(parsed.root.length);
  } else {
    const base = cwd();
    try {
      current = realpathSync(base);
    } catch (error) {
      if (error && error.code === "ENOENT") {
        unresolved = true;
        current = pathOps.resolve(base);
      } else {
        throw error;
      }
    }
    remainder = normalizedInput;
  }
  const segments = remainder.split(platform === "win32" ? /[\\/]+/ : /\/+/);
  for (const segment of segments) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (unresolved) {
        const err = new Error(`Refusing to resolve '..' across unresolved path prefix: ${current}`);
        err.code = "ENOENT";
        throw err;
      }
      const stepUp = current.endsWith(sep) ? `${current}..` : `${current}${sep}..`;
      current = pathOps.normalize(realpathSync(stepUp));
      continue;
    }
    const candidate = pathOps.join(current, segment);
    if (unresolved) {
      current = candidate;
      continue;
    }
    try {
      current = realpathSync(candidate);
    } catch (error) {
      if (error && error.code === "ENOENT") {
        unresolved = true;
        current = candidate;
      } else {
        throw error;
      }
    }
  }
  return current;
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
    cwd = () => process.cwd(),
    realpathSync = fs.realpathSync.native,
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
    const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(raw);
    const scheme = schemeMatch ? `${schemeMatch[1].toLowerCase()}:` : "";
    if (scheme !== "file:") {
      const message = `Refusing to open non-file URL via openPath: ${scheme}`;
      log(`[lens:open-path] refused (${platform}) ${message}`, true);
      throw new Error(message);
    }
    try {
      target = rawFileUrlToPath(raw, platform);
    } catch (error) {
      const message = `Refusing to open invalid file URL externally: ${raw.slice(0, 120)}`;
      log(`[lens:open-path] refused (${platform}) ${message}`, true);
      throw new Error(message, { cause: error });
    }
  } else if (raw === "~" || raw.startsWith("~/") || raw.startsWith("~\\")) {
    const home = homedir().replace(/[\\/]+$/, "");
    target = raw === "~" ? home : `${home}${raw.slice(1)}`;
  }
  let resolved;
  try {
    resolved = resolveFilesystemPath(target, { platform, cwd, realpathSync });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    log(`[lens:open-path] refused (${platform}) ${target}: ${reason}`, true);
    throw error;
  }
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
