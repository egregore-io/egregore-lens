const test = require("node:test");
const assert = require("node:assert/strict");
const { desktopStartup } = require("./desktopStartup.cjs");

test("bridge callers wait for service setup and parent registration on the resulting boot", async () => {
  const events = [];
  let started, enrolled;
  const startup = desktopStartup({
    start: () => new Promise(resolve => { started = resolve; }),
    getStatus: () => ({ nexusHome: "current" }),
  }, home => {
    events.push(home);
    return new Promise(resolve => { enrolled = resolve; });
  }, assert.fail);
  const bridge = startup.then(() => events.push("bridge"));
  assert.deepEqual(events, []);
  started();
  await Promise.resolve();
  assert.deepEqual(events, ["current"]);
  enrolled();
  await bridge;
  assert.deepEqual(events, ["current", "bridge"]);
});

test("offline setup still permits non-Nexus bridge work", async () => {
  await desktopStartup({ start: async () => {}, getStatus: () => ({}) },
    async () => { throw new Error("offline"); }, assert.fail);
});
