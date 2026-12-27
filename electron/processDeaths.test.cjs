const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { createDeathLog, createReloadGuard, watchHelpers, watchPage } = require("./processDeaths.cjs");

function page() {
  const one = new EventEmitter();
  one.reloads = 0;
  one.gone = false;
  one.isDestroyed = () => one.gone;
  one.reload = () => { one.reloads += 1; };
  return one;
}
const soon = () => new Promise((resolve) => setImmediate(resolve));
function logged() {
  const lines = [], entries = [];
  return { lines, entries, log: createDeathLog({ report: (entry) => entries.push(entry), write: (line) => lines.push(line) }) };
}

test("a page that dies is written down and loaded again, and stays after a few deaths in a short time", async () => {
  let at = 0;
  const one = page(), { log, entries, lines } = logged();
  watchPage(one, { windowId: "popout-1", part: "mock-up", log, guard: createReloadGuard({ now: () => at }) });
  for (let i = 1; i <= 4; i += 1) {
    one.emit("render-process-gone", {}, { reason: "crashed", exitCode: 11 });
    assert.equal(one.reloads, Math.min(i - 1, 3), "not from inside the event");
    await soon();
  }
  assert.equal(one.reloads, 3);
  assert.deepEqual(entries.map((entry) => [entry.event, entry.outcome, entry.data.attempt]), [
    ...[1, 2, 3].map((attempt) => ["lens.page.process_gone", "recovered", attempt]), ["lens.page.process_gone", "reload_suppressed_crash_loop", 3],
  ]);
  assert.deepEqual(entries[0].data, { reason: "crashed", exitCode: 11, part: "mock-up", windowId: "popout-1", action: "auto_reload", attempt: 1 });
  assert.match(lines[0], /^\[page:gone\] \{"reason":"crashed","exitCode":11/);
  at = 60_001;
  one.emit("render-process-gone", {}, { reason: "oom", exitCode: 9 });
  await soon();
  assert.equal(one.reloads, 4);
});

test("a page that ended by itself, is gone or belongs to a Lens that closes is not loaded again", async () => {
  const closing = page(), ended = page(), gone = page(), { log, entries } = logged();
  gone.gone = true;
  for (const one of [ended, gone]) watchPage(one, { windowId: "main", part: "site", log });
  watchPage(closing, { windowId: "main", part: "site", log, quitting: () => true });
  ended.emit("render-process-gone", {}, { reason: "clean-exit", exitCode: 0 });
  for (const one of [closing, gone]) one.emit("render-process-gone", {}, { reason: "crashed", exitCode: 1 });
  await soon();
  assert.deepEqual([ended, closing, gone].map((one) => one.reloads), [0, 0, 0]);
  assert.deepEqual(entries.map((entry) => entry.outcome), ["ignored", "ignored", "ignored"]);
});

test("a page that hangs and a helper that dies are written down, with no address in it", () => {
  const app = new EventEmitter(), one = page(), { log, lines, entries } = logged();
  const gpuDeaths = [];
  one.getURL = () => { throw new Error("nobody asks for the address"); };
  watchPage(one, { windowId: "main", part: "site", log });
  watchHelpers(app, log, { onGpuGone: (death) => gpuDeaths.push(death) });
  one.emit("unresponsive");
  one.emit("responsive");
  app.emit("child-process-gone", {}, { type: "GPU", reason: "crashed", exitCode: 133, serviceName: "GPU", name: "https://example.org/?key=1" });
  app.emit("child-process-gone", {}, { type: "GPU", reason: "clean-exit", exitCode: 0, serviceName: "GPU" });
  app.emit("child-process-gone", {}, { type: "Utility", reason: "crashed", exitCode: 1 });
  assert.deepEqual(entries.slice(0, 3).map(({ event }) => event), ["lens.page.unresponsive", "lens.page.responsive", "lens.helper.process_gone"]);
  assert.deepEqual(entries[2].data, { reason: "crashed", exitCode: 133, kind: "GPU", service: "GPU" });
  assert.deepEqual(gpuDeaths, [{ reason: "crashed", exitCode: 133 }]);
  assert.doesNotMatch(lines.join(), /example/);
});

test("a log that fails does not stand in the way", async () => {
  const one = page();
  watchPage(one, { windowId: "main", part: "site", log: createDeathLog({ report: () => { throw new Error("no"); }, write: () => {} }) });
  one.emit("render-process-gone", {}, { reason: "killed", exitCode: 9 });
  await soon();
  assert.equal(one.reloads, 1);
});
