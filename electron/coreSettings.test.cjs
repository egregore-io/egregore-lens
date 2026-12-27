"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { CHANNELS, createCoreSettingsHost } = require("./coreSettings.cjs");

function createFakeService() {
  const listeners = new Set();
  const profileListeners = new Map();
  let started = 0;
  let stopped = 0;

  const service = {
    start() {
      started++;
    },
    async stop() {
      stopped++;
    },
    async getGlobalSettings() {
      return { version: 1, settings: { themeMode: "dark" } };
    },
    async setSetting(key, value) {
      const event = { type: "settings.updated", version: 2, keys: [key], global: { [key]: value }, emittedAtMs: 100 };
      for (const fn of [...listeners]) fn(event);
      return { version: 2, settings: { [key]: value }, replayed: false };
    },
    async deleteProfile(profileId) {
      if (profileId === "default") {
        throw Object.assign(new Error("Cannot delete active profile"), { kind: "active_profile_delete" });
      }
      const event = { type: "profile.deleted", version: 3, profileId, emittedAtMs: 200 };
      for (const fn of [...listeners]) fn(event);
      for (const fn of [...(profileListeners.get(profileId) ?? [])]) fn(event);
      return { version: 3, deletedProfileId: profileId, replayed: false };
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    subscribeProfile(profileId, fn) {
      let set = profileListeners.get(profileId);
      if (!set) profileListeners.set(profileId, (set = new Set()));
      set.add(fn);
      return () => set.delete(fn);
    },
  };

  return {
    service,
    stats: () => ({ started, stopped, listeners: listeners.size }),
  };
}

function createWindowHarness(bridge) {
  const handlers = new Map();
  const ipcMain = {
    on: (channel, fn) => handlers.set(channel, fn),
    handle: (channel, fn) => handlers.set(channel, fn),
  };
  bridge.connect(ipcMain, (event) => {
    if (event.stranger) throw new Error("Unauthorized window");
  });

  function makeWindow() {
    let destroyed = false;
    const sender = Object.assign(new EventEmitter(), {
      sent: [],
      isDestroyed: () => destroyed,
      destroy() {
        destroyed = true;
        this.emit("destroyed");
      },
      send(...args) {
        this.sent.push(args);
      },
    });
    return {
      sender,
      send: (channel, ...args) => handlers.get(channel)({ sender }, ...args),
      invoke: (channel, ...args) => handlers.get(channel)({ sender }, ...args),
      strangerInvoke: (channel, ...args) => handlers.get(channel)({ sender, stranger: true }, ...args),
    };
  }

  return { handlers, makeWindow };
}

test("connects IPC, authorizes windows, dispatches operations, and maps errors", async () => {
  const { service, stats } = createFakeService();
  const bridge = createCoreSettingsHost({ load: () => ({ service }) });
  await bridge.start();
  assert.equal(stats().started, 1);

  const { makeWindow } = createWindowHarness(bridge);
  const win = makeWindow();

  const onEvent = { sender: win.sender };
  await bridge.start();
  const handlers = new Map();
  bridge.connect({ on: (c, f) => handlers.set(c, f), handle: (c, f) => handlers.set(c, f) }, () => {});
  await handlers.get(CHANNELS.ON)(onEvent);
  assert.ok(Array.isArray(onEvent.returnValue));
  assert.ok(onEvent.returnValue.includes("getGlobalSettings"));
  assert.ok(onEvent.returnValue.includes("setSetting"));

  const ok = await win.invoke(CHANNELS.CALL, "getGlobalSettings", []);
  assert.deepEqual(ok, { ok: true, value: { version: 1, settings: { themeMode: "dark" } } });

  const denied = await win.strangerInvoke(CHANNELS.CALL, "getGlobalSettings", []);
  assert.equal(denied.ok, false);
  assert.equal(denied.kind, "forbidden");

  const unsupported = await win.invoke(CHANNELS.CALL, "unknownOp", []);
  assert.equal(unsupported.ok, false);
  assert.equal(unsupported.kind, "unsupported");

  const activeDelete = await win.invoke(CHANNELS.CALL, "deleteProfile", ["default"]);
  assert.equal(activeDelete.ok, false);
  assert.equal(activeDelete.kind, "active_profile_delete");

  await bridge.stop();
  assert.equal(stats().stopped, 1);
});

test("pushes events immediately to all watching windows and cleans up on unwatch, navigation, and destroy", async () => {
  const { service, stats } = createFakeService();
  const bridge = createCoreSettingsHost({ load: () => ({ service }) });
  await bridge.start();

  const { makeWindow } = createWindowHarness(bridge);
  const winA = makeWindow();
  const winB = makeWindow();

  await winA.send(CHANNELS.WATCH, "watch-a", null);
  await winB.send(CHANNELS.WATCH, "watch-b", { profileId: "work" });
  assert.equal(stats().listeners, 1);

  await winA.invoke(CHANNELS.CALL, "setSetting", ["themeMode", "light"]);
  assert.equal(winA.sender.sent.length, 1);
  assert.equal(winA.sender.sent[0][0], CHANNELS.CHANGED);
  assert.equal(winA.sender.sent[0][1], "watch-a");
  assert.equal(winA.sender.sent[0][2].type, "settings.updated");
  assert.equal(winB.sender.sent.length, 0);

  await winA.invoke(CHANNELS.CALL, "deleteProfile", ["work"]);
  assert.equal(winA.sender.sent.length, 2);
  assert.equal(winB.sender.sent.length, 1);
  assert.equal(winB.sender.sent[0][2].type, "profile.deleted");

  // Unwatch stops delivery.
  winA.send(CHANNELS.UNWATCH, "watch-a");
  assert.equal(stats().listeners, 0);

  // Navigation cleans up remaining watches.
  winB.sender.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
  await winA.invoke(CHANNELS.CALL, "deleteProfile", ["work"]);
  assert.equal(winB.sender.sent.length, 1);

  // Destroy cleans up watches as well.
  await winA.send(CHANNELS.WATCH, "watch-a2", null);
  assert.equal(stats().listeners, 1);
  winA.sender.destroy();
  assert.equal(stats().listeners, 0);
});

test("returns source_changed when visit changes mid-call", async () => {
  let visit = { id: 1 };
  const service = {
    start() {},
    async getGlobalSettings() {
      visit = { id: 2 };
      return { version: 1, settings: {} };
    },
    subscribe() {
      return () => {};
    },
  };
  const bridge = createCoreSettingsHost({ load: () => ({ service, visit: () => visit }) });
  await bridge.start();
  const result = await bridge.call("getGlobalSettings", []);
  assert.equal(result.ok, false);
  assert.equal(result.kind, "source_changed");
});
