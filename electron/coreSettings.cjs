"use strict";

// Core settings and profiles host bridge between Electron's main process and renderer windows.
// All persistence flows through the bridge transport; never opens lens.db directly.

const UNAVAILABLE = "Core settings storage is unavailable right now.";
const ENDED = { ok: false, kind: "source_changed", message: "The settings storage connection changed." };

const ON = "lens:core-settings-on";
const CALL = "lens:core-settings";
const WATCH = "lens:core-settings-watch";
const UNWATCH = "lens:core-settings-unwatch";
const CHANGED = "lens:core-settings-changed";

const ALLOWED_OPERATIONS = Object.freeze([
  "getSnapshot",
  "getGlobalSettings",
  "getSetting",
  "setSetting",
  "patchGlobalSettings",
  "resetGlobalSettings",
  "listProfiles",
  "getProfile",
  "getActiveProfile",
  "getEffectiveSettings",
  "createProfile",
  "renameProfile",
  "updateProfileSettings",
  "resetProfileSettings",
  "switchActiveProfile",
  "deleteProfile",
  "takeoverWindowLook",
]);

const ALLOWED_SET = new Set(ALLOWED_OPERATIONS);
const START_TIMEOUT_MS = 15_000;

/**
 * Creates the Electron main-process bridge for core settings and profiles.
 * `load` returns `{ service, visit?, stop? }` (or a Promise resolving to it),
 * where `service` is a CoreSettingsService backed by the bridge transport.
 */
function createCoreSettingsHost({ load, warn = () => {} }) {
  let host = null;
  let stopped = false;
  let begun = null;
  let startOk = true;
  let retrying = null;
  let settle;
  const ready = new Promise((resolve) => {
    settle = resolve;
  });

  function operations(started) {
    if (!started?.service) return [];
    return ALLOWED_OPERATIONS.filter(
      (name) => typeof started.service[name] === "function" || typeof started[name] === "function",
    );
  }

  function begin() {
    try {
      if (stopped) {
        settle(null);
        return undefined;
      }
      const loaded = load();
      const finish = (started) => {
        if (stopped) {
          void started?.stop?.();
          void started?.service?.stop?.();
          host = null;
          settle(null);
          return undefined;
        }
        if (!started?.service) {
          host = null;
          settle(null);
          return undefined;
        }
        const startRes = typeof started.start === "function" ? started.start() : started.service.start?.();
        if (startRes && typeof startRes.then === "function") {
          return startRes.then(
            (ok) => {
              startOk = ok !== false;
              host = started;
              settle(host);
            },
            () => {
              startOk = false;
              host = null;
              warn("core_settings.start_failed");
              settle(null);
            },
          );
        }
        startOk = startRes !== false;
        host = started;
        settle(host);
        return undefined;
      };
      if (loaded && typeof loaded.then === "function") {
        return loaded.then(finish, () => {
          startOk = false;
          host = null;
          warn("core_settings.start_failed");
          settle(null);
        });
      }
      return finish(loaded);
    } catch {
      startOk = false;
      host = null;
      warn("core_settings.start_failed");
      settle(null);
      return undefined;
    }
  }

  function retryPlugin() {
    if (stopped || !host) return undefined;
    if (startOk && (typeof host.visit !== "function" || host.visit())) return undefined;
    if (retrying) return retrying;
    if (typeof host.retryPlugin === "function") return host.retryPlugin();
    const startFn = typeof host.start === "function" ? () => host.start() : host.service?.start ? () => host.service.start() : null;
    if (!startFn) return undefined;
    const res = startFn();
    if (res && typeof res.then === "function") {
      retrying = res.then(
        (ok) => {
          startOk = ok !== false;
          return ok;
        },
        () => {
          startOk = false;
          warn("core_settings.start_failed");
          return false;
        },
      ).finally(() => {
        retrying = null;
      });
      return retrying;
    }
    startOk = res !== false;
    return res;
  }

  function start() {
    if (begun === null) begun = begin() ?? false;
    else if (!stopped && host && (!startOk || (typeof host.visit === "function" && !host.visit()))) {
      return retryPlugin();
    }
    return begun || undefined;
  }

  async function call(operation, args) {
    let current = () => true;
    try {
      const started = await ready;
      if (!started?.service) {
        return { ok: false, kind: "unavailable", message: UNAVAILABLE };
      }
      if (typeof started.visit === "function") {
        const visit = started.visit();
        if (!visit) {
          void retryPlugin();
          return { ok: false, kind: "unavailable", message: UNAVAILABLE };
        }
        current = () => started.visit() === visit;
      }
      const handler =
        typeof operation === "string" && ALLOWED_SET.has(operation)
          ? typeof started.service[operation] === "function"
            ? started.service[operation]
            : typeof started[operation] === "function"
              ? started[operation]
              : null
          : null;
      if (!handler || !Array.isArray(args)) {
        return { ok: false, kind: "unsupported", message: "Unsupported settings operation." };
      }
      const value = await handler(...args);
      return current() ? { ok: true, value } : ENDED;
    } catch (error) {
      if (!current()) return ENDED;
      return {
        ok: false,
        kind: typeof error?.kind === "string" ? error.kind : "internal_error",
        message: error?.message || "The settings request failed.",
      };
    }
  }

  function connect(ipcMain, assertWindow) {
    const watches = new Map();
    const known = new WeakSet();

    function drop(sender) {
      const mine = watches.get(sender);
      watches.delete(sender);
      for (const stopWatch of mine?.values() ?? []) stopWatch();
    }

    function watchesOf(sender) {
      let mine = watches.get(sender);
      if (!mine) {
        if (!known.has(sender)) {
          known.add(sender);
          sender.once("destroyed", () => drop(sender));
          sender.on("did-start-navigation", (details) => {
            if (details?.isMainFrame && !details?.isSameDocument) drop(sender);
          });
        }
        watches.set(sender, (mine = new Map()));
      }
      return mine;
    }

    const allowed = (event) => {
      try {
        assertWindow(event);
        return true;
      } catch {
        return false;
      }
    };

    ipcMain.on(ON, (event) => {
      event.returnValue =
        allowed(event) && host && (typeof host.visit !== "function" || host.visit())
          ? operations(host)
          : null;
    });

    ipcMain.handle(CALL, async (event, operation, args) => {
      try {
        assertWindow(event);
      } catch {
        return { ok: false, kind: "forbidden", message: "Window is not authorized." };
      }
      return call(operation, args);
    });

    ipcMain.on(WATCH, async (event, id, scope = null) => {
      if (!allowed(event) || typeof id !== "string" || !id) return;
      const { sender } = event;
      const mine = watchesOf(sender);
      if (mine.has(id)) return;
      mine.set(id, () => {});

      const service = (await ready)?.service;
      if (!service || watches.get(sender) !== mine || !mine.has(id)) return;

      const push = (changeEvent) => {
        if (!sender.isDestroyed()) {
          sender.send(CHANGED, id, changeEvent);
        }
      };

      const profileId =
        scope && typeof scope === "object" && typeof scope.profileId === "string"
          ? scope.profileId
          : null;

      const unsubscribe =
        profileId && typeof service.subscribeProfile === "function"
          ? service.subscribeProfile(profileId, push)
          : service.subscribe(push);

      mine.set(id, unsubscribe);
    });

    ipcMain.on(UNWATCH, (event, id) => {
      const mine = watches.get(event.sender);
      mine?.get(id)?.();
      mine?.delete(id);
    });
  }

  async function stop() {
    stopped = true;
    const current = host;
    host = null;
    await current?.service?.stop?.();
    await current?.stop?.();
  }

  const currentOperations = () =>
    host && (typeof host.visit !== "function" || host.visit()) ? operations(host) : null;

  return {
    start,
    call,
    connect,
    stop,
    retryPlugin,
    currentOperations,
    host: () => host,
    channels: { ON, CALL, WATCH, UNWATCH, CHANGED },
  };
}

module.exports = {
  ALLOWED_OPERATIONS,
  CHANNELS: { ON, CALL, WATCH, UNWATCH, CHANGED },
  createCoreSettingsHost,
};
