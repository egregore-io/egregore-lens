import { test } from "vitest";
import assert from "node:assert/strict";
import {
  buildLiveResponseSegmentMessage,
  isLiveSegmentCoveredByCommittedMessage,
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
