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
    let timer = null;

    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      child.removeListener("exit", onExit);
      child.removeListener("error", onError);
      resolve(outcome);
    };

    const onExit = (code, signal) => {
      finish({ forced: false, code, signal });
    };

    const onError = () => {
      finish({ forced: false, errored: true });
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
      child.kill("SIGTERM");
    } catch {
      finish({ forced: false, alreadyExited: true });
      return;
    }

    timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Process already gone.
      }
      finish({ forced: true });
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
  });
}

function installGracefulBridgeQuit({ app, bridge, timeoutMs = 1500 }) {
  let quitting = false;
  let stopped = false;

  app.on("before-quit", (event) => {
    if (stopped) return;
    if (quitting) {
      if (event && typeof event.preventDefault === "function") {
        event.preventDefault();
      }
      return;
    }
    if (typeof bridge.beginShutdown === "function") {
      bridge.beginShutdown();
    }
    if (typeof bridge.isRunning === "function" && !bridge.isRunning()) {
      stopped = true;
      return;
    }
    if (event && typeof event.preventDefault === "function") {
      event.preventDefault();
    }
    quitting = true;
    Promise.resolve(bridge.stopGracefully(timeoutMs))
      .catch(() => {})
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
