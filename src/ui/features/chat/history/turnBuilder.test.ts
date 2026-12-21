import { test } from "vitest";
import assert from "node:assert/strict";
import type { ChatRenderKind, ChatStreamRow } from "@/lib/types";
import { buildCodexTurns, collapseConsecutiveReasoning } from "./turnBuilder";
import type { CodexTurn } from "./types";

const LIVE = { lens_ephemeral: "live_response_segment" } as const;

function messageStreaming(turns: CodexTurn[]): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const turn of turns) {
    if (turn.kind !== "turn") continue;
    for (const item of turn.items) {
      if (item.kind === "message") out[item.item.id] = item.streaming;
    }
  }
  return out;
}

function turnsOf(rows: ChatStreamRow[], inFlight: boolean): CodexTurn[] {
  return buildCodexTurns({
    bootError: null,
    groupedStream: rows,
    hasItems: rows.length > 0,
    inFlight,
    ready: true,
  });
}

function msg(
  id: string,
  content: string,
  renderKind: ChatRenderKind | null,
  extra: Partial<ChatStreamRow & { kind: "message" }> = {},
): ChatStreamRow {
  return {
    kind: "message",
    id,
    role: "assistant",
    content,
    timestamp: 1,
    renderKind,
    ...extra,
  } as ChatStreamRow & { kind: "message" };
}

test("merges consecutive provider_reasoning rows into one chip", () => {
  const rows: ChatStreamRow[] = [
    msg("u1", "hello", "user_message", { role: "user" }),
    msg("r1", "First thought.", "provider_reasoning"),
    msg("r2", "Second thought.", "provider_reasoning"),
    msg("a1", "The answer.", "assistant_message"),
  ];
  const out = collapseConsecutiveReasoning(rows);
  assert.equal(out.length, 3);
  const merged = out[1] as { id: string; content: string; renderKind: string };
  assert.equal(merged.id, "r1"); // keeps the first row's anchor/key
  assert.equal(merged.content, "First thought.\n\nSecond thought.");
  assert.equal(merged.renderKind, "provider_reasoning");
  assert.equal((out[2] as { content: string }).content, "The answer.");
});

test("does not merge reasoning separated by a tool/answer row", () => {
  const rows: ChatStreamRow[] = [
    msg("r1", "Think A.", "provider_reasoning"),
    msg("a1", "Answer.", "assistant_message"),
    msg("r2", "Think B.", "provider_reasoning"),
  ];
  const out = collapseConsecutiveReasoning(rows);
  assert.equal(out.length, 3); // nothing merged — they are not adjacent
});

test("does not merge opaque + non-opaque reasoning together", () => {
  const rows: ChatStreamRow[] = [
    msg("r1", "Visible.", "provider_reasoning"),
    msg("r2", "Redacted.", "provider_reasoning_opaque"),
  ];
  const out = collapseConsecutiveReasoning(rows);
  assert.equal(out.length, 2);
});

test("merges a run of three reasoning rows and inherits latest metadata", () => {
  const rows: ChatStreamRow[] = [
    msg("r1", "One.", "provider_reasoning", { timestamp: 10 }),
    msg("r2", "Two.", "provider_reasoning", { timestamp: 20 }),
    msg("r3", "Three.", "provider_reasoning", {
      timestamp: 30,
      metadata: { lens_ephemeral: "live_response_segment" },
    }),
  ];
  const out = collapseConsecutiveReasoning(rows);
  assert.equal(out.length, 1);
  const merged = out[0] as {
    id: string;
    timestamp: number;
    content: string;
    metadata?: Record<string, unknown>;
  };
  assert.equal(merged.id, "r1");
  assert.equal(merged.timestamp, 10); // first row's anchor
  assert.equal(merged.content, "One.\n\nTwo.\n\nThree.");
  assert.equal(merged.metadata?.lens_ephemeral, "live_response_segment"); // latest
});

test("empty / whitespace reasoning bodies are skipped in the join", () => {
  const rows: ChatStreamRow[] = [
    msg("r1", "Only this.", "provider_reasoning"),
    msg("r2", "   ", "provider_reasoning"),
  ];
  const out = collapseConsecutiveReasoning(rows);
  assert.equal(out.length, 1);
  assert.equal((out[0] as { content: string }).content, "Only this.");
});

test("reasoning at the live tail streams (Thinking)", () => {
  const rows: ChatStreamRow[] = [
    msg("u1", "hi", "user_message", { role: "user" }),
    msg("r1", "thinking...", "provider_reasoning", { metadata: { ...LIVE } }),
  ];
  assert.equal(messageStreaming(turnsOf(rows, true))["r1"], true);
});

test("reasoning flips to done once the next row (answer) renders", () => {
  const rows: ChatStreamRow[] = [
    msg("r1", "thought", "provider_reasoning", { metadata: { ...LIVE } }),
    msg("a1", "answer so far", "assistant_message", { metadata: { ...LIVE } }),
  ];
  const streaming = messageStreaming(turnsOf(rows, true));
  assert.equal(streaming["r1"], false); // no longer the tail → "Thought"
  assert.equal(streaming["a1"], true); // the answer is now the streaming tail
});

test("nothing streams once the turn is no longer in flight", () => {
  const rows: ChatStreamRow[] = [
    msg("r1", "thought", "provider_reasoning", { metadata: { ...LIVE } }),
  ];
  assert.equal(messageStreaming(turnsOf(rows, false))["r1"], false);
});

test("merged reasoning tail still streams as one chip", () => {
  const rows: ChatStreamRow[] = [
    msg("r1", "part one", "provider_reasoning", { metadata: { ...LIVE } }),
    msg("r2", "part two", "provider_reasoning", { metadata: { ...LIVE } }),
  ];
  const streaming = messageStreaming(turnsOf(rows, true));
  // r1 + r2 collapse into one chip keyed by r1; it is the streaming tail.
  assert.equal(streaming["r1"], true);
  assert.equal("r2" in streaming, false);
});

test("attaching or detaching the tail thinking indicator keeps the turn key stable", () => {
  const userRow = msg("u1", "carry on", "user_message", { role: "user" });
  const idleTurns = turnsOf([userRow], false);
  const busyTurns = turnsOf([userRow], true);
  assert.equal(idleTurns.length, 1);
  assert.equal(busyTurns.length, 1);
  assert.equal(busyTurns[0]!.key, idleTurns[0]!.key);
  assert.equal(
    busyTurns[0]!.kind === "turn" && busyTurns[0]!.items.some((item) => item.kind === "thinking"),
    true,
  );
});

test("never emits an orphaned thinking indicator on an empty stream or after an assistant reply", () => {
  const emptyBusy = turnsOf([], true);
  assert.equal(
    emptyBusy.some((t) => t.kind === "turn" && t.items.some((item) => item.kind === "thinking")),
    false,
  );

  const assistantTail = turnsOf(
    [
      msg("u1", "check status", "user_message", { role: "user" }),
      msg("a1", "All clear.", "assistant_message", { role: "assistant" }),
    ],
    true,
  );
  assert.equal(
    assistantTail.some((t) => t.kind === "turn" && t.items.some((item) => item.kind === "thinking")),
    false,
  );
});
