import type { ChatMessage, ChatStreamRow } from "@/lib/types";
import type { ChatRewindSnapshotMeta } from "@/ports";
import type {
  CodexTurn,
  CodexTurnItem,
} from "./types";

const REASONING_RENDER_KINDS: ReadonlySet<string> = new Set([
  "provider_reasoning",
  "provider_reasoning_opaque",
]);

function isReasoningMessageRow(
  row: ChatStreamRow,
): row is ChatMessage & { kind: "message" } {
  return (
    row.kind === "message" &&
    row.renderKind != null &&
    REASONING_RENDER_KINDS.has(row.renderKind)
  );
}

function isLiveSegmentRow(row: ChatStreamRow): boolean {
  return (
    row.kind === "message" &&
    row.metadata?.lens_ephemeral === "live_response_segment" &&
    row.metadata?.pact_validation !== "committed"
  );
}

// Collapse a run of consecutive provider-reasoning message rows into a single
// "Thinking" chip. A turn legitimately emits several reasoning messages (the
// model thinks, calls a tool, thinks again); when they land back-to-back we
// render ONE chip whose body is the concatenated reasoning instead of a stack of
// identical "Thinking" headers. Opaque and non-opaque reasoning never merge
// (different render kinds). The merged row keeps the FIRST row's id/timestamp
// (stable anchor + key) but inherits the LATEST row's metadata so the streaming
// indicator and reasoning duration track the most recent segment.
export function collapseConsecutiveReasoning(
  rows: ChatStreamRow[],
): ChatStreamRow[] {
  const out: ChatStreamRow[] = [];
  for (const row of rows) {
    const prev = out[out.length - 1];
    if (
      isReasoningMessageRow(row) &&
      prev &&
      isReasoningMessageRow(prev) &&
      prev.renderKind === row.renderKind
    ) {
      const mergedContent = [prev.content, row.content]
        .map((value) => value.trim())
        .filter(Boolean)
        .join("\n\n");
      // Keep the projected Markdown parser-mode hint separate from native
      // PACT metadata: never rewrite pact_validation, and preserve
      // markdownSettled only when every merged reasoning row is settled.
      const bothMarkdownSettled =
        prev.metadata?.markdownSettled === true &&
        row.metadata?.markdownSettled === true;
      const mergedMetadata =
        !bothMarkdownSettled && row.metadata?.markdownSettled === true
          ? { ...row.metadata, markdownSettled: false }
          : row.metadata;
      out[out.length - 1] = {
        ...row,
        id: prev.id,
        timestamp: prev.timestamp,
        content: mergedContent,
        ...(mergedMetadata !== undefined ? { metadata: mergedMetadata } : {}),
      };
      continue;
    }
    out.push(row);
  }
  return out;
}

export function buildCodexTurns({
  bootError,
  groupedStream,
  hasItems,
  inFlight,
  ready,
}: {
  bootError: string | null;
  groupedStream: ChatStreamRow[];
  hasItems: boolean;
  inFlight: boolean;
  ready: boolean;
}): CodexTurn[] {
  const turns: CodexTurn[] = [];
  let turnItems: CodexTurnItem[] = [];
  let messageOrdinal = 0;

  const flush = () => {
    if (turnItems.length === 0) return;
    const first = turnItems[0]!;
    // Keep a turn's React key stable when the ephemeral tail "thinking"
    // indicator attaches or detaches so the user bubble isn't remounted.
    const last =
      turnItems.length > 1 && turnItems[turnItems.length - 1]!.kind === "thinking"
        ? turnItems[turnItems.length - 2]!
        : turnItems[turnItems.length - 1]!;
    turns.push({
      key: `codex-turn-${first.key}-${last.key}`,
      kind: "turn",
      items: turnItems,
    });
    turnItems = [];
  };

  if (bootError) {
    turns.push({ key: "boot-error", kind: "boot-error", error: bootError });
  }
  if (!bootError && !hasItems && !inFlight) {
    turns.push({ key: "empty", kind: "empty", booting: !ready });
  }

  const collapsedStream = collapseConsecutiveReasoning(groupedStream);
  // Only the tail row (last in the stream) is actively streaming while a turn is
  // in flight — everything above it has settled. This is what flips a reasoning
  // chip from "Thinking" to "Thought" the instant the next row appears, and keeps
  // the streaming cursor on just the row that is actually growing.
  const tailRow = collapsedStream[collapsedStream.length - 1];
  const streamingTailId =
    inFlight && tailRow && isLiveSegmentRow(tailRow) ? tailRow.id : null;

  for (const item of collapsedStream) {
    if (item.kind === "message") {
      flush();
      messageOrdinal += 1;
      turnItems.push({
        key: item.id,
        kind: "message",
        item,
        messageOrdinal,
        streaming: streamingTailId != null && item.id === streamingTailId,
      });
      continue;
    }
    if (item.kind === "tool_call_group") {
      turnItems.push({
        key: item.id,
        kind: "tool-call-group",
        item,
      });
      continue;
    }
    turnItems.push({
      key: item.id,
      kind: "auxiliary",
      item,
    });
  }

  // Live output rows are real message items now (live response segments,
  // component-id keyed) — the thinking indicator only fills the gap after a
  // user prompt or finished tool group while waiting for the next output.
  // Never emit a standalone orphaned indicator on an empty stream or below an
  // assistant message (e.g. cold boot before history or Nexus turns whose rows
  // do not carry lens_ephemeral).
  const hasLiveResponseRow = collapsedStream.some(
    (item) =>
      item.kind === "message" &&
      item.metadata?.lens_ephemeral === "live_response_segment",
  );
  const lastGroupedItem = collapsedStream[collapsedStream.length - 1];
  const visibleRunningTool =
    lastGroupedItem?.kind === "tool_call_group" &&
    lastGroupedItem.calls.some((call) => call.status === "running");
  const canAttachThinking =
    turnItems.length > 0 &&
    lastGroupedItem != null &&
    ((lastGroupedItem.kind === "message" && lastGroupedItem.role === "user") ||
      (lastGroupedItem.kind === "tool_call_group" && !visibleRunningTool));
  if (inFlight && !hasLiveResponseRow && canAttachThinking) {
    turnItems.push({ key: "thinking", kind: "thinking" });
  }
  flush();
  return turns;
}

export function nearestSnapshotForMessage(
  snapshots: ChatRewindSnapshotMeta[],
  messageOrdinal: number,
): string | number | null {
  if (snapshots.length === 0) return null;
  const sorted = snapshots
    .slice()
    .sort((a, b) => a.message_cycle - b.message_cycle || a.index - b.index);
  let candidate = sorted[0];
  for (const snapshot of sorted) {
    if (snapshot.message_cycle > messageOrdinal) break;
    candidate = snapshot;
  }
  return candidate.id || candidate.index;
}

export function cacheRowIdForTurn(turn: CodexTurn): string | null {
  if (turn.kind !== "turn") return null;
  const first = turn.items[0];
  if (!first) return null;
  if (first.kind === "message") return `chat:message:${first.item.id}`;
  if (first.kind === "auxiliary") return `chat:auxiliary:${first.item.id}`;
  if (first.kind === "tool-call-group") {
    const call = first.item.calls[0];
    return call ? `chat:tool_call:${call.id}` : null;
  }
  return null;
}

export function turnContainsSpecialBlock(turn: CodexTurn, id: string): boolean {
  if (turn.kind !== "turn") return false;
  return turn.items.some((item) => {
    if (item.kind === "auxiliary") return item.item.id === id;
    if (item.kind !== "tool-call-group") return false;
    return (
      item.item.id === id ||
      item.item.calls.some((call) => call.id === id)
    );
  });
}
