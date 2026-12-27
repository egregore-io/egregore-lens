"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { BUILD_DEFAULTS, resolveCoreFeatureSwitches } = require("./coreFeatureSwitches.cjs");

test("all five core rollout switches default to off and toggle independently", () => {
  assert.deepEqual(BUILD_DEFAULTS, {
    filesLogsSearch: false,
    pluginRegistry: false,
    needsYou: false,
    settingsAndLook: false,
    projects: false,
  });

  const off = resolveCoreFeatureSwitches({});
  assert.deepEqual(off, BUILD_DEFAULTS);

  const partial = resolveCoreFeatureSwitches({
    LENS_CORE_ENABLE_NEEDS_YOU: "1",
    LENS_CORE_ENABLE_PLUGIN_REGISTRY: "true",
  });
  assert.deepEqual(partial, {
    filesLogsSearch: false,
    pluginRegistry: true,
    needsYou: true,
    settingsAndLook: false,
    projects: false,
  });
});
