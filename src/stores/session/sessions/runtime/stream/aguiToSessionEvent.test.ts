import { test } from "vitest";
import assert from "node:assert/strict";
import type { BaseEvent } from "@ag-ui/client";
import { sessionEventsFromAguiEvent } from "./aguiToSessionEvent";

const SID = "sess-1";

function asAgui(obj: Record<string, unknown>): BaseEvent {
  return obj as unknown as BaseEvent;
}

test("TEXT_MESSAGE_CONTENT -> assistant_delta on the text channel", () => {
  const out = sessionEventsFromAguiEvent(
    asAgui({ type: "TEXT_MESSAGE_CONTENT", messageId: "msg_1", delta: "Hello" }),
    SID,
    7,
  );
  assert.equal(out.length, 1);
  const ev = out[0];
  assert.equal(ev.kind, "assistant_delta");
  assert.equal(ev.session_id, SID);
  assert.equal(ev.seq, 7);
  const chunks = (ev.payload as { chunks: Array<Record<string, unknown>> }).chunks;
  assert.deepEqual(chunks, [{ channel: "text", delta: "Hello", component_id: "msg_1" }]);
});

test("REASONING_MESSAGE_CONTENT -> assistant_delta on the reasoning channel", () => {
  const out = sessionEventsFromAguiEvent(
    asAgui({ type: "REASONING_MESSAGE_CONTENT", messageId: "r1", delta: "The" }),
    SID,
    1,
  );
  assert.equal(out.length, 1);
  const chunks = (out[0].payload as { chunks: Array<Record<string, unknown>> }).chunks;
  assert.deepEqual(chunks, [{ channel: "reasoning", delta: "The", component_id: "r1" }]);
});

test("empty delta paints nothing", () => {
  const out = sessionEventsFromAguiEvent(
    asAgui({ type: "TEXT_MESSAGE_CONTENT", messageId: "m", delta: "" }),
    SID,
    1,
  );
  assert.deepEqual(out, []);
});

test("RUN_STARTED -> runtime_state running=true (no task_id)", () => {
  const out = sessionEventsFromAguiEvent(
    asAgui({ type: "RUN_STARTED", runId: "run-9", threadId: "t" }),
    SID,
    2,
  );
  assert.equal(out.length, 1);
  assert.equal(out[0].kind, "runtime_state");
  assert.deepEqual(out[0].payload, { running: true });
});

test("RUN_FINISHED -> runtime_state running=false, turn_complete", () => {
  const out = sessionEventsFromAguiEvent(
    asAgui({ type: "RUN_FINISHED", runId: "run-9" }),
    SID,
    3,
  );
  assert.deepEqual(out[0].payload, { running: false, reason: "turn_complete" });
});

test("RUN_ERROR -> runtime_state running=false, error", () => {
  const out = sessionEventsFromAguiEvent(asAgui({ type: "RUN_ERROR" }), SID, 4);
  assert.deepEqual(out[0].payload, { running: false, reason: "error" });
});

test("structural / tool / custom frames are ignored (hydrate from PACT)", () => {
  for (const type of [
    "TEXT_MESSAGE_START",
    "TEXT_MESSAGE_END",
    "REASONING_MESSAGE_START",
    "REASONING_MESSAGE_END",
    "TOOL_CALL_START",
    "TOOL_CALL_ARGS",
    "TOOL_CALL_END",
    "TOOL_CALL_RESULT",
    "CUSTOM",
  ]) {
    assert.deepEqual(
      sessionEventsFromAguiEvent(asAgui({ type }), SID, 1),
      [],
      `${type} should map to no session events`,
    );
  }
});
