"use strict";

// Shared core projects between Electron's main process and renderer windows.
// Storage lives over the bridge transport; changes propagate by push events.
const REFUSAL = "Projects need Nexus, which cannot be reached right now.";
const ENDED = { ok: false, kind: "source_changed", message: "The connection to Nexus changed." };
const PLUGIN = {
  ok: false,
  kind: "plugin_required",
  message: "Projects need the Lens plugin for Nexus. Install or enable it and check access.",
};
const TOO_OLD = { ok: false, kind: "nexus_too_old", message: "Projects need a newer Nexus." };

const ON = "lens:projects-on";
const CALL = "lens:projects";
const WATCH = "lens:projects-watch";
const UNWATCH = "lens:projects-unwatch";
const CHANGED = "lens:projects-changed";

const ALLOWED_OPERATIONS = new Set([
  "listProjects",
  "getProject",
  "getProjectEnabledPlugins",
  "createProject",
  "updateProject",
  "deleteProject",
  "addMember",
  "removeMember",
  "enablePlugin",
  "disablePlugin",
]);

function missing(host) {
  host?.retryPlugin?.();
  if (host?.pluginRequired?.()) return PLUGIN;
  return host?.tooOld?.() ? TOO_OLD : { ok: false, kind: "nexus_away", message: REFUSAL };
}

function operationsOf(started) {
  if (!started?.projects) return [];
  return Object.keys(started.projects).filter(
    name => ALLOWED_OPERATIONS.has(name) && typeof started.projects[name] === "function",
  );
}

/**
 * Creates the Electron main-process host for core projects.
 * `load`: returns the bundled host factory `{ localProjectsHost }`.
 */
function createSharedProjects({ load, parts = {}, warn = () => {} }) {
  let host = null;
  let stopped = false;
  let begun = null;
  let startOk = true;
  let retrying = null;
  let settle;
  const ready = new Promise(resolve => { settle = resolve; });
  const said = new Set();
  const say = event => {
    if (!said.has(event)) {
      said.add(event);
      warn(event);
    }
  };

  function begin() {
    try {
      if (!stopped) {
        const started = load().localProjectsHost({ ...parts, warn });
        const result = typeof started?.start === "function" ? started.start() : true;
        if (result && typeof result.then === "function") {
          return result.then(
            ok => {
              startOk = ok !== false;
              host = started ?? null;
              settle(host);
            },
            () => {
              startOk = false;
              host = null;
              say("projects.shared.start_failed");
              settle(host);
            },
          );
        }
        startOk = result !== false;
        host = started ?? null;
      }
    } catch {
      startOk = false;
      host = null;
      say("projects.shared.start_failed");
    }
    settle(host);
    return undefined;
  }

  function retryStart() {
    if (stopped || !host) return undefined;
    if (retrying) return retrying;
    if (typeof host.start === "function") {
      const result = host.start();
      if (result && typeof result.then === "function") {
        retrying = result.then(
          ok => {
            startOk = ok !== false;
            return ok;
          },
          () => {
            startOk = false;
            say("projects.shared.start_failed");
            return false;
          },
        ).finally(() => {
          retrying = null;
        });
        return retrying;
      }
      startOk = result !== false;
      return result;
    }
    return host.retryPlugin?.();
  }

  function start() {
    if (begun === null) begun = begin() ?? false;
    else if (!stopped && host && (!startOk || !host.visit?.())) return retryStart();
    return begun || undefined;
  }

  const without = () => missing(host);

  async function call(operation, args) {
    let current = () => true;
    try {
      const started = await ready;
      const visit = started?.visit();
      if (!visit) return without();
      current = () => started.visit() === visit;
      if (typeof operation !== "string" || !operationsOf(started).includes(operation) || !Array.isArray(args)) {
        return { ok: false, kind: "unsupported", message: REFUSAL };
      }
      if (!current()) return ENDED;
      const value = await started.projects[operation](...args);
      return current() ? { ok: true, value } : ENDED;
    } catch (error) {
      if (!current()) return ENDED;
      return {
        ok: false,
        kind: typeof error?.kind === "string" ? error.kind : null,
        message: error?.message || "The request failed.",
      };
    }
  }

  function connect(ipcMain, assertWindow) {
    const watches = new Map();
    const known = new WeakSet();

    function drop(sender) {
      const mine = watches.get(sender);
      watches.delete(sender);
      for (const stop of mine?.values() ?? []) stop();
    }

    function watchesOf(sender) {
      let mine = watches.get(sender);
      if (!mine) {
        if (!known.has(sender)) {
          known.add(sender);
          sender.once("destroyed", () => drop(sender));
          sender.on("did-start-navigation", details => {
            if (details.isMainFrame && !details.isSameDocument) drop(sender);
          });
        }
        watches.set(sender, (mine = new Map()));
      }
      return mine;
    }

    const allowed = event => {
      try {
        assertWindow(event);
        return true;
      } catch {
        return false;
      }
    };

    ipcMain.on(ON, event => {
      event.returnValue = allowed(event) && host && host.visit() ? operationsOf(host) : null;
    });

    ipcMain.handle(CALL, async (event, operation, args) => {
      try {
        assertWindow(event);
      } catch {
        return { ok: false, kind: "forbidden", message: REFUSAL };
      }
      return call(operation, args);
    });

    ipcMain.on(WATCH, async (event, id, projectId) => {
      if (!allowed(event)) return;
      const { sender } = event;
      const mine = watchesOf(sender);
      if (mine.has(id)) return;
      mine.set(id, () => {});
      const projects = (await ready)?.projects;
      if (!projects || watches.get(sender) !== mine || !mine.has(id)) return;
      const changed = payload => {
        if (!sender.isDestroyed()) sender.send(CHANGED, id, payload ?? null);
      };
      const unsubscribe =
        projectId === null || projectId === undefined
          ? projects.subscribeChanges(changed)
          : projects.subscribeProject(projectId, changed);
      mine.set(id, unsubscribe);
    });

    ipcMain.on(UNWATCH, (event, id) => {
      const mine = watches.get(event.sender);
      mine?.get(id)?.();
      mine?.delete(id);
    });
  }

  const on = async () => !!(await ready);
  const currentOperations = () => (host && host.visit() ? operationsOf(host) : null);

  return {
    start,
    retryPlugin: retryStart,
    connect,
    call,
    on,
    currentOperations,
    host: () => host,
    stop: () => {
      stopped = true;
      host?.stop();
    },
  };
}

module.exports = {
  createSharedProjects,
  REFUSAL,
  CHANNELS: { ON, CALL, WATCH, UNWATCH, CHANGED },
};
