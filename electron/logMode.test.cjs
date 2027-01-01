"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const {
  releaseChannelForStamp,
  defaultLogModeForChannel,
  parseLogMode,
  createLogModeController,
} = require("./logMode.cjs");

test("only explicitly stamped released builds default to errors", () => {
  assert.equal(releaseChannelForStamp("released"), "released");
  assert.equal(releaseChannelForStamp("stable"), "released");
  assert.equal(defaultLogModeForChannel("released"), "errors");
  assert.equal(releaseChannelForStamp("canary"), "canary");
  assert.equal(defaultLogModeForChannel("canary"), "everything");
  assert.equal(releaseChannelForStamp("nightly"), "nightly");
  assert.equal(defaultLogModeForChannel("nightly"), "everything");
  assert.equal(releaseChannelForStamp(null), "dev");
  assert.equal(defaultLogModeForChannel(null), "everything");
  assert.equal(defaultLogModeForChannel(""), "everything");
  assert.equal(parseLogMode("errors-only"), "errors");
  assert.equal(parseLogMode("everything"), "everything");
  assert.equal(parseLogMode("invalid"), null);
});

test("unstamped build defaults to everything; released suppresses non-errors and switches live", () => {
  const unstamped = createLogModeController({ version: "0.1.20", channel: null });
  assert.equal(unstamped.getMode(), "everything");
  assert.equal(unstamped.getState().channel, "dev");

  const ctrl = createLogModeController({ version: "0.1.20", channel: "released" });
  assert.equal(ctrl.getMode(), "errors");
  const seen = [];
  const off = ctrl.subscribe((snap) => seen.push(snap.mode));

  assert.equal(ctrl.shouldEmitEntry({ level: "info", event: "a" }), false);
  assert.equal(ctrl.shouldEmitEntry({ level: "warn", event: "b" }), false);
  assert.equal(ctrl.shouldEmitEntry({ level: "error", event: "c" }), true);
  assert.deepEqual(
    ctrl.filterEntries([{ level: "info" }, { level: "error" }, { level: "debug" }]),
    [{ level: "error" }],
  );

  assert.equal(ctrl.setMode("everything", "saved"), true);
  assert.equal(ctrl.getMode(), "everything");
  assert.equal(ctrl.shouldEmitEntry({ level: "info", event: "a" }), true);
  assert.deepEqual(seen, ["everything"]);

  ctrl.resetToChannelDefault();
  assert.equal(ctrl.getMode(), "errors");
  assert.deepEqual(seen, ["everything", "errors"]);
  off();
});
