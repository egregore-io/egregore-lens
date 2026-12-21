import assert from "node:assert/strict";
import test from "node:test";
import {
  BOARD_GATE_MAX_LONG_TASK_MS,
  BOARD_GATE_MIN_FPS,
  buildActionBoardFixture,
  evaluateBoardScrollBudget,
} from "./action-board-scroll-gate.mjs";

test("action board scroll gate builds Operator's ~2k-item multi-project fixture", () => {
  const { projects, items } = buildActionBoardFixture(1959);
  assert.equal(projects.length, 8);
  assert.equal(items.length, 1959);
  assert.ok(items.filter((i) => i.status === "todo").length >= 200);
  assert.ok(items.filter((i) => i.status === "done").length >= 1000);
});

test("action board scroll gate enforces 55+ FPS and zero long tasks >50ms", () => {
  const pass = evaluateBoardScrollBudget({
    fps: 60.1,
    frameSamples: 45,
    longTasks: [{ start: 10, duration: 24 }, { start: 90, duration: BOARD_GATE_MAX_LONG_TASK_MS }],
  });
  assert.equal(pass.ok, true);
  assert.equal(pass.fpsOk, true);
  assert.equal(pass.longTaskViolations.length, 0);

  const slowFps = evaluateBoardScrollBudget({
    fps: BOARD_GATE_MIN_FPS - 0.5,
    frameSamples: 45,
    longTasks: [],
  });
  assert.equal(slowFps.ok, false);
  assert.equal(slowFps.fpsOk, false);

  const longTaskFail = evaluateBoardScrollBudget({
    fps: 60,
    frameSamples: 45,
    longTasks: [{ start: 120, duration: BOARD_GATE_MAX_LONG_TASK_MS + 1 }],
  });
  assert.equal(longTaskFail.ok, false);
  assert.equal(longTaskFail.longTaskViolations.length, 1);

  assert.throws(() =>
    evaluateBoardScrollBudget({ fps: 60, frameSamples: 5, longTasks: [] }),
  );
});
