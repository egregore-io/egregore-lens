const { performance } = require("node:perf_hooks");

// Keep source coordinates and simple JS symbols only. Never persist URLs,
// filesystem paths, query strings, eval text, arguments or exception messages.
function frames(stack) {
  if (typeof stack !== "string") return [];
  const result = [];
  for (const line of stack.slice(0, 8192).split("\n")) {
    const loc = line.match(/\/([\w.-]{1,96}\.[cm]?[jt]sx?):(\d+):(\d+)\)?\s*$/);
    if (!loc) continue;
    const fn = line.match(/^\s*at (?:async )?([\w.$]{1,96}) \(/)?.[1];
    result.push((fn ? fn + " " : "") + loc.slice(1).join(":"));
    if (result.length === 12) break;
  }
  return result;
}

const { isLensAppDocumentUrl } = require("./terminalIpc.cjs");

// Chromium gives the place a frozen page is stuck at only to a page that was
// served with this header. Only the Lens page itself gets it.
function allowCallStacks(session, appEntry) {
  session?.webRequest?.onHeadersReceived({ urls: ["<all_urls>"], types: ["mainFrame"] }, (details, respond) => {
    if (!isLensAppDocumentUrl(details.url, appEntry)) return respond({});
    respond({ responseHeaders: { ...details.responseHeaders,
      "Document-Policy": ["include-js-call-stacks-in-crash-reports"] } });
  });
}

function watchRenderer(win, bridge, {
  appEntry, getContents, internal = false, quitting = () => false, gpuRecovery = null,
  now = () => performance.now(), schedule = setInterval,
}) {
  const panes = new Set(["chat", "mockups", "projects", "project", "board", "action-board",
    "terminal", "browser", "explorer", "settings", "agents", "extension", "page", "native", "file", "files", "pdf", "logs"]);
  const kib = n => Number.isSafeInteger(n) && n >= 0 && n <= 2 ** 32 ? n : null;
  let open = [];
  let sample = null, sampledAt = 0, navigatedAt = 0, warned = false;
  const diagnostics = () => sample && ({ ...sample, sampleAgeMs: Math.round(now() - sampledAt),
    navigationAgeMs: Math.round(now() - navigatedAt) });
  diagnostics.hasUnsafeDraft = () => unsafe.size > 0 || durableUnsafe;
  diagnostics.hasRestartVeto = () => unsafe.size > 0 || durableUnsafe;
  function observe(value) {
    const activePane = panes.has(value.pane) ? value.pane : "other";
    sampledAt = now();
    open = Array.isArray(value.open) ? [...new Set(value.open.slice(0, 12).map(one => panes.has(one) ? one : "other"))] : [];
    const changed = activePane !== sample?.activePane;
    if (changed) navigatedAt = sampledAt;
    sample = {
      activePane, previousPane: (changed ? sample?.activePane : sample?.previousPane) ?? null,
      usedHeapKiB: kib(value.usedHeapSize), totalHeapKiB: kib(value.totalHeapSize),
      heapLimitKiB: kib(value.heapSizeLimit),
    };
    if (!internal || warned || !(sample.usedHeapKiB > 512 * 1024)) return;
    warned = true;
    const entry = {
      event: "lens.renderer.heap_budget", component: "lens.electron", level: "warn",
      summary: "Renderer heap exceeded the 512 MiB development budget", data: diagnostics(),
    };
    process.stderr.write("[lens:heap-budget] " + JSON.stringify(entry) + "\n");
    if (bridge.child && !bridge.shuttingDown) {
      Promise.resolve().then(() => bridge.invoke("logs.append_nexus_events", { entries: [entry] })).catch(() => {});
    }
  }
  const unsafe = new Set();
  let durableUnsafe = false;
  let admitted = false;
  // Keep the breaker across document changes. Only sustained, healthy beats
  // allow a second recovery, so a bad startup cannot create a reload loop.
  let attempted = false, locked = false, healthySince = null, awaitingBeat = false;
  const wc = win.webContents;
  allowCallStacks(wc.session, appEntry);
  let last = now(), beat = null, stalled = false, collecting = false, generation = 0;
  const report = (phase, elapsed, stack = []) => {
    if (wc.isDestroyed() || bridge.shuttingDown) return;
    const entry = {
      event: "lens.renderer.watchdog", component: "lens.electron",
      summary: "Desktop responsiveness " + phase, level: phase === "recovered" ? "info" : "warn",
      duration_ms: Math.round(elapsed), outcome: phase === "recovered" ? "recovered" : "slow",
      data: { phase, contents_id: wc.id, generation, pending: bridge.pending.size,
        bridge_buffer_bytes: bridge.child?.stdin?.writableLength ?? 0, stack,
        active_pane: sample?.activePane ?? null, open },
    };
    process.stderr.write("[lens:watchdog] " + JSON.stringify(entry) + "\n");
    if (bridge.child) {
      Promise.resolve().then(() => bridge.invoke("logs.append_nexus_events", {entries:[entry]})).catch(() => {});
    }
  };
  function reset() {
    beat = healthySince = null;
    stalled = attempted = false;
  }
  wc.on("did-start-navigation", (_, url, inPlace, main) => {
    if (!main || inPlace) return;
    sample = null;
    open = [];
    warned = false;
    if (stalled) report("navigation_during_stall", now() - beat);
    admitted = false;
    generation++;
    reset();
    collecting = false;
  });
  wc.on("did-navigate", (_, url) => {
    admitted = isLensAppDocumentUrl(url, appEntry);
    unsafe.clear();
    durableUnsafe = false;
  });
  wc.on("render-process-gone", () => {
    admitted = false;
    generation++;
    reset();
  });
  wc.on("ipc-message", (event, channel, value, flag) => {
    if (
      channel !== "lens:renderer-heartbeat" &&
      channel !== "lens:draft-unsafe" &&
      channel !== "lens:durable-draft-unsafe"
    ) return;
    if (!admitted || !event.senderFrame || event.senderFrame !== wc.mainFrame ||
        !isLensAppDocumentUrl(event.senderFrame.url, appEntry)) return;
    if (channel === "lens:draft-unsafe") {
      if (typeof value === "string" && /^draft-\d{1,12}$/.test(value)) {
        if (flag === true) unsafe.add(value);
        if (flag === false) unsafe.delete(value);
      }
      return;
    }
    if (channel === "lens:durable-draft-unsafe") {
      if (typeof value === "boolean") durableUnsafe = value;
      return;
    }
    if (flag && typeof flag === "object") observe(flag);
    // Any admitted heartbeat proves the renderer is alive, even while covered or on another workspace.
    gpuRecovery?.noteHeartbeat?.(wc.id);
    if (value !== true) return reset();
    const t = now();
    if (stalled || awaitingBeat) report("recovered", beat === null ? 0 : t - beat);
    if (healthySince === null || beat === null || t - beat >= 2000) healthySince = t;
    if (t - healthySince >= 60000) locked = false;
    awaitingBeat = stalled = attempted = false;
    beat = t;
  });
  function recover(elapsed) {
    attempted = true;
    if (locked) return report("loop_suppressed", elapsed);
    if (unsafe.size || durableUnsafe) return report("draft_at_risk", elapsed);
    if (wc.isDevToolsOpened?.()) return report("debugger_open", elapsed);
    if (!isLensAppDocumentUrl(wc.mainFrame?.url, appEntry)) return report("document_changed", elapsed);
    locked = awaitingBeat = true;
    try {
      const pid = wc.getOSProcessId();
      const exclusive = pid > 0 && getContents().every(other =>
        other === wc || other.isDestroyed() || other.getOSProcessId() !== pid);
      if (exclusive) {
        // Existing render-process-gone handler reloads the same BrowserWindow
        // under its crash limit. Never kill a sibling view's process.
        report("restart_renderer", elapsed);
        wc.forcefullyCrashRenderer();
      } else {
        report("reload_shared_view", elapsed);
        wc.reload();
      }
    } catch {
      report("recovery_failed", elapsed);
    }
  }
  const timer = schedule(() => {
    const t = now(), lag = t - last - 500;
    last = t;
    if (beat === null || wc.isDestroyed() || bridge.shuttingDown || quitting()) return;
    if (!win.isVisible() || win.isMinimized()) return reset();
    if (lag >= 1500) {
      report("main_loop_delayed", lag);
      reset();
      beat = t;
      return;
    }
    if (gpuRecovery?.isRecovering?.()) return;
    if (stalled) {
      if (!attempted && t - beat >= 8000) recover(t - beat);
      return;
    }
    if (t - beat < 2000) return;
    stalled = true;
    const epoch = generation, elapsed = t - beat;
    report("renderer_heartbeat_lost", elapsed);
    // Chromium may never return when JS is idle. Limit to one outstanding
    // interrupt per document, and never await it on the main loop.
    if (collecting) return;
    collecting = true;
    Promise.resolve().then(() => {
      if (!wc.isDestroyed() && epoch === generation) return wc.mainFrame.collectJavaScriptCallStack?.();
    }).then(stack => {
      if (epoch !== generation || wc.isDestroyed()) return;
      const trace = frames(stack);
      report(trace.length ? "renderer_stack" : "stack_unavailable", elapsed, trace);
    }).catch(() => {
      if (epoch === generation) report("stack_unavailable", elapsed);
    }).finally(() => { if (epoch === generation) collecting = false; });
  }, 500);
  timer.unref();
  wc.once("destroyed", () => clearInterval(timer));
  return diagnostics;
}
module.exports = { watchRenderer, frames };
