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
