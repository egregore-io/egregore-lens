"use strict";

/**
 * Bounded graceful shutdown for the Python sidecar bridge on desktop quit.
 *
 * Ending stdin + sending SIGTERM lets `lens.electron_bridge` unwind its async
 * `finally` block and explicitly `DELETE /providers/:id` from the local Nexus
 * MCP Hub before Electron exits, while still bounding shutdown wait with a
 * SIGKILL backstop so quit never hangs.
 */
function stopChildGracefully(child, options = {}) {
  const timeoutMs =
    typeof options.timeoutMs === "number" && options.timeoutMs > 0
      ? options.timeoutMs
      : 1500;
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ forced: false, alreadyExited: true });
  }

  return new Promise((resolve) => {
    let settled = false;
    let forced = false;
    let timer = null;
    let killGuardTimer = null;

    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killGuardTimer) clearTimeout(killGuardTimer);
      child.removeListener("exit", onExit);
      child.removeListener("error", onError);
      resolve(outcome);
    };

    const onExit = (code, signal) => {
      finish({ forced, code, signal });
    };

    const onError = () => {
      finish({ forced, errored: true });
    };

    child.once("exit", onExit);
    child.once("error", onError);

    try {
      if (child.stdin && !child.stdin.destroyed && !child.stdin.writableEnded) {
        child.stdin.end();
      }
    } catch {
      // Best-effort EOF signal; SIGTERM still follows.
    }

    try {
      if (options.ask) options.ask(child);
      else child.kill("SIGTERM");
    } catch {
      finish({ forced: false, alreadyExited: true });
      return;
    }

    timer = setTimeout(() => {
      forced = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // Process already gone.
        finish({ forced: true });
        return;
      }
      // Wait briefly for the kernel to reap the killed child so locks/sockets
      // are released before quit completes, without hanging on unkillable D-state.
      killGuardTimer = setTimeout(() => {
        finish({ forced: true });
      }, 500);
      if (typeof killGuardTimer.unref === "function") killGuardTimer.unref();
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
  });
}

/**
 * On quit everything stops before the process ends. Each extra stopper knows
 * its own time limit. `onQuitting` runs once, when that begins.
 */
function installGracefulBridgeQuit({ app, bridge, extraStoppers = [], timeoutMs = 1500, onQuitting }) {
  let quitting = false;
  let stopped = false;

  app.on("before-quit", (event) => {
    if (stopped || event?.defaultPrevented) return;
    if (quitting) {
      if (event && typeof event.preventDefault === "function") {
        event.preventDefault();
      }
      return;
    }
    if (typeof bridge.beginShutdown === "function") {
      bridge.beginShutdown();
    }
    const bridgeRunning =
      typeof bridge.isRunning !== "function" || bridge.isRunning();
    const extraRunning = extraStoppers.some(
      (stopper) =>
        stopper &&
        (typeof stopper.isRunning !== "function" || stopper.isRunning()),
    );
    if (!bridgeRunning && !extraRunning) {
      stopped = true;
      return;
    }
    if (event && typeof event.preventDefault === "function") {
      event.preventDefault();
    }
    quitting = true;
    const stopTasks = [
      Promise.resolve(bridge.stopGracefully(timeoutMs)).catch(() => {}),
      ...extraStoppers.map((stopper) => {
        if (!stopper) return Promise.resolve();
        const fn = typeof stopper === "function" ? stopper : () => stopper.stop();
        return Promise.resolve().then(fn).catch(() => {});
      }),
    ];
    onQuitting?.();
    Promise.all(stopTasks)
      .finally(() => {
        stopped = true;
        app.quit();
      });
  });
}

module.exports = {
  stopChildGracefully,
  installGracefulBridgeQuit,
};
