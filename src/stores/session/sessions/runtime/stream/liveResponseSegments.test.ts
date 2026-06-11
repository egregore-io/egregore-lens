import { test } from "vitest";
import assert from "node:assert/strict";
import {
  buildLiveResponseSegmentMessage,
  isLiveSegmentCoveredByCommittedMessage,
  mergeEventFallbackMessages,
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

test("event-log fallback never doubles a hydrated pact transcript (double vision regression)", () => {
  // Pact rows: user turn, reasoning node, assistant text (with stream refs).
  const pact = [
    message({ id: "pact-user", role: "user", content: "Hello" }),
    message({ id: "comp-reasoning", content: "thinking about it\n" }),
    message({
      id: "pact-turn-1",
      content: "Hello! Here is the answer.",
      metadata: { stream_refs: ["comp-text"] },
    }),
  ];
  // Event-log copies of the SAME rows under different identities: user has a
  // random uuid; reasoning matches by display_ref; text by component ref.
  // Whitespace differs slightly between the histories.
  const events = [
    message({ id: "evt-uuid-1", role: "user", content: "Hello" }),
    message({
      id: "response-segment:comp-reasoning",
      content: "thinking about it",
      metadata: { display_ref: "comp-reasoning" },
    }),
    message({
      id: "comp-text",
      content: "Hello!  Here is the answer.",
      metadata: { stream_refs: ["comp-text"] },
    }),
  ];

  const merged = mergeEventFallbackMessages(pact, events);
  assert.deepEqual(
    merged.map((row) => row.id),
    ["pact-user", "comp-reasoning", "pact-turn-1"],
    "every event copy is covered by its pact row",
  );
});

test("event-log fallback still fills genuine gaps", () => {
  const pact = [message({ id: "pact-user", role: "user", content: "Hello" })];
  const events = [
    message({ id: "evt-uuid-1", role: "user", content: "Hello" }),
    message({ id: "evt-uuid-2", content: "An answer pact never committed." }),
  ];

  const merged = mergeEventFallbackMessages(pact, events);
  assert.deepEqual(
    merged.map((row) => row.id),
    ["pact-user", "evt-uuid-2"],
    "uncovered event messages append; covered ones do not",
  );
});

test("gap-fills land at their timeline position, not the end", () => {
  // Pact committed the user turn and the reply, but the thinking row exists
  // only in the event log (e.g. opaque visibility). It must slot in BEFORE
  // the reply it belongs to — not after the whole transcript.
  const pact = [
    message({ id: "pact-user", role: "user", content: "Hello", timestamp: 10 }),
    message({ id: "pact-reply", content: "The answer.", timestamp: 30 }),
  ];
  const events = [
    message({ id: "evt-user", role: "user", content: "Hello", timestamp: 11 }),
    message({
      id: "response-segment:comp-r",
      content: "thinking…",
      timestamp: 20,
      metadata: { display_ref: "comp-r" },
    }),
  ];

  const merged = mergeEventFallbackMessages(pact, events);
  assert.deepEqual(
    merged.map((row) => row.id),
    ["pact-user", "response-segment:comp-r", "pact-reply"],
    "the uncovered thinking row sits between user turn and reply",
  );
});

test("repeated identical messages survive the content match", () => {
  // Two legit "Hello" user turns in pact; the event log also has two.
  const pact = [
    message({ id: "pact-user-1", role: "user", content: "Hello" }),
    message({ id: "pact-user-2", role: "user", content: "Hello", timestamp: 2 }),
  ];
  const events = [
    message({ id: "evt-1", role: "user", content: "Hello" }),
    message({ id: "evt-2", role: "user", content: "Hello", timestamp: 2 }),
  ];

  const merged = mergeEventFallbackMessages(pact, events);
  assert.equal(merged.length, 2, "each pact row consumes exactly one event copy");
});
