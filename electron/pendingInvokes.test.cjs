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

test("pending invoke registry reserves write capacity under read and telemetry saturation", async () => {
  const registry = new PendingInvokeRegistry({ timeoutMs: 35_000, maxPending: 256 });
  const settled = [];

  // Fill 128 telemetry invokes; the 129th telemetry invoke is rejected at the 50% cap.
  for (let i = 1; i <= 128; i += 1) {
    assert.equal(
      registry.register(i, "logs.append_events", () => {}, () => {}),
      true,
    );
  }
  const extraTelemetry = new Promise((resolve, reject) => {
    assert.equal(registry.register(129, "logs.append_events", resolve, reject), false);
  });
  await assert.rejects(extraTelemetry, /pending invoke capacity 256 exceeded/);
  registry.rejectAll(new Error("reset"));

  // Fill 192 pending reads (leaving 64 slots reserved for interactive writes).
  for (let i = 1; i <= 192; i += 1) {
    assert.equal(
      registry.register(i, "projects.project_doc_read", () => {}, () => {}),
      true,
    );
  }
  const extraRead = new Promise((resolve, reject) => {
    assert.equal(registry.register(193, "projects.project_doc_read", resolve, reject), false);
  });
  await assert.rejects(extraRead, /pending invoke capacity 256 exceeded/);

  // Interactive mutations still register into the reserved write headroom.
  const mutations = [
    "comments.thread_open",
    "comments.review_note",
    "comments.review_suggestion_set_status",
    "projects.project_page_mark_read",
    "board.inbox_read",
  ];
  mutations.forEach((command, idx) => {
    const id = 200 + idx;
    assert.equal(
      registry.register(id, command, (v) => settled.push(v), assert.fail),
      true,
      `expected ${command} to fit in reserved write headroom`,
    );
    assert.equal(registry.resolve(id, command), true);
  });
  assert.deepEqual(settled, mutations);

  registry.rejectAll(new Error("cleanup"));
  assert.equal(registry.size, 0);
});

test("says once that answers come again, also when the first one is late", async () => {
  let again = 0;
  const registry = new PendingInvokeRegistry({ timeoutMs: 10, onAnswersAgain: () => { again += 1; } });
  const ask = (id) => new Promise((resolve, reject) => registry.register(id, "lanes.subscribe", resolve, reject));
  const quick = ask(1);
  registry.resolve(1, "a");
  assert.equal(await quick, "a");
  assert.equal(again, 0);

  // The deadline alone does not keep the process running.
  const running = setTimeout(() => {}, 5000);
  await assert.rejects(ask(2), { code: "BACKEND_TIMEOUT" });
  clearTimeout(running);
  assert.equal(again, 0);
  assert.equal(registry.resolve(2, "late"), false);
  assert.equal(again, 1);
  assert.equal(registry.resolve(3, "nobody asked"), false);
  assert.equal(again, 1);

  const lost = ask(4);
  registry.rejectAll(new Error("Python bridge exited (1)"));
  await assert.rejects(lost, /exited/);
  registry.reject(5, new Error("an error is an answer too"));
  assert.equal(again, 2);
});
