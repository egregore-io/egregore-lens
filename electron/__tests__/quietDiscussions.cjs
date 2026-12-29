"use strict";

// For tests of the main process that are not about discussions: nothing is moved and nothing waits.
const real = require("../sharedDiscussions.cjs");
module.exports = { ...real, createSharedDiscussions: ({ invoke }) => ({
  admit: (_command, run) => run(), connect() {}, heard() {}, start: () => null, operationsWhenReady: async () => null, host: () => null, stop() {}, invoke }) };
