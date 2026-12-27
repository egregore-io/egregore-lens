"use strict";

/**
 * What becomes of a part of Lens whose process dies: it is written down with its reason and exit
 * code, and a web page inside a window is loaded again by itself, without the window around it.
 * No address, no page content and no text of a chat is ever part of what is written down.
 */

const MAX_RELOADS = 3;
const RELOAD_WINDOW_MS = 60_000;

/** After a few deaths in a short time it stays as it is: loading again would only go on. */
function createReloadGuard({ max = MAX_RELOADS, windowMs = RELOAD_WINDOW_MS, now = Date.now } = {}) {
  let deaths = [];
  return {
    max,
    windowMs,
    /** Whether it may be loaded again, and how many times it was, this one included. */
    next() {
      const at = now();
      deaths = deaths.filter((one) => at - one <= windowMs);
      const allowed = deaths.length < max;
      if (allowed) deaths.push(at);
      return { allowed, attempt: deaths.length };
    },
  };
}

const deathOf = (details) => ({
  reason: typeof details?.reason === "string" ? details.reason : "unknown",
  exitCode: typeof details?.exitCode === "number" ? details.exitCode : null,
});

/** Writes one record beside the other lines of Lens and sends it to the structured log. */
function createDeathLog({ report, write = (line) => process.stdout.write(`${line}\n`) }) {
  return (tag, event, summary, level, outcome, data) => {
    write(`[${tag}] ${JSON.stringify(data)}`);
    try {
      report({ event, summary, level, component: "lens.electron", outcome, data });
    } catch {
      // Writing it down must never stand in the way of bringing it back.
    }
  };
}

/** One web page inside a window: a mock-up or a site. */
function watchPage(page, { windowId, part, log, quitting = () => false, guard = createReloadGuard() }) {
  page.on("render-process-gone", (_event, details) => {
    const death = deathOf(details);
    const over = death.reason === "clean-exit" || page.isDestroyed() || quitting();
    const { allowed, attempt } = over ? { allowed: false, attempt: 0 } : guard.next();
    const action = over ? "ignored" : allowed ? "auto_reload" : "reload_suppressed_crash_loop";
    log("page:gone", "lens.page.process_gone", `A ${part} in a window died (${death.reason}, exit=${death.exitCode}): ${action}`,
      over ? "info" : "error", allowed ? "recovered" : action, { ...death, part, windowId, action, attempt });
    // Not from inside the event: its process is still being taken down.
    if (allowed) setImmediate(() => { if (!page.isDestroyed()) page.reload(); });
  });
  page.on("unresponsive", () => log("page:unresponsive", "lens.page.unresponsive", `A ${part} in a window does not answer`, "error", "unresponsive", { part, windowId }));
  page.on("responsive", () => log("page:responsive", "lens.page.responsive", `A ${part} in a window answers again`, "info", "recovered", { part, windowId }));
}

/** The helpers of Chromium, such as the one that draws. Chromium starts them again itself. */
function watchHelpers(app, log, options = {}) {
  app.on("child-process-gone", (_event, details) => {
    const death = deathOf(details);
    const over = death.reason === "clean-exit";
    const kind = typeof details?.type === "string" ? details.type : "unknown";
    log("helper:gone", "lens.helper.process_gone", `The ${kind} helper died (${death.reason}, exit=${death.exitCode})`, over ? "info" : "error", "gone", {
      ...death, kind, ...(typeof details?.serviceName === "string" && details.serviceName ? { service: details.serviceName } : {}),
    });
    if (kind === "GPU" && !over && typeof options.onGpuGone === "function") {
      options.onGpuGone(death);
    }
  });
}

module.exports = { createDeathLog, createReloadGuard, watchHelpers, watchPage };
