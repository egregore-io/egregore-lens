import { test } from "vitest";
import assert from "node:assert/strict";
import { applyAguiEvent } from "@/runtime/agui/aguiReader";
import { buildAguiRowSink, type AguiRowSinkDeps } from "./aguiRowSink";
import type { ToolCallChip } from "@/lib/types";

// mergeToolEvent → traceToolEvent reads `window.__lensDevTrace`; provide a stub so the pure
// tool-row mapping is testable in vitest's node environment (no DOM). Without `window` defined
// the trace helper throws a ReferenceError before the mapping runs.
(globalThis as { window?: unknown }).window ??= {};

type Seg = { channel: string; text: string; responseId: string; displayRef: string; source: string };

function harness(over: Partial<AguiRowSinkDeps> = {}) {
  const {
    markLiveRowsErrored: markLiveRowsErroredOverride,
    appendRunErrorMessage: appendRunErrorMessageOverride,
    ...rest
  } = over;
  const segs: Seg[] = [];
  const refreshed: string[] = [];
  const finalized: string[] = [];
  const markedErrored: Array<string | null | undefined> = [];
  let cleared = 0;
  let stripped = 0;
  let toolCalls: ToolCallChip[] = [];
  const componentTypes: string[] = [];
  const appendedRunErrors: Array<{ message?: string | null; runId?: string | null }> = [];
  const deps = {
    sessionId: "s1",
    upsertLiveResponseSegment: (i) => segs.push(i as unknown as Seg),
    liveResponseSegmentRef: (b) => `ref:${b}`,
    updateToolCalls: (updater) => {
      toolCalls = updater(toolCalls);
    },
    addComponent: (dto) => componentTypes.push(`${dto.type}:${dto.pact_id}`),
    refreshFromPact: (src) => {
      refreshed.push(src);
      return Promise.resolve(true);
    },
    clearStreaming: () => {
      cleared += 1;
    },
    stripLiveRows: () => {
      stripped += 1;
    },
    finalizeTurn: (t) => {
      finalized.push(t);
    },
    markLiveRowsErrored: (message?: string | null) => {
      markedErrored.push(message);
      return markLiveRowsErroredOverride
        ? Boolean(markLiveRowsErroredOverride(message))
        : false;
    },
    appendRunErrorMessage: (message?: string | null, runId?: string | null) => {
      appendedRunErrors.push({ message, runId });
      appendRunErrorMessageOverride?.(message, runId);
    },
    now: () => 1000,
    ...rest,
  } as AguiRowSinkDeps & {
    markLiveRowsErrored: (message?: string | null) => boolean;
  };
  const sink = buildAguiRowSink(deps as AguiRowSinkDeps);
  const feed = (e: object) => applyAguiEvent(e as never, sink);
  return {
    feed,
    segs,
    refreshed,
    finalized,
    get cleared() {
      return cleared;
    },
    get stripped() {
      return stripped;
    },
    get toolCalls() {
      return toolCalls;
    },
    componentTypes,
    markedErrored,
    appendedRunErrors,
  };
}

test("text deltas stream as content live segments tagged with the run id", () => {
  const h = harness();
  h.feed({ type: "RUN_STARTED", runId: "t1" });
  h.feed({ type: "TEXT_MESSAGE_START", messageId: "m1" });
  h.feed({ type: "TEXT_MESSAGE_CONTENT", messageId: "m1", delta: "Hel" });
  h.feed({ type: "TEXT_MESSAGE_CONTENT", messageId: "m1", delta: "lo" });
  assert.equal(h.segs.length, 2);
  assert.equal(h.segs[0]!.channel, "content");
  assert.equal(h.segs[0]!.text, "Hel");
  assert.equal(h.segs[0]!.responseId, "t1");
  assert.equal(h.segs[0]!.displayRef, "ref:m1");
  assert.equal(h.segs[0]!.source, "assistant_delta");
});

test("reasoning deltas use the reasoning channel", () => {
  const h = harness();
  h.feed({ type: "REASONING_MESSAGE_CONTENT", messageId: "r1", delta: "think" });
  assert.equal(h.segs.length, 1);
  assert.equal(h.segs[0]!.channel, "reasoning");
  assert.equal(h.segs[0]!.displayRef, "ref:r1");
});

test("empty deltas are skipped", () => {
  const h = harness();
  h.feed({ type: "TEXT_MESSAGE_CONTENT", messageId: "m1", delta: "" });
  assert.equal(h.segs.length, 0);
});

test("terminal run unsticks, commits from PACT, then clears live rows", async () => {
  const h = harness();
  h.feed({ type: "RUN_FINISHED" });
  assert.deepEqual(h.finalized, ["finished"]); // composer unstuck immediately
  assert.deepEqual(h.refreshed, ["agui-run-finished"]); // committed from PACT
  assert.equal(h.cleared, 0); // not cleared until the refresh resolves
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(h.cleared, 1); // live rows cleared after commit lands
  assert.equal(h.stripped, 1); // and the stale live rows are retired from the transcript
});

test("terminal run refreshes session metadata after the PACT commit lands", async () => {
  const calls: string[] = [];
  const h = harness({
    refreshSessionMeta: (source) => {
      calls.push(source);
    },
  });
  h.feed({ type: "RUN_FINISHED" });
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(calls, ["agui-run-finished"]);
  assert.equal(h.cleared, 1);
  assert.equal(h.stripped, 1);
});

test("RUN_ERROR keeps live rows after refresh because the assistant may not have committed", async () => {
  const h = harness({ markLiveRowsErrored: () => true });
  h.feed({ type: "RUN_ERROR", message: "boom" });
  assert.deepEqual(h.finalized, ["error"]);
  assert.deepEqual(h.refreshed, ["agui-run-error"]);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(h.cleared, 0);
  assert.equal(h.stripped, 0);
  assert.deepEqual(h.markedErrored, ["boom"]);
  assert.deepEqual(h.appendedRunErrors, []);
});

test("RUN_ERROR with no live assistant row requests a visible error message", async () => {
  const h = harness();
  h.feed({ type: "RUN_STARTED", runId: "turn-1" });
  h.feed({ type: "RUN_ERROR", message: "image send failed" });
  assert.deepEqual(h.finalized, ["error"]);
  assert.deepEqual(h.markedErrored, ["image send failed"]);
  assert.deepEqual(h.appendedRunErrors, [
    { message: "image send failed", runId: "turn-1" },
  ]);
});

test("a refresh that rejects KEEPS live rows (reply is not lost)", async () => {
  const h = harness({ refreshFromPact: () => Promise.reject(new Error("nope")) });
  h.feed({ type: "RUN_FINISHED" });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(h.cleared, 0);
  assert.equal(h.stripped, 0);
});

test("a raced/abandoned refresh (resolves false) keeps live rows", async () => {
  const h = harness({ refreshFromPact: () => Promise.resolve(false) });
  h.feed({ type: "RUN_FINISHED" });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(h.cleared, 0);
  assert.equal(h.stripped, 0);
});

test("tool call streams: start → running chip, args coalesce, end+result → done", () => {
  const h = harness();
  h.feed({ type: "RUN_STARTED", runId: "t1" });
  h.feed({ type: "TOOL_CALL_START", toolCallId: "tc1", toolCallName: "read_file" });
  assert.equal(h.toolCalls.length, 1);
  assert.equal(h.toolCalls[0]!.name, "read_file");
  assert.equal(h.toolCalls[0]!.status, "running");

  h.feed({ type: "TOOL_CALL_ARGS", toolCallId: "tc1", delta: '{"path":' });
  h.feed({ type: "TOOL_CALL_ARGS", toolCallId: "tc1", delta: '"a.ts"}' });
  h.feed({ type: "TOOL_CALL_END", toolCallId: "tc1" });
  assert.equal(h.toolCalls.length, 1, "END must update the existing chip, not add one");
  assert.deepEqual(h.toolCalls[0]!.params, { path: "a.ts" });
  assert.equal(h.toolCalls[0]!.status, "done");

  h.feed({ type: "TOOL_CALL_RESULT", toolCallId: "tc1", content: "file body" });
  assert.equal(h.toolCalls.length, 1, "RESULT must back-fill the same chip");
  assert.equal(h.toolCalls[0]!.result, "file body");
});

test("malformed/partial tool args do not throw — params fall back to {}", () => {
  const h = harness();
  h.feed({ type: "TOOL_CALL_START", toolCallId: "tc2", toolCallName: "grep" });
  h.feed({ type: "TOOL_CALL_ARGS", toolCallId: "tc2", delta: '{"q":' }); // never completed
  h.feed({ type: "TOOL_CALL_END", toolCallId: "tc2" });
  assert.equal(h.toolCalls.length, 1);
  assert.deepEqual(h.toolCalls[0]!.params, {});
});

test("lens.component events are stashed (by type+pact_id); other CUSTOM facts are not", () => {
  const h = harness();
  h.feed({ type: "CUSTOM", name: "session.turn.completed", value: { session_id: "s1" } });
  h.feed({ type: "CUSTOM", name: "lens.component", value: { type: "notification", pact_id: "m1" } });
  assert.deepEqual(h.componentTypes, ["notification:m1"]);
});
