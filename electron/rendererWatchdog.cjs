"use strict";

/**
 * Event-driven main-process freeze supervision for an Electron BrowserWindow.
 *
 * Listens strictly to Chromium's `unresponsive` and `responsive` BrowserWindow
 * events (zero periodic polling) so a stalled renderer that cannot flush an
 * in-renderer PerformanceObserver is still logged to stdout/journal and logs.db.
 */
function installRendererWatchdog(win, options = {}) {
  const windowId = options.windowId || "main";
  const reportEvent = typeof options.reportEvent === "function" ? options.reportEvent : null;
  const writeLog =
    typeof options.writeLog === "function"
      ? options.writeLog
      : (line) => process.stdout.write(`${line}\n`);
  const now = typeof options.now === "function" ? options.now : Date.now;

  // Taken now: a window that is gone no longer gives them.
  const contents = win?.webContents;
  let disposed = false;
  let unresponsiveSinceMs = 0;

  const emit = (entry) => {
    if (!reportEvent) return;
    try {
      reportEvent(entry);
    } catch {
      // Telemetry must never throw into Electron lifecycle handlers.
    }
  };

  const onUnresponsive = () => {
    if (disposed) return;
    unresponsiveSinceMs = now();
    const record = { windowId };
    writeLog(`[renderer:unresponsive] ${JSON.stringify(record)}`);
    emit({
      event: "lens.renderer.unresponsive",
      summary: `Renderer window ${windowId} became unresponsive`,
      level: "error",
      component: "lens.electron",
      outcome: "unresponsive",
      data: record,
    });
  };

  const onResponsive = () => {
    if (disposed) return;
    const unresponsiveMs = unresponsiveSinceMs > 0 ? Math.max(0, now() - unresponsiveSinceMs) : 0;
    unresponsiveSinceMs = 0;
    const record = { windowId, unresponsiveMs };
    writeLog(`[renderer:responsive] ${JSON.stringify(record)}`);
    emit({
      event: "lens.renderer.responsive",
      summary: `Renderer window ${windowId} became responsive after ${unresponsiveMs}ms`,
      level: "info",
      component: "lens.electron",
      outcome: "recovered",
      data: record,
    });
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    unresponsiveSinceMs = 0;
    if (typeof win?.removeListener === "function") {
      win.removeListener("unresponsive", onUnresponsive);
      win.removeListener("responsive", onResponsive);
      win.removeListener("closed", dispose);
    }
    if (typeof contents?.removeListener === "function") {
      contents.removeListener("destroyed", dispose);
    }
  };

  if (typeof win?.on === "function") {
    win.on("unresponsive", onUnresponsive);
    win.on("responsive", onResponsive);
    win.on("closed", dispose);
  }
  if (typeof contents?.on === "function") {
    contents.on("destroyed", dispose);
  }

  return { dispose };
}

module.exports = {
  installRendererWatchdog,
};
