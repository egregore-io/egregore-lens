import { test } from "vitest";
import assert from "node:assert/strict";
import {
  buildRunErrorChatMessage,
  chatMessagesRenderEqual,
  compareChatStreamItems,
  upsertChatMessage,
} from "./chat";
import type { ChatMessage } from "@/lib/types";

// Reply-above-thinking regression: the transcript sorts by timestamp; the
// reply's stamp is turn-scoped (minted before reasoning streamed) while the
// live reasoning row is stamped at its first delta. The bridge clamps
// committed reasoning stamps below the reply, and upsert must ADOPT the
// committed stamp when replacing a live row — keeping the live first-delta
// time would put the reasoning row after the reply again.

function message(overrides: Partial<ChatMessage> & { id: string }): ChatMessage {
  return {
    role: "assistant",
    content: "",
    timestamp: 1,
    ...overrides,
  };
}

test("committed reasoning replaces the live row AND takes the clamped timestamp", () => {
  const liveReasoning = message({
    id: "response-segment:comp-r",
    content: "thinking…",
    timestamp: 1_500, // first reasoning delta — AFTER the reply's stamp
    metadata: { lens_ephemeral: "live_response_segment" },
  });
  const committedReasoning = message({
    id: "response-segment:comp-r",
    content: "thinking…",
    timestamp: 999, // bridge clamps to reply_ts - 1
    metadata: { reasoning_duration_ms: 1200 },
  });
  const reply = message({ id: "msg-reply", content: "The answer.", timestamp: 1_000 });

  let rows = [message({ id: "user-1", role: "user", timestamp: 100 }), liveReasoning];
  rows = upsertChatMessage(rows, committedReasoning);
  rows = upsertChatMessage(rows, reply);

  const ordered = [...rows].sort(compareChatStreamItems as never);
  assert.deepEqual(
    ordered.map((row) => row.id),
    ["user-1", "response-segment:comp-r", "msg-reply"],
    "reasoning sorts before the reply it produced",
  );
});

test("non-ephemeral rows keep their original timestamp on upsert", () => {
  const committed = message({ id: "msg-1", content: "v1", timestamp: 500 });
  const updated = message({ id: "msg-1", content: "v2", timestamp: 900 });
  const rows = upsertChatMessage([committed], updated);
  assert.equal(rows[0]!.timestamp, 500, "stable rows do not jump in the timeline");
  assert.equal(rows[0]!.content, "v2");
});

test("runtime error helper creates a visible assistant error row", () => {
  const row = buildRunErrorChatMessage({
    sessionId: "s1",
    runId: "turn-1",
    message: "image send failed",
    timestamp: 1234,
  });
  assert.equal(row.id, "runtime-error:s1:turn-1");
  assert.equal(row.role, "assistant");
  assert.equal(row.content, "image send failed");
  assert.equal(row.metadata?.live_terminal_status, "error");
  assert.equal(row.metadata?.live_terminal_error, "image send failed");
  assert.equal(row.metadata?.pact_validation, "pending");
});

test("message render equality notices projected media metadata changes", () => {
  const withoutMedia = message({
    id: "user-1",
    role: "user",
    content: "Describe the attached image.",
  });
  const withMedia = message({
    id: "user-1",
    role: "user",
    content: "Describe the attached image.",
    metadata: {
      media_refs: [
        {
          media_kind: "image",
          mime_type: "image/png",
          path: "/tmp/session/media/blobs/abc123",
        },
      ],
    },
  });

  assert.equal(chatMessagesRenderEqual([withoutMedia], [withMedia]), false);
});
