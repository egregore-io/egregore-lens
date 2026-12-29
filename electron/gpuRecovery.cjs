"use strict";

/**
 * Supervises recovery when Chromium's GPU helper process exits unexpectedly.
 *
 * Gives Chromium a bounded window to respawn the GPU process and resume window
 * heartbeats without killing renderers. If visible windows remain stalled after
 * that window, reloads only the stalled windows out of band (`setImmediate`).
 * Only as a last resort — when launch mode supports relaunch, reloaded windows
 * still do not answer, every window's unsent text is durably saved, and storage
 * flush succeeds — relaunches Lens, adding `--disable-gpu` only after a second
 * GPU crash within 60 seconds (including across relaunches via a bounded marker).
 */

const fs = require("node:fs");
const path = require("node:path");
const { isExternalGpuTermination } = require("./graphicsCard.cjs");

const GPU_RECOVERY_WAIT_MS = 2_000;
const GPU_RELOAD_WAIT_MS = 5_000;
const GPU_CRASH_WINDOW_MS = 60_000;
const GPU_SOFTWARE_THRESHOLD = 2;
const GPU_CRASH_MARKER_MAX_ENTRIES = 8;

function hasDisableGpuSwitch(argv) {
  return Array.isArray(argv) && argv.some((arg) => arg === "--disable-gpu");
}

function sanitizeCrashTimestamps(values, nowMs, windowMs) {
  if (!Array.isArray(values)) return [];
  const valid = [];
  for (const item of values) {
    if (typeof item !== "number" || !Number.isFinite(item)) continue;
    const t = Math.trunc(item);
    if (t > nowMs || nowMs - t > windowMs) continue;
    valid.push(t);
  }
  valid.sort((a, b) => a - b);
  return valid.slice(-GPU_CRASH_MARKER_MAX_ENTRIES);
}

/** Persists a bounded list of recent GPU crash timestamps in the profile folder. */
function createCrashMarkerStore(filePath, { maxEntries = GPU_CRASH_MARKER_MAX_ENTRIES } = {}) {
  const limit = Math.max(1, Math.min(maxEntries, 32));
  return {
    load() {
      try {
        const raw = fs.readFileSync(filePath, "utf8");
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];
        return parsed.filter((n) => typeof n === "number" && Number.isFinite(n)).slice(-limit);
      } catch {
        return [];
      }
    },
    save(timestamps) {
      try {
        const bounded = Array.isArray(timestamps)
          ? timestamps.filter((n) => typeof n === "number" && Number.isFinite(n)).map(Math.trunc).slice(-limit)
          : [];
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, JSON.stringify(bounded));
      } catch {
        // Best-effort marker write: never block recovery on disk errors.
      }
    },
  };
}

function isWindowActive(entry) {
  if (!entry || !entry.win || !entry.wc) return false;
  if (entry.win.isDestroyed?.() || entry.wc.isDestroyed?.()) return false;
  if (entry.win.isVisible?.() === false) return false;
  if (entry.win.isMinimized?.() === true) return false;
  return true;
}

function createGpuRecovery({
  log,
  flushStorage = () => true,
  relaunchApp = () => {},
  canRelaunch = true,
  crashStore = null,
  quitting = () => false,
  argv = process.argv,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  defer = setImmediate,
  recoveryWaitMs = GPU_RECOVERY_WAIT_MS,
  reloadWaitMs = GPU_RELOAD_WAIT_MS,
  crashWindowMs = GPU_CRASH_WINDOW_MS,
  softwareThreshold = GPU_SOFTWARE_THRESHOLD,
} = {}) {
  const windows = new Map();
  let gpuDeaths = [];
  let loadedMarker = false;
  let active = null;
  let episodeSeq = 0;
  let relaunchStarted = false;

  function emit(summary, level, outcome, data) {
    if (typeof log !== "function") return;
    log("gpu:recovery", "lens.gpu.recovery", summary, level, outcome, data);
  }

  function clearActiveTimer() {
    if (active && active.timer !== null && active.timer !== undefined) {
      clearTimer(active.timer);
      active.timer = null;
    }
  }

  function finishRecovered(current) {
    const elapsedMs = Math.max(0, Math.round(now() - current.diedAt));
    clearActiveTimer();
    active = null;
    emit(
      `Graphics recovery succeeded after ${elapsedMs}ms (${current.phase})`,
      "info",
      "recovered",
      {
        phase: current.phase,
        outcome: "recovered",
        elapsedMs,
        crashesInWindow: current.crashesInWindow,
        windowMs: crashWindowMs,
      },
    );
  }

  function pruneInactivePending() {
    if (!active) return false;
    for (const id of [...active.pendingIds]) {
      const entry = windows.get(id);
      if (!isWindowActive(entry)) active.pendingIds.delete(id);
    }
    if (active.pendingIds.size === 0) {
      finishRecovered(active);
      return true;
    }
    return false;
  }

  function registerWindow(
    win,
    { windowId = "main", hasUnsafeDraft = () => false, hasRestartVeto = hasUnsafeDraft, reload } = {},
  ) {
    const wc = win?.webContents;
    if (!wc || typeof wc.id !== "number") return () => {};
    const id = wc.id;
    const entry = {
      id,
      win,
      wc,
      windowId,
      hasUnsafeDraft,
      hasRestartVeto,
      reload,
      lastBeatAt: 0,
    };
    windows.set(id, entry);

    const onInactive = () => {
      if (!active || !active.pendingIds.has(id)) return;
      active.pendingIds.delete(id);
      if (active.pendingIds.size === 0) finishRecovered(active);
    };
    const cleanup = () => {
      windows.delete(id);
      win.removeListener?.("hide", onInactive);
      win.removeListener?.("minimize", onInactive);
      win.removeListener?.("closed", cleanup);
      wc.removeListener?.("destroyed", cleanup);
      onInactive();
    };

    win.on?.("hide", onInactive);
    win.on?.("minimize", onInactive);
    win.once?.("closed", cleanup);
    wc.once?.("destroyed", cleanup);
    return cleanup;
  }

  function noteHeartbeat(contentsId, at = now()) {
    const entry = windows.get(contentsId);
    if (entry) entry.lastBeatAt = at;
    if (!active || !active.pendingIds.has(contentsId)) return;
    if (at <= active.diedAt) return;
    active.pendingIds.delete(contentsId);
    if (active.pendingIds.size === 0) finishRecovered(active);
  }

  function isRecovering() {
    return active !== null;
  }

  function hasAnyRestartVeto() {
    for (const entry of windows.values()) {
      if (entry.win.isDestroyed?.() || entry.wc.isDestroyed?.()) continue;
      if (entry.hasUnsafeDraft?.() || entry.hasRestartVeto?.()) return true;
    }
    return false;
  }

  function blockRelaunchForDraft(current) {
    const elapsedMs = Math.max(0, Math.round(now() - current.diedAt));
    clearActiveTimer();
    active = null;
    emit(
      "Skipped Lens restart after GPU crash because unsent text is not safely persisted",
      "warn",
      "relaunch_blocked_unsent_draft",
      {
        phase: current.phase,
        outcome: "relaunch_blocked_unsent_draft",
        elapsedMs,
        crashesInWindow: current.crashesInWindow,
        windowMs: crashWindowMs,
        pendingWindows: current.pendingIds.size,
      },
    );
  }

  async function escalateRelaunch(episodeId) {
    if (!active || active.episodeId !== episodeId || quitting() || relaunchStarted) return;
    if (pruneInactivePending()) return;
    const current = active;
    const elapsedMs = Math.max(0, Math.round(now() - current.diedAt));

    if (!canRelaunch) {
      clearActiveTimer();
      active = null;
      emit(
        "Skipped Lens restart after GPU crash because this launch mode cannot relaunch itself; leaving windows to rendererWatch",
        "warn",
        "relaunch_skipped_unmanaged",
        {
          phase: current.phase,
          outcome: "relaunch_skipped_unmanaged",
          elapsedMs,
          crashesInWindow: current.crashesInWindow,
          windowMs: crashWindowMs,
          pendingWindows: current.pendingIds.size,
        },
      );
      return;
    }

    if (hasAnyRestartVeto()) {
      blockRelaunchForDraft(current);
      return;
    }

    let flushed = false;
    try {
      const result = await Promise.resolve(flushStorage());
      flushed = result !== false;
    } catch {
      flushed = false;
    }

    // Re-check episode, recovery, quit, flush result, and all-window safety after awaiting flush.
    if (!active || active.episodeId !== episodeId || quitting() || relaunchStarted) return;
    if (pruneInactivePending()) return;

    if (!flushed) {
      clearActiveTimer();
      active = null;
      emit(
        "Skipped Lens restart after GPU crash because storage flush failed",
        "warn",
        "relaunch_blocked_flush_failed",
        {
          phase: current.phase,
          outcome: "relaunch_blocked_flush_failed",
          elapsedMs: Math.max(0, Math.round(now() - current.diedAt)),
          crashesInWindow: current.crashesInWindow,
          windowMs: crashWindowMs,
          pendingWindows: current.pendingIds.size,
        },
      );
      return;
    }

    if (hasAnyRestartVeto()) {
      blockRelaunchForDraft(current);
      return;
    }

    const alreadyDisabledGpu = hasDisableGpuSwitch(argv);
    const disableGpu =
      !current.externalTermination &&
      current.crashesInWindow >= softwareThreshold &&
      !alreadyDisabledGpu;
    const outcome = disableGpu ? "relaunch_without_gpu" : "relaunch";
    const summary = disableGpu
      ? `Restarting Lens without hardware graphics after ${current.crashesInWindow} GPU crashes in ${Math.round(crashWindowMs / 1000)}s`
      : "Restarting Lens after unrecovered GPU crash";

    clearActiveTimer();
    active = null;
    relaunchStarted = true;

    emit(summary, "error", outcome, {
      phase: "relaunch",
      outcome,
      elapsedMs: Math.max(0, Math.round(now() - current.diedAt)),
      crashesInWindow: current.crashesInWindow,
      windowMs: crashWindowMs,
      externalTermination: Boolean(current.externalTermination),
      disableGpu,
    });

    relaunchApp({ disableGpu });
  }

  function onWaitExpired(episodeId) {
    if (!active || active.episodeId !== episodeId || quitting() || relaunchStarted) return;
    if (pruneInactivePending()) return;

    const current = active;
    current.phase = "reloading_windows";
    let reloaded = 0;
    let skippedUnsafe = 0;

    for (const id of [...current.pendingIds]) {
      const entry = windows.get(id);
      if (!isWindowActive(entry)) {
        current.pendingIds.delete(id);
        continue;
      }
      if (entry.hasUnsafeDraft?.()) {
        skippedUnsafe += 1;
        continue;
      }
      if (typeof entry.reload === "function") {
        reloaded += 1;
        defer(() => {
          if (quitting() || relaunchStarted) return;
          if (active !== current || !current.pendingIds.has(id)) return;
          if (windows.get(id) !== entry) return;
          if (!isWindowActive(entry)) return;
          if (entry.hasUnsafeDraft?.()) return;
          Promise.resolve(entry.reload()).catch(() => {});
        });
      }
    }

    if (current.pendingIds.size === 0) {
      finishRecovered(current);
      return;
    }

    emit(
      `Windows still stalled ${recoveryWaitMs}ms after GPU exit; reloading stalled windows`,
      "warn",
      "reloading_windows",
      {
        phase: "reloading_windows",
        elapsedMs: Math.max(0, Math.round(now() - current.diedAt)),
        crashesInWindow: current.crashesInWindow,
        windowMs: crashWindowMs,
        reloaded,
        skippedUnsafe,
      },
    );

    current.timer = setTimer(() => {
      void escalateRelaunch(episodeId);
    }, reloadWaitMs);
    current.timer?.unref?.();
  }

  function onGpuGone(death = {}) {
    const reason = typeof death.reason === "string" ? death.reason : "unknown";
    const exitCode = typeof death.exitCode === "number" ? death.exitCode : null;
    if (reason === "clean-exit" || quitting() || relaunchStarted) return;

    const externalTermination = isExternalGpuTermination(reason, exitCode);
    const at = now();
    if (!loadedMarker) {
      loadedMarker = true;
      if (crashStore && typeof crashStore.load === "function") {
        gpuDeaths = sanitizeCrashTimestamps(crashStore.load(), at, crashWindowMs);
      }
    }
    if (!externalTermination) {
      gpuDeaths = sanitizeCrashTimestamps([...gpuDeaths, at], at, crashWindowMs);
      if (crashStore && typeof crashStore.save === "function") {
        crashStore.save(gpuDeaths);
      }
    } else {
      gpuDeaths = sanitizeCrashTimestamps(gpuDeaths, at, crashWindowMs);
    }
    const crashesInWindow = gpuDeaths.length;

    clearActiveTimer();
    const pendingIds = new Set();
    for (const entry of windows.values()) {
      if (isWindowActive(entry)) pendingIds.add(entry.id);
    }

    if (pendingIds.size === 0) {
      active = null;
      emit("GPU helper exited with no visible windows active", "info", "no_visible_windows", {
        phase: "waiting_gpu",
        reason,
        exitCode,
        crashesInWindow,
        windowMs: crashWindowMs,
      });
      return;
    }

    const episodeId = ++episodeSeq;
    active = {
      episodeId,
      diedAt: at,
      externalTermination,
      crashesInWindow,
      phase: "waiting_gpu",
      pendingIds,
      timer: null,
    };

      emit(
        `Waiting up to ${recoveryWaitMs}ms for graphics process and ${pendingIds.size} window(s) to recover`,
        "warn",
        "waiting_gpu",
        {
          phase: "waiting_gpu",
          reason,
          exitCode,
          externalTermination,
          windows: pendingIds.size,
          crashesInWindow,
          windowMs: crashWindowMs,
        },
      );

    active.timer = setTimer(() => onWaitExpired(episodeId), recoveryWaitMs);
    active.timer?.unref?.();
  }

  function dispose() {
    clearActiveTimer();
    active = null;
  }

  return {
    registerWindow,
    noteHeartbeat,
    isRecovering,
    onGpuGone,
    dispose,
  };
}

module.exports = {
  GPU_CRASH_MARKER_MAX_ENTRIES,
  GPU_CRASH_WINDOW_MS,
  GPU_RECOVERY_WAIT_MS,
  GPU_RELOAD_WAIT_MS,
  GPU_SOFTWARE_THRESHOLD,
  createCrashMarkerStore,
  createGpuRecovery,
};
