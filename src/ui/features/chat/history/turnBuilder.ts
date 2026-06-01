import type { ChatStreamRow } from "@/lib/types";
import type { ChatPort, ChatRewindSnapshotMeta } from "@/ports";
import type {
  CodexTurn,
  CodexTurnItem,
} from "./types";

export function buildCodexTurns({
  bootError,
  groupedStream,
  hasItems,
  inFlight,
  ready,
  readonlyBranchView,
  streaming,
  streamingRowId,
}: {
  bootError: string | null;
  groupedStream: ChatStreamRow[];
  hasItems: boolean;
  inFlight: boolean;
  ready: boolean;
  readonlyBranchView: ChatPort["readonlyBranchView"];
  streaming: string;
  streamingRowId: string | null;
}): CodexTurn[] {
  const turns: CodexTurn[] = [];
  let turnItems: CodexTurnItem[] = [];
  let messageOrdinal = 0;

  const flush = () => {
    if (turnItems.length === 0) return;
    const first = turnItems[0]!;
    const last = turnItems[turnItems.length - 1]!;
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
  if (!bootError && !readonlyBranchView && !hasItems && !inFlight) {
    turns.push({ key: "empty", kind: "empty", booting: !ready });
  }

  for (const item of groupedStream) {
    if (item.kind === "message") {
      flush();
      messageOrdinal += 1;
      turnItems.push({
        key: item.id,
        kind: "message",
        item,
        messageOrdinal,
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

  if (streaming) {
    flush();
    turnItems.push({
      key: streamingRowId ?? "streaming-assistant",
      kind: "streaming",
      content: streaming,
    });
  }

  const lastGroupedItem = groupedStream[groupedStream.length - 1];
  const visibleRunningTool =
    lastGroupedItem?.kind === "tool_call_group" &&
    lastGroupedItem.calls.some((call) => call.status === "running");
  if (inFlight && !streaming && !visibleRunningTool) {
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
