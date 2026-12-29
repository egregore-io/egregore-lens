"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { PendingInvokeRegistry } = require("./pendingInvokes.cjs");

test("settling an invoke clears it before its deadline", async () => {
  const registry = new PendingInvokeRegistry({ timeoutMs: 20, maxPending: 2 });
  const result = new Promise((resolve, reject) => {
    assert.equal(registry.register(1, "sessions.list", resolve, reject), true);
  });

  assert.equal(registry.size, 1);
  assert.equal(registry.resolve(1, "ok"), true);
  assert.equal(await result, "ok");
  assert.equal(registry.size, 0);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(registry.size, 0);
});

test("expired invokes reject and are removed", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const registry = new PendingInvokeRegistry({ timeoutMs: 10, maxPending: 2 });
  const result = new Promise((resolve, reject) => {
    registry.register(2, "nexus.observe_tail", resolve, reject);
  });
  t.mock.timers.tick(10);

  await assert.rejects(result, (err) => {
    assert.match(err.message, /nexus\.observe_tail timed out after 10ms/);
    assert.equal(err.code, "BACKEND_TIMEOUT");
    return true;
  });
  assert.equal(registry.size, 0);
  assert.equal(registry.resolve(2, "late"), false);
});

test("pending capacity rejects without retaining another invoke", async () => {
  const registry = new PendingInvokeRegistry({ timeoutMs: 1_000, maxPending: 1 });
  const first = new Promise((resolve, reject) => {
    registry.register(1, "first", resolve, reject);
  });
  const overflow = new Promise((resolve, reject) => {
    assert.equal(registry.register(2, "second", resolve, reject), false);
  });

  await assert.rejects(overflow, /pending invoke capacity 1 exceeded/);
  assert.equal(registry.size, 1);
  registry.rejectAll(new Error("done"));
  await assert.rejects(first, /done/);
  assert.equal(registry.size, 0);
});

test("only agent launch outlasts the Python cold-start deadline", (t) => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  const registry = new PendingInvokeRegistry();
  const expired = [];
  for (const command of ["nexus.members", "nexus.agent_launch"]) {
    registry.register(command, command, assert.fail, error => expired.push([error.label, error.timeoutMs]));
  }
  t.mock.timers.tick(105_000);
  assert.deepEqual(expired, [["nexus.members", 35_000]]);
  t.mock.timers.tick(5000);
  assert.deepEqual(expired[1], ["nexus.agent_launch", 110_000]);
  assert.equal(registry.size, 0);
});

test("default pending invoke capacity aligns with Python bridge queue capacity", () => {
  const registry = new PendingInvokeRegistry();
  assert.equal(registry.maxPending, 256);
});
