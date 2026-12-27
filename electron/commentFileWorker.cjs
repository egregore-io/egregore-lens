"use strict";

// The process that copies the files of comments, so that a large one never holds up a window or the messages.
const { createCommentFiles } = require("./commentFiles.cjs");

const port = process.parentPort;
const files = createCommentFiles({ root: process.argv[2], onState: (id, state) => port.postMessage({ id, state }) });

port.on("message", async ({ data: { call, operation, args } }) => {
  try {
    port.postMessage({ call, value: await files[operation](...args) });
  } catch (error) {
    port.postMessage({ call, error: error?.message || "The request failed." });
  }
});
