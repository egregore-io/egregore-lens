import { test } from "vitest";
import assert from "node:assert/strict";
import { applyAguiEvent, type RowSink } from "./aguiReader";

function makeSink() {
  const calls: string[] = [];
  const sink: RowSink = {
    onRunStart: (r) => calls.push(`runStart:${r}`),
    onRunFinish: (t) => calls.push(`runFinish:${t}`),
    onTextStart: (id, ch) => calls.push(`textStart:${ch}:${id}`),
    onTextDelta: (id, ch, d) => calls.push(`textDelta:${ch}:${id}:${d}`),
    onTextEnd: (id, ch) => calls.push(`textEnd:${ch}:${id}`),
    onToolStart: (id, n, p) => calls.push(`toolStart:${id}:${n}:${p ?? ""}`),
    onToolArgs: (id, d) => calls.push(`toolArgs:${id}:${d}`),
    onToolEnd: (id) => calls.push(`toolEnd:${id}`),
    onToolResult: (id, c) => calls.push(`toolResult:${id}:${c}`),
    onComponent: (dto) => calls.push(`component:${dto.type}:${dto.pact_id}`),
  };
  const feed = (e: object) => applyAguiEvent(e as never, sink);
  return { feed, calls };
}

test("run lifecycle maps to start/finish (error is terminal too)", () => {
  const { feed, calls } = makeSink();
  feed({ type: "RUN_STARTED", threadId: "s1", runId: "t1" });
  feed({ type: "RUN_FINISHED", threadId: "s1", runId: "t1" });
  feed({ type: "RUN_ERROR", message: "boom" });
  assert.deepEqual(calls, ["runStart:t1", "runFinish:finished", "runFinish:error"]);
});

test("a full assistant text turn streams content deltas", () => {
  const { feed, calls } = makeSink();
  feed({ type: "TEXT_MESSAGE_START", messageId: "m1", role: "assistant" });
  feed({ type: "TEXT_MESSAGE_CONTENT", messageId: "m1", delta: "Hel" });
  feed({ type: "TEXT_MESSAGE_CONTENT", messageId: "m1", delta: "lo" });
  feed({ type: "TEXT_MESSAGE_END", messageId: "m1" });
  assert.deepEqual(calls, [
    "textStart:content:m1",
    "textDelta:content:m1:Hel",
    "textDelta:content:m1:lo",
    "textEnd:content:m1",
  ]);
});

test("reasoning is its own channel (REASONING_MESSAGE_*), not text-with-marker", () => {
  const { feed, calls } = makeSink();
  feed({ type: "REASONING_MESSAGE_START", messageId: "r1", role: "reasoning" });
  feed({ type: "REASONING_MESSAGE_CONTENT", messageId: "r1", delta: "thinking" });
  feed({ type: "REASONING_MESSAGE_END", messageId: "r1" });
  assert.deepEqual(calls, [
    "textStart:reasoning:r1",
    "textDelta:reasoning:r1:thinking",
    "textEnd:reasoning:r1",
  ]);
});

test("tool call: start/args/end then a separate result", () => {
  const { feed, calls } = makeSink();
  feed({ type: "TOOL_CALL_START", toolCallId: "tc1", toolCallName: "read_file", parentMessageId: "m1" });
  feed({ type: "TOOL_CALL_ARGS", toolCallId: "tc1", delta: '{"path":' });
  feed({ type: "TOOL_CALL_ARGS", toolCallId: "tc1", delta: '"a.ts"}' });
  feed({ type: "TOOL_CALL_END", toolCallId: "tc1" });
  feed({ type: "TOOL_CALL_RESULT", messageId: "res_1", toolCallId: "tc1", content: "ok", role: "tool" });
  assert.deepEqual(calls, [
    "toolStart:tc1:read_file:m1",
    'toolArgs:tc1:{"path":',
    'toolArgs:tc1:"a.ts"}',
    "toolEnd:tc1",
    "toolResult:tc1:ok",
  ]);
});

test("tool start without a name falls back to 'tool' and null parent", () => {
  const { feed, calls } = makeSink();
  feed({ type: "TOOL_CALL_START", toolCallId: "tc2" });
  assert.deepEqual(calls, ["toolStart:tc2:tool:"]);
});

test("lens.component CUSTOM surfaces a ComponentDTO (other CUSTOM facts are ignored here)", () => {
  const { feed, calls } = makeSink();
  feed({ type: "CUSTOM", name: "session.turn.completed", value: { session_id: "s1" } });
  feed({ type: "CUSTOM", name: "lens.component", value: { type: "notification", pact_id: "m1" } });
  assert.deepEqual(calls, ["component:notification:m1"]);
});

test("unknown / non-chat events are ignored (STATE_SNAPSHOT, MESSAGES_SNAPSHOT)", () => {
  const { feed, calls } = makeSink();
  feed({ type: "STATE_SNAPSHOT", snapshot: {} });
  feed({ type: "MESSAGES_SNAPSHOT", messages: [] });
  feed({ type: "WHATEVER" });
  assert.deepEqual(calls, []);
});
