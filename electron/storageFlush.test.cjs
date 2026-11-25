"use strict";

// A renderer's localStorage write reaches disk only when the browser commits
// it, seconds later; a quick quit lost a fold choice (2026-11-25). The shell
// flushes on request and before quitting.
const assert = require("node:assert/strict");
const test = require("node:test");
const { installStorageFlush } = require("./storageFlush.cjs");

function fakes() {
  const handlers = new Map();
  const appEvents = new Map();
  const flushed = [];
  const ipcMain = { handle: (channel, fn) => handlers.set(channel, fn) };
  const app = { on: (name, fn) => appEvents.set(name, fn) };
  const session = { defaultSession: { flushStorageData: () => flushed.push("default") } };
  return { handlers, appEvents, flushed, ipcMain, app, session };
}

test("lens:flush-storage flushes the asking window's session at once", async () => {
  const f = fakes();
  installStorageFlush(f);
  const sender = { session: { flushStorageData: () => f.flushed.push("sender") } };
  assert.equal(await f.handlers.get("lens:flush-storage")({ sender }), true);
  assert.deepEqual(f.flushed, ["sender"]);
});

test("falls back to the default session, and before quitting flushes it", async () => {
  const f = fakes();
  installStorageFlush(f);
  assert.equal(await f.handlers.get("lens:flush-storage")({ sender: {} }), true);
  f.appEvents.get("before-quit")();
  assert.deepEqual(f.flushed, ["default", "default"]);
});

test("a failing flush answers false and never throws", async () => {
  const f = fakes();
  installStorageFlush(f);
  const sender = { session: { flushStorageData: () => { throw new Error("gone"); } } };
  assert.equal(await f.handlers.get("lens:flush-storage")({ sender }), false);
});
