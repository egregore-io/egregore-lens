import assert from "node:assert/strict";
import test from "node:test";
import {
  FLEET_GATE_MAX_BURST_SCRIPT_MS,
  FLEET_GATE_MAX_HEARTBEAT_GAP_MS,
  FLEET_GATE_MAX_LONG_TASK_MS,
  buildFleetFixture,
  evaluateFleetGateBudget,
} from "./fleet-relaunch-gate.mjs";

test("fleet relaunch gate builds a 26-agent fleet with an uncaptured thread and offline relaunch target", () => {
  const { members, runtimes, threads } = buildFleetFixture(26);
  assert.equal(members.length, 26);
  assert.equal(runtimes.length, 26);
  assert.equal(members[0].name, "Observer");
  assert.equal(members[0].presence, "offline");
  assert.ok(threads.some((t) => t.name === "uncaptured-thread"));
});

test("fleet relaunch gate fails closed on any historical notice replay, >50ms long task, or heartbeat lapse", () => {
  const clean = evaluateFleetGateBudget({
    historicalNoticesReplayed: 0,
    longTasks: [{ start: 10, duration: 24 }, { start: 80, duration: FLEET_GATE_MAX_LONG_TASK_MS }],
    heartbeatSamples: 3,
    maxHeartbeatGapMs: 512,
  });
  assert.equal(clean.ok, true);
  assert.equal(clean.longTaskViolations.length, 0);
  assert.equal(clean.heartbeatLapsed, false);

  const replayFail = evaluateFleetGateBudget({
    historicalNoticesReplayed: 1,
    longTasks: [],
    heartbeatSamples: 3,
    maxHeartbeatGapMs: 505,
  });
  assert.equal(replayFail.ok, false);

  const taskFail = evaluateFleetGateBudget({
    historicalNoticesReplayed: 0,
    longTasks: [{ start: 10, duration: FLEET_GATE_MAX_LONG_TASK_MS + 1 }],
    heartbeatSamples: 3,
    maxHeartbeatGapMs: 510,
  });
  assert.equal(taskFail.ok, false);
  assert.equal(taskFail.longTaskViolations.length, 1);

  const heartbeatFail = evaluateFleetGateBudget({
    historicalNoticesReplayed: 0,
    longTasks: [],
    heartbeatSamples: 2,
    maxHeartbeatGapMs: FLEET_GATE_MAX_HEARTBEAT_GAP_MS + 1,
  });
  assert.equal(heartbeatFail.ok, false);
  assert.equal(heartbeatFail.heartbeatLapsed, true);

  const scriptFail = evaluateFleetGateBudget({
    historicalNoticesReplayed: 0,
    longTasks: [],
    heartbeatSamples: 3,
    maxHeartbeatGapMs: 505,
    scriptMs: FLEET_GATE_MAX_BURST_SCRIPT_MS + 1,
  });
  assert.equal(scriptFail.ok, false);
  assert.equal(scriptFail.scriptExceeded, true);

  assert.throws(() =>
    evaluateFleetGateBudget({
      historicalNoticesReplayed: 0,
      longTasks: [],
      heartbeatSamples: 1,
      maxHeartbeatGapMs: 500,
    }),
  );
});
