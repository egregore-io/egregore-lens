"use strict";

const { LIMITS, isId, pathOf } = require("./commentFiles.cjs");

// What a window may ask. To keep a file is for whoever saves the comment.
const FOR_WINDOWS = new Set(["create", "write", "state", "retry", "remove", "read", "locate"]);

/** `fork()`: starts the worker (electron/commentFileWorker.cjs), which starts with the first question. */
function createCommentFileService({ root, fork, onState }) {
  let worker = null;
  let stopped = false;
  let calls = 0;
  const waiting = new Map();

  function start() {
    const child = fork();
    child.on("message", ({ call, value, error, id, state }) => {
      if (id) return onState(id, state);
      const asked = waiting.get(call);
      waiting.delete(call);
      if (error === undefined) asked?.resolve(value); else asked?.reject(new Error(error));
    });
    child.once("exit", () => {
      if (worker === child) worker = null;
      for (const [call, asked] of waiting) {
        if (asked.child !== child) continue;
        waiting.delete(call);
        asked.reject(new Error("The copy was interrupted."));
      }
    });
    return child;
  }
  function ask(operation, ...args) {
    if (stopped) return Promise.reject(new Error("Lens is closing."));
    const child = worker ??= start();
    return new Promise((resolve, reject) => {
      const call = ++calls;
      waiting.set(call, { child, resolve, reject });
      child.postMessage({ call, operation, args });
    });
  }

  return {
    limits: LIMITS,
    fromWindow(operation, args) {
      if (!FOR_WINDOWS.has(operation) || !Array.isArray(args)) return Promise.reject(new Error("Unknown request"));
      return ask(operation, ...args);
    },
    keep: ids => ask("keep", ids),
    /** Where the file is or will be. Null for what is not an ID of ours. */
    pathOf: (id, name) => isId(id) ? pathOf(root, id, name) : null,
    async stop() {
      const child = worker;
      if (!child) return;
      const closing = ask("close").catch(() => {});
      stopped = true;
      await closing;
      child.kill();
    },
  };
}

module.exports = { createCommentFileService };
