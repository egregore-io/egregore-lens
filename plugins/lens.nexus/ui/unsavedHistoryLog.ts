import { useEffect, useMemo } from "react";

import type { NexusConversationRow } from "./chatContract";
import { emitChatStreamLog } from "./chatStreamLog";

/** The history normally shows a finished answer well within this time. */
export const UNSAVED_ANSWER_GRACE_MS = 10_000;

export const NO_UNSAVED_ROWS: readonly NexusConversationRow[] = [];

/** Finished answers that the saved history has not confirmed. */
export function unsavedAnswers(rows: readonly NexusConversationRow[]): string {
  const ids = new Set<string>();
  for (const row of rows) {
    if (row.bridgeUnsaved !== true || row.mine || !(row.recordedTurnEnded || row.liveTurnEnded)) continue;
    ids.add(row.bridgeTurnId ?? row.key);
  }
  return [...ids].join(" ");
}

/**
 * Nobody can act on a late recording while reading a chat. It is written to the
 * log as an error, which both log settings keep, and not shown in the chat.
 */
export function useUnsavedHistoryLog(input: {
  agent: string;
  sessionId: string | undefined;
  /** Client ids of messages the agent has and the history does not show in time. */
  messages: string;
  rows: readonly NexusConversationRow[];
}): void {
  const { agent, sessionId, messages, rows } = input;
  const answers = useMemo(() => unsavedAnswers(rows), [rows]);

  useEffect(() => {
    if (!messages) return;
    emitChatStreamLog({
      event: "chat.history.message_not_saved_yet",
      level: "error",
      outcome: "fail",
      agent,
      sessionId,
      summary: "a message reached the agent and is not in the saved history yet",
      data: { clientMessageIds: messages.split(" ") },
    });
  }, [agent, messages, sessionId]);

  useEffect(() => {
    if (!answers) return;
    const timer = setTimeout(() => emitChatStreamLog({
      event: "chat.history.answer_not_saved_yet",
      level: "error",
      outcome: "fail",
      agent,
      sessionId,
      summary: "a finished answer is not in the saved history yet",
      data: { turnIds: answers.split(" ") },
    }), UNSAVED_ANSWER_GRACE_MS);
    return () => clearTimeout(timer);
  }, [agent, answers, sessionId]);
}
