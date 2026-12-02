"use strict";

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const http = require("node:http");
const test = require("node:test");
const {
  stopChildGracefully,
  installGracefulBridgeQuit,
} = require("./bridgeShutdown.cjs");

test("installGracefulBridgeQuit defers before-quit until bridge stops, then re-quits once", async () => {
  const listeners = new Map();
  let quitCalls = 0;
  let running = true;
  let stopCalls = 0;
  let releaseStop;
  const stopPromise = new Promise((resolve) => {
    releaseStop = resolve;
  });

  const app = {
    on(event, fn) {
      listeners.set(event, fn);
    },
    quit() {
      quitCalls += 1;
      const ev = { prevented: false, preventDefault() { this.prevented = true; } };
      listeners.get("before-quit")(ev);
      return ev;
    },
  };
  const bridge = {
    isRunning: () => running,
    stopGracefully: async () => {
      stopCalls += 1;
      await stopPromise;
      running = false;
    },
  };

  installGracefulBridgeQuit({ app, bridge, timeoutMs: 500 });
  const firstEvent = { prevented: false, preventDefault() { this.prevented = true; } };
  listeners.get("before-quit")(firstEvent);

  assert.equal(firstEvent.prevented, true);
  assert.equal(stopCalls, 1);
  assert.equal(quitCalls, 0);

  releaseStop();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(quitCalls, 1);
  assert.equal(stopCalls, 1);
});

test("stopChildGracefully lets a child send DELETE /providers/:id before exit on SIGTERM + stdin EOF", async () => {
  const received = [];
  const server = http.createServer((req, res) => {
    received.push({
      method: req.method,
      url: req.url,
      auth: req.headers.authorization,
    });
    res.writeHead(204);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  try {
    const childScript = `
      const http = require("node:http");
      let exiting = false;
      function shutdown() {
        if (exiting) return;
        exiting = true;
        const req = http.request({
          hostname: "127.0.0.1",
          port: ${port},
          path: "/providers/action_board?registrationId=reg_quit_1",
          method: "DELETE",
          headers: { Authorization: "Bearer nxprov_quit" },
        }, (res) => {
          res.resume();
          res.on("end", () => process.exit(0));
        });
        req.on("error", () => process.exit(1));
        req.end();
      }
      process.on("SIGTERM", shutdown);
      process.stdin.resume();
      process.stdin.on("end", shutdown);
      process.stdout.write("READY\\n");
    `;
    const child = spawn(process.execPath, ["-e", childScript], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    await new Promise((resolve, reject) => {
      child.stdout.once("data", () => resolve());
      child.once("error", reject);
    });

    const outcome = await stopChildGracefully(child, { timeoutMs: 2000 });
    assert.equal(outcome.forced, false);
    assert.equal(outcome.code, 0);
    assert.deepEqual(received, [
      {
        method: "DELETE",
        url: "/providers/action_board?registrationId=reg_quit_1",
        auth: "Bearer nxprov_quit",
      },
    ]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("stopChildGracefully escalates to SIGKILL when a child ignores SIGTERM", async () => {
  const child = spawn(
    process.execPath,
    ["-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000); process.stdout.write("READY\\n");'],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  await new Promise((resolve, reject) => {
    child.stdout.once("data", () => resolve());
    child.once("error", reject);
  });

  const outcome = await stopChildGracefully(child, { timeoutMs: 120 });
  assert.equal(outcome.forced, true);
});
