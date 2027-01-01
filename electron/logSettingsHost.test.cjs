"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { createLogModeController } = require("./logMode.cjs");
const { createLogSettingsHost } = require("./logSettingsHost.cjs");

test("logSettingsHost reads/writes over local daemon IPC and never swallows refusals", async () => {
  const calls = [];
  const controller = createLogModeController({ version: "0.1.20", channel: "nightly" });
  const host = createLogSettingsHost({
    nexusHome: () => "/tmp/fake-nexus",
    logModeController: controller,
    load: () => ({
      nexusEndpoint: async (home) => ({ path: `${home}/sock` }),
      askNexus: async (_ep, call) => {
        calls.push(call);
        if (call.method === "local.logs.settings.get") {
          return {
            result: {
              mode: "errors",
              source: "saved",
              channel: "nightly",
              archive: { enabled: true, retentionDays: 30, maxSizeBytes: 5 * 1024 ** 3, runSupported: false },
            },
          };
        }
        if (call.method === "local.logs.settings.set") {
          if (call.params.mode === "errors") {
            return { error: { code: -32001, message: "local operator authority required" } };
          }
          return {
            result: {
              mode: "everything",
              source: "saved",
              channel: "nightly",
              archive: { enabled: true, retentionDays: 30, maxSizeBytes: 5 * 1024 ** 3, runSupported: true },
            },
          };
        }
        if (call.method === "local.logs.archive.run") {
          return { error: { code: -32601, message: "unknown local bridge method: local.logs.archive.run" } };
        }
        throw new Error(`unexpected method: ${call.method}`);
      },
    }),
  });

  // Startup sync picks up saved "errors" override even on a nightly build before Settings opens.
  assert.equal(controller.getMode(), "everything");
  const synced = await host.syncFromDaemon();
  assert.equal(synced.reachable, true);
  assert.equal(synced.archiveRunSupported, false);
  assert.equal(controller.getMode(), "errors");

  // Explicit refusal propagates without mutating mode.
  await assert.rejects(() => host.set({ mode: "errors" }), /local operator authority required/);

  // Successful set updates controller immediately and preserves archiveRunSupported like get.
  const updated = await host.set({ mode: "everything" });
  assert.equal(updated.mode, "everything");
  assert.equal(updated.archiveRunSupported, true);
  assert.equal(controller.getMode(), "everything");

  // Unsupported archive.run surfaces clear error instead of raw RPC error.
  await assert.rejects(() => host.runArchive(), /not available in this version of Nexus/i);

  assert.deepEqual(
    calls.map((c) => c.method),
    ["local.logs.settings.get", "local.logs.settings.set", "local.logs.settings.set", "local.logs.archive.run"],
  );
});

test("logSettingsHost applies live logs.settings.changed push events and notifies subscribers", () => {
  const seen = [];
  const controller = createLogModeController({ version: "0.1.20", channel: "nightly" });
  controller.subscribe((snap) => seen.push(snap));

  const host = createLogSettingsHost({
    nexusHome: () => null,
    load: () => ({}),
    logModeController: controller,
  });

  assert.equal(host.handleChangedEvent({ mode: "errors", source: "saved" }), true);
  assert.equal(controller.getMode(), "errors");
  assert.equal(seen.length, 1);
  assert.equal(seen[0].mode, "errors");
  assert.equal(seen[0].source, "saved");
  // Nested event envelope works too.
  assert.equal(host.handleChangedEvent({ data: { mode: "everything", source: "saved" } }), true);
  assert.equal(controller.getMode(), "everything");
  assert.equal(seen.length, 2);
});

test("cold desktop stays quiet with delayed saved settings and remains usable offline", async () => {
  const controller = createLogModeController({ channel: "canary", waitForSettings: true });
  let resolve;
  const delayed = new Promise(done => { resolve = done; });
  let online = false;
  const host = createLogSettingsHost({
    nexusHome: () => online ? "/test" : null,
    load: () => ({ nexusEndpoint: async () => "test", askNexus: () => delayed }),
    logModeController: controller,
  });
  assert.equal((await host.syncFromDaemon()).reachable, false);
  assert.equal(controller.getMode(), "errors");
  online = true;
  const pending = host.syncFromDaemon();
  assert.equal(controller.shouldEmitEntry({ level: "info" }), false);
  assert.equal(controller.shouldEmitEntry({ level: "error" }), true);
  resolve({ result: { mode: "errors", source: "saved" } });
  await pending;
  assert.equal(controller.getState().source, "saved");
  assert.equal(controller.getMode(), "errors");
  host.handleChangedEvent({ mode: "everything", source: "channel" });
  assert.equal(controller.getMode(), "everything");
});

test("a delayed channel snapshot cannot undo a live errors-only update", async () => {
  const controller = createLogModeController({ channel: "nightly", waitForSettings: true });
  const host = createLogSettingsHost({
    nexusHome: () => "/test",
    load: () => ({
      nexusEndpoint: async () => "test",
      askNexus: async () => ({ result: { mode: "everything", source: "channel" } }),
    }),
    logModeController: controller,
  });
  const oldRead = host.syncFromDaemon();
  host.handleChangedEvent({ mode: "errors", source: "saved" });
  assert.equal((await oldRead).mode, "errors");
  assert.equal(controller.getMode(), "errors");
});
