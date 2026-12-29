"use strict";

// For tests of the main process that are not about projects: nothing is moved and nothing waits.
const real = require("../sharedProjects.cjs");
module.exports = {
  ...real,
  createSharedProjects: () => ({
    connect: real.createSharedProjects({ load: () => null }).connect,
    start: () => null,
    currentOperations: () => null,
    host: () => null,
    stop() {},
    call: async () => ({ ok: false, kind: "nexus_away", message: "off" }),
  }),
};
