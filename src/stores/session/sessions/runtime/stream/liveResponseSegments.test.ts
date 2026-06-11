import { test } from "vitest";
import assert from "node:assert/strict";
import {
  buildLiveResponseSegmentMessage,
  isLiveSegmentCoveredByCommittedMessage,
  mergeUncommittedTailMessages,
  pruneCoveredLiveResponseSegments,
  type LiveResponseSegmentInput,
} from "./liveResponseSegments";
import type { ChatMessage } from "@/lib/types";

function segmentInput(
  overrides: Partial<LiveResponseSegmentInput>,
): LiveResponseSegmentInput {
  return {
    sessionId: "s1",
    text: "delta",
    channel: "content",
    timestamp: 1,
    responseId: "turn-1",
    segmentId: overrides.displayRef ?? "comp-text",
    displayRef: "comp-text",
    pendingRef: overrides.displayRef ?? "comp-text",
    source: "assistant_delta",
    ...overrides,
  };
}

test("sibling lanes of one turn never cover each other (text lump regression)", () => {
  // The reasoning row enters messages first during the thinking phase…
  const reasoningRow = buildLiveResponseSegmentMessage(
    segmentInput({
      channel: "reasoning",
      displayRef: "comp-reasoning",
      responseId: "turn-1",
    }),
  );
  // …then the first content batch arrives for the SAME turn.
  const contentRow = buildLiveResponseSegmentMessage(
    segmentInput({
      channel: "content",
      displayRef: "comp-text",
      responseId: "turn-1",
    }),
  );

  assert.equal(
    isLiveSegmentCoveredByCommittedMessage(contentRow, [reasoningRow]),
    false,
    "content live row must paint while the reasoning row is on screen",
  );
});

test("commit replacement matches by exact component id", () => {
  const contentRow = buildLiveResponseSegmentMessage(
    segmentInput({ channel: "content", displayRef: "comp-text" }),
  );
  const committed: ChatMessage = {
    id: "committed-1",
    role: "assistant",
    content: "full reply",
    timestamp: 2,
    metadata: { stream_refs: ["comp-text"] },
  };

  assert.equal(
    isLiveSegmentCoveredByCommittedMessage(contentRow, [committed]),
    true,
    "committed message carrying the component id covers the live row",
  );

  const live = new Map([[contentRow.id, contentRow]]);
  pruneCoveredLiveResponseSegments(live, [committed]);
  assert.equal(live.size, 0, "covered live row pruned at commit");
});

test("a committed message from another component does not cover the row", () => {
  const contentRow = buildLiveResponseSegmentMessage(
    segmentInput({ channel: "content", displayRef: "comp-text" }),
  );
  const otherCommitted: ChatMessage = {
    id: "committed-other",
    role: "assistant",
    content: "previous turn",
    timestamp: 0,
    metadata: { stream_refs: ["comp-older"] },
  };

  assert.equal(
    isLiveSegmentCoveredByCommittedMessage(contentRow, [otherCommitted]),
    false,
  );
});

function message(overrides: Partial<ChatMessage> & { id: string }): ChatMessage {
  return {
    role: "assistant",
    content: "",
    timestamp: 1,
    ...overrides,
  };
}

// Pact is the only committed history; the event log contributes ONLY the
// uncommitted tail (rows newer than pact's last committed row). No
// backward compatibility for pre-ship sessions.

test("event rows at or before the pact head never render (double vision regression)", () => {
  const pact = [
    message({ id: "pact-user", role: "user", content: "Hello", timestamp: 10 }),
    message({ id: "comp-reasoning", content: "thinking", timestamp: 11 }),
    message({
      id: "pact-turn-1",
      content: "The answer.",
      timestamp: 12,
      metadata: { stream_refs: ["comp-text"] },
    }),
  ];
  // Event-log copies of the committed turn, under different ids and clocks.
  const events = [
    message({ id: "evt-uuid-1", role: "user", content: "Hello", timestamp: 9 }),
    message({
      id: "response-segment:comp-reasoning",
      content: "thinking",
      timestamp: 11,
      metadata: { display_ref: "comp-reasoning" },
    }),
    message({
      id: "comp-text",
      content: "The answer.",
      timestamp: 12,
      metadata: { stream_refs: ["comp-text"] },
    }),
  ];

  const merged = mergeUncommittedTailMessages(pact, events);
  assert.deepEqual(
    merged.map((row) => row.id),
    ["pact-user", "comp-reasoning", "pact-turn-1"],
    "the committed transcript is pact's alone",
  );
});

test("boundary clock skew: a just-committed copy past the head is dropped by component id", () => {
  const pact = [
    message({
      id: "pact-turn-1",
      content: "The answer.",
      timestamp: 30,
      metadata: { stream_refs: ["comp-text"] },
    }),
  ];
  const events = [
    message({
      id: "comp-text",
      content: "The answer.",
      timestamp: 32, // event-log clock ran a couple ms ahead
      metadata: { stream_refs: ["comp-text"] },
    }),
  ];

  const merged = mergeUncommittedTailMessages(pact, events);
  assert.deepEqual(merged.map((row) => row.id), ["pact-turn-1"]);
});

test("the in-flight tail appends (mid-turn re-entry)", () => {
  const pact = [
    message({ id: "pact-turn-1", content: "Earlier reply.", timestamp: 30 }),
  ];
  const events = [
    message({ id: "evt-old", role: "user", content: "Earlier ask", timestamp: 20 }),
    message({ id: "evt-inflight", role: "user", content: "New ask", timestamp: 40 }),
  ];

  const merged = mergeUncommittedTailMessages(pact, events);
  assert.deepEqual(
    merged.map((row) => row.id),
    ["pact-turn-1", "evt-inflight"],
    "only rows newer than the pact head come from the event log",
  );
});

test("empty pact (first turn still running) renders the event tail", () => {
  const events = [
    message({ id: "evt-user", role: "user", content: "Hello", timestamp: 10 }),
  ];
  const merged = mergeUncommittedTailMessages([], events);
  assert.deepEqual(merged.map((row) => row.id), ["evt-user"]);
});
