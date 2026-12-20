import assert from "node:assert/strict";
import test from "node:test";
import { attributeTask, burst, evaluateBudget, reply } from "./renderer-perf.mjs";

test("one long task fails even if all interactions meet budget", () => {
  const inputs = Array(20).fill(24);
  const tasks = [49, 50, 51].map(duration => ({ duration }));
  assert.deepEqual(evaluateBudget({ inputs, tasks }), { samples: 20, p95: 24, violations: [{ duration: 51 }] });
});

test("nearest rank p95 is strict and absent measurements fail closed", () => {
  const score = n => evaluateBudget({ inputs: [...Array(18).fill(20), 300, n], tasks: [] }).p95;
  assert(score(99) < 100);
  assert(!(score(100) < 100));
  assert.throws(() => evaluateBudget({ inputs: [], tasks: [] }));
});

test("production fixture supplies distinct large history, valid rows and a sequenced terminal burst", () => {
  const page = sessionId => reply({ command: "nexus.session_transcript", args: { sessionId } }, {});
  const river = page("s_fixture");
  assert(JSON.stringify(river).length > 1024 * 1024);
  assert.equal(river.events.length, new Set(river.events.map(e => e.id)).size);
  assert.notEqual(page("s_lake").events[0].id, river.events[0].id);
  const chunks = [];
  burst(chunk => chunks.push(chunk));
  assert(chunks.every(({ seq }, i) => seq === i + 2));
  assert.match(atob(chunks.at(-1).chunk), /Burst complete/);
});

test("frame evidence excludes unrelated scripts, preserves the budget and bounds output", () => {
  const task = { start: 100, duration: 80 };
  const frames = [{ start: 70, duration: 165, scripts: [
    { start: 70, duration: 30 }, { start: 180, duration: 55 },
    ...[9, 11, 12, 10].map(duration => ({ start: 101, duration })),
  ] }];
  const report = attributeTask(task, frames);
  assert.deepEqual(report.scripts.map(s => s.duration), [12, 11, 10]);
  assert.deepEqual(report.frames, [{ start: 70, duration: 165 }]);
  assert.equal(report.duration, 80);
  assert.deepEqual(attributeTask(task, []), { ...task, scripts: [], frames: [] });
});
