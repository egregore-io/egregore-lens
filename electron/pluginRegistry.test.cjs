"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { CHANNELS, registerPluginRegistryIpc } = require("./pluginRegistry.cjs");

test("registerPluginRegistryIpc exposes handlers, forwards errors, and broadcasts changes", async () => {
  const handlers = new Map();
  const ipcMain = {
    handle(channel, fn) { handlers.set(channel, fn); },
    removeHandler(channel) { handlers.delete(channel); },
  };
  const broadcasts = [];
  const listeners = new Set();
  const service = {
    async snapshot() { return { plugins: [], activationOrder: [], grants: [], revision: 1 }; },
    async list() { return [{ pluginId: "lens.nexus" }]; },
    async get(id) { return { pluginId: id }; },
    async enable(id) {
      const snap = { plugins: [{ pluginId: id, enabled: true }], activationOrder: [id], grants: [], revision: 2 };
      for (const l of listeners) l(snap);
      return snap;
    },
    async disable(id) {
      const err = new Error(`core plugin ${id}`);
      err.code = "core_plugin";
      throw err;
    },
    async listForProject(ids) { return { enabledPlugins: ids, availablePlugins: [], unavailableRequested: [] }; },
    async grantAccess(args) { return { id: "g1", ...args }; },
    async revokeAccess() { return true; },
    async canAccess() { return true; },
    async listGrants() { return []; },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };

  const reg = registerPluginRegistryIpc({
    ipcMain,
    getService: async () => service,
    broadcast: (ch, payload) => broadcasts.push([ch, payload]),
  });

  const listed = await handlers.get(CHANNELS.list)();
  assert.deepEqual(listed, { ok: true, value: [{ pluginId: "lens.nexus" }] });

  const enabled = await handlers.get(CHANNELS.enable)(null, "lens.video");
  assert.equal(enabled.ok, true);
  assert.equal(broadcasts.length, 1);
  assert.equal(broadcasts[0][0], CHANNELS.changed);

  const disabled = await handlers.get(CHANNELS.disable)(null, "lens.nexus");
  assert.equal(disabled.ok, false);
  assert.equal(disabled.code, "core_plugin");

  const forProj = await handlers.get(CHANNELS.forProject)(null, ["lens.video"]);
  assert.equal(forProj.ok, true);
  assert.deepEqual(forProj.value.enabledPlugins, ["lens.video"]);

  reg.dispose();
  assert.equal(handlers.size, 0);
  assert.equal(listeners.size, 0);
});
