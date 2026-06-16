import type { ChatStreamRow } from "@/lib/types";
import type { ChatPort } from "@/ports";
import { buildCodexTurns } from "@/ui/features/chat/history/turnBuilder";
import type { CodexTurn } from "@/ui/features/chat/history/types";

export function chatRowsToRenderableTurns(input: {
  bootError: string | null;
  inFlight: boolean;
  ready: boolean;
  readonlyBranchView: ChatPort["readonlyBranchView"];
  rows: ChatStreamRow[];
}): CodexTurn[] {
  return buildCodexTurns({
    bootError: input.bootError,
    groupedStream: input.rows,
    hasItems: input.rows.length > 0,
    inFlight: input.inFlight,
    ready: input.ready,
    readonlyBranchView: input.readonlyBranchView,
  });
}
