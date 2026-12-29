const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const Module = require("node:module");

test("preload.cjs registers one ipcRenderer lens:event listener and routes O(1) by event name", () => {
  const ipcRenderer = new EventEmitter();
  let exposedApi = null;
  const origLoad = Module._load;
  const preloadPath = require.resolve("./preload.cjs");
  delete require.cache[preloadPath];
  Module._load = function (request, parent, isMain) {
    if (request === "electron") {
      return {
        ipcRenderer,
        contextBridge: {
          exposeInMainWorld(name, api) {
            if (name === "lensElectron") exposedApi = api;
          },
        },
        webUtils: { getPathForFile: () => "" },
      };
    }
    return origLoad.call(this, request, parent, isMain);
  };
  try {
    require("./preload.cjs");
  } finally {
    Module._load = origLoad;
    delete require.cache[preloadPath];
  }

  assert.ok(exposedApi, "lensElectron API was exposed");
  assert.equal(ipcRenderer.listenerCount("lens:event"), 1);

  const seenA = [];
  const seenB = [];
  const unsubs = [];
  for (let i = 0; i < 40; i += 1) {
    unsubs.push(exposedApi.on(`other:${i}`, () => {
      throw new Error("unrelated handler should not run");
    }));
  }
  const sharedHandler = (payload) => seenA.push(payload);
  const offA1 = exposedApi.on("nexus:fleet", sharedHandler);
  const offA2 = exposedApi.on("nexus:fleet", sharedHandler);
  const offB = exposedApi.on("board:changed", (payload) => seenB.push(payload));

  // Still exactly 1 ipcRenderer listener regardless of subscriber count.
  assert.equal(ipcRenderer.listenerCount("lens:event"), 1);

  ipcRenderer.emit("lens:event", {}, { event: "nexus:fleet", payload: { seq: 1 } });
  assert.deepEqual(seenA, [{ seq: 1 }, { seq: 1 }]);
  assert.deepEqual(seenB, []);

  // Unsubscribing one registration of a shared handler keeps the second registration active.
  offA1();
  ipcRenderer.emit("lens:event", {}, { event: "nexus:fleet", payload: { seq: 2 } });
  assert.deepEqual(seenA, [{ seq: 1 }, { seq: 1 }, { seq: 2 }]);

  offA2();
  offB();
  for (const off of unsubs) off();
  ipcRenderer.emit("lens:event", {}, { event: "nexus:fleet", payload: { seq: 3 } });
  assert.deepEqual(seenA, [{ seq: 1 }, { seq: 1 }, { seq: 2 }]);
});

test("preload.cjs performs a single lens:preload-boot sendSync in main frame and zero in subframes", () => {
  const loadWith = (isMainFrame, reply) => {
    const ipcRenderer = new EventEmitter();
    const syncCalls = [];
    ipcRenderer.sendSync = (channel) => {
      syncCalls.push(channel);
      return channel === "lens:preload-boot" ? reply : null;
    };
    let exposedApi = null;
    const origLoad = Module._load;
    const origMainFrame = process.isMainFrame;
    const origDocument = global.document;
    const origWindow = global.window;
    const unloadListeners = [];
    ipcRenderer.send = () => {};
    global.document = {
      visibilityState: "visible",
      activeElement: null,
      querySelector: () => null,
      addEventListener: () => {},
    };
    global.window = {
      addEventListener(type, fn) {
        if (type === "unload") unloadListeners.push(fn);
      },
      postMessage: () => {},
    };
    const preloadPath = require.resolve("./preload.cjs");
    delete require.cache[preloadPath];
    Object.defineProperty(process, "isMainFrame", { value: isMainFrame, configurable: true });
    Module._load = function (request, parent, isMain) {
      if (request === "electron") {
        return {
          ipcRenderer,
          contextBridge: {
            exposeInMainWorld(name, api) {
              if (name === "lensElectron") exposedApi = api;
            },
          },
          webUtils: { getPathForFile: () => "" },
        };
      }
      return origLoad.call(this, request, parent, isMain);
    };
    try {
      require("./preload.cjs");
    } finally {
      for (const fn of unloadListeners) fn();
      Object.defineProperty(process, "isMainFrame", { value: origMainFrame, configurable: true });
      if (origDocument === undefined) delete global.document;
      else global.document = origDocument;
      if (origWindow === undefined) delete global.window;
      else global.window = origWindow;
      Module._load = origLoad;
      delete require.cache[preloadPath];
    }
    return { syncCalls, exposedApi };
  };

  const mainRes = loadWith(true, {
    discussionOperations: ["listComments"],
    projectOperations: ["listProjects"],
    coreSettingsOperations: ["getSnapshot"],
    pluginRegistryEnabled: true,
    commentFilesLimits: { maxBytes: 1024 },
    initialAppLoad: true,
    localShells: true,
  });
  assert.deepEqual(mainRes.syncCalls, ["lens:preload-boot"]);
  assert.deepEqual(mainRes.exposedApi.discussions.operations, ["listComments"]);
  assert.deepEqual(mainRes.exposedApi.commentFiles.limits, { maxBytes: 1024 });
  assert.deepEqual(mainRes.exposedApi.projects.operations, ["listProjects"]);
  assert.deepEqual(mainRes.exposedApi.coreSettings.operations, ["getSnapshot"]);
  assert.ok(mainRes.exposedApi.plugins);
  assert.equal(mainRes.exposedApi.initialAppLoad, true);
  assert.equal(mainRes.exposedApi.localShells, true);

  const subRes = loadWith(false, {});
  assert.deepEqual(subRes.syncCalls, []);
  assert.equal(subRes.exposedApi.discussions, undefined);
  assert.equal(subRes.exposedApi.projects, undefined);
  assert.equal(subRes.exposedApi.coreSettings, undefined);
  assert.equal(subRes.exposedApi.plugins, undefined);
  assert.equal(subRes.exposedApi.initialAppLoad, false);
  assert.equal(subRes.exposedApi.localShells, false);
});
