"use strict";

// For tests of the main process that are not about settings: nothing is moved and nothing waits.
const real = require("../coreSettings.cjs");
module.exports = {
  ...real,
  createCoreSettingsHost: () => ({
    connect: real.createCoreSettingsHost({ load: () => null }).connect,
    start: () => null,
    currentOperations: () => null,
    host: () => null,
    stop() {},
    call: async () => ({ ok: false, kind: "unavailable", message: "off" }),
    channels: real.CHANNELS,
  }),
};
