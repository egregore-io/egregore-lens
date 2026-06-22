import { test } from "vitest";
import assert from "node:assert/strict";
import type { ContextSnapshot, ToolCallChip } from "@/lib/types";
import { enrichShellToolCallsFromSnapshot } from "./tools";

function chip(overrides: Partial<ToolCallChip>): ToolCallChip {
  return {
    id: "t1",
    kind: "tool_call",
    name: "shell_execute",
    params: { command: "git status" },
    status: "done",
    timestamp: 1,
    ...overrides,
  };
}

function snapshotWithHistory(
  entries: Array<Record<string, unknown>>,
): ContextSnapshot {
  return {
    episode: 1,
    history: [],
    active: null,
    scaffolds: [
      {
        id: "shell-1",
        type: "shell",
        coord: "d0",
        summary: "",
        status: "ready",
        state: { command_history: entries },
      },
    ],
  };
}

// tool_end can ship reference-only when the bridge loses the result_id
// dereference race; the scaffold's command_history back-fills the payload.

test("done chip with a null result gets its output back-filled", () => {
  const snapshot = snapshotWithHistory([
    { input: "git status", output: "On branch main", exit_code: 0 },
  ]);
  const [enriched] = enrichShellToolCallsFromSnapshot(
    [chip({ result: null })],
    snapshot,
    { runningChips: false },
  );
  assert.equal(enriched.status, "done", "settled status is kept");
  assert.match(String(enriched.result), /On branch main/);
});

test("a chip that already has a result is left alone", () => {
  const original = chip({ result: "<scaffold_result>original</scaffold_result>" });
  const snapshot = snapshotWithHistory([
    { input: "git status", output: "different", exit_code: 0 },
  ]);
  const [enriched] = enrichShellToolCallsFromSnapshot([original], snapshot, {
    runningChips: false,
  });
  assert.equal(enriched.result, original.result);
});

test("runningChips:false leaves running chips untouched (stale-entry guard)", () => {
  // Same command ran earlier in the session — its old history entry must
  // not settle the new running chip.
  const snapshot = snapshotWithHistory([
    { input: "git status", output: "old run", exit_code: 0 },
  ]);
  const [enriched] = enrichShellToolCallsFromSnapshot(
    [chip({ status: "running", result: undefined })],
    snapshot,
    { runningChips: false },
  );
  assert.equal(enriched.status, "running");
  assert.equal(enriched.result, undefined);
});

test("hydration default still settles running chips from history", () => {
  const snapshot = snapshotWithHistory([
    { input: "git status", output: "On branch main", exit_code: 0 },
  ]);
  const [enriched] = enrichShellToolCallsFromSnapshot(
    [chip({ status: "running" })],
    snapshot,
  );
  assert.equal(enriched.status, "done");
  assert.match(String(enriched.result), /On branch main/);
});
