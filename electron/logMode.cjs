// Shared unified log verbosity helper for Lens Electron host.
// Only builds explicitly stamped with release channel "released" / "release" / "stable"
// default to "errors"; unstamped, canary, nightly, and dev builds default to "everything".
"use strict";

const fs = require("node:fs");
const path = require("node:path");

function releaseChannelForStamp(stamp) {
  const s = String(stamp || "").trim().toLowerCase();
  if (s === "released" || s === "release" || s === "stable") return "released";
  if (s === "canary") return "canary";
  if (s === "nightly") return "nightly";
  return "dev";
}

function readPackagedChannel({ resourcesPath = process.resourcesPath, packageChannel = null } = {}) {
  if (packageChannel) {
    const ch = releaseChannelForStamp(packageChannel);
    if (ch !== "dev") return ch;
  }
  if (resourcesPath) {
    try {
      const text = fs.readFileSync(path.join(resourcesPath, "RELEASE-CHANNEL"), "utf8");
      if (text.trim()) return releaseChannelForStamp(text);
    } catch {
      // Unstamped build -> dev (Everything).
    }
  }
  return "dev";
}

function defaultLogModeForChannel(stamp) {
  return releaseChannelForStamp(stamp) === "released" ? "errors" : "everything";
}

function parseLogMode(raw) {
  const val = String(raw || "").trim().toLowerCase();
  if (val === "errors" || val === "errors_only" || val === "errors-only" || val === "error") {
    return "errors";
  }
  if (val === "everything" || val === "all" || val === "info") {
    return "everything";
  }
  return null;
}

function createLogModeController({ version = "0.0.0", channel = null, waitForSettings = false, resourcesPath = process.resourcesPath } = {}) {
  const resolvedChannel = channel !== null
    ? releaseChannelForStamp(channel)
    : readPackagedChannel({ resourcesPath });
  // The desktop can start offline. Keep emitting errors without guessing a
  // saved preference or blocking the window while the first read is pending.
  let mode = waitForSettings ? "errors" : defaultLogModeForChannel(resolvedChannel);
  let source = waitForSettings ? "pending" : "channel";
  const listeners = new Set();

  return {
    getState() {
      return { mode, source, channel: resolvedChannel, version: String(version || "0.0.0") };
    },
    getMode() {
      return mode;
    },
    setMode(nextRaw, nextSource = "saved") {
      const parsed = parseLogMode(nextRaw);
      if (!parsed) return false;
      const changed = parsed !== mode || nextSource !== source;
      mode = parsed;
      source = nextSource;
      if (changed) {
        const snap = { mode, source, channel: resolvedChannel, version: String(version || "0.0.0") };
        for (const fn of [...listeners]) {
          try {
            fn(snap);
          } catch {
            // Isolate listener errors.
          }
        }
      }
      return true;
    },
    resetToChannelDefault() {
      return this.setMode(defaultLogModeForChannel(resolvedChannel), "channel");
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    shouldEmitEntry(entry) {
      if (mode !== "errors") return true;
      const lvl = String(entry?.level || "info").trim().toLowerCase();
      return lvl === "error";
    },
    filterEntries(entries) {
      if (!Array.isArray(entries) || entries.length === 0) return [];
      if (mode !== "errors") return entries;
      return entries.filter((entry) => this.shouldEmitEntry(entry));
    },
  };
}

module.exports = {
  releaseChannelForStamp,
  readPackagedChannel,
  defaultLogModeForChannel,
  parseLogMode,
  createLogModeController,
};
