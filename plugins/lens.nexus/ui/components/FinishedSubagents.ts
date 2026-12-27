// Finished delegated tasks for Agent activity: the recently finished
// tasks of each parent session, from GET /api/v1/sessions/:id/subagents
// through the plugin command session_subagents. null means no session gave a
// real reading (refused, older Gateway, offline), so the page keeps its
// "not available yet" row and never draws invented tasks.
import { useEffect, useState } from "react";
import type { NexusUi } from "../runtime";

export const FINISHED_LIMIT = 20;

export type FinishedSubagent = {
  id: string;
  parentSessionId: string;
  parentAgentId?: string | null;
  parentRuntimeId?: string | null;
  label: string;
  role?: string | null;
  status: string;
  startedAt?: string | null;
  finishedAt: string;
  durationMs?: number | null;
  summary?: string | null;
};

type Reply = { available: false } | { available: true; sessionId: string; subagents: FinishedSubagent[] };

function isTask(value: unknown): value is FinishedSubagent {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.id === "string" &&
    typeof v.label === "string" &&
    typeof v.parentSessionId === "string" &&
    typeof v.status === "string" &&
    typeof v.finishedAt === "string" &&
    Number.isFinite(Date.parse(v.finishedAt))
  );
}

/** Newest first across the given sessions, at most 20; null while unavailable. */
export function useFinishedSubagents(ui: NexusUi, sessionIds: readonly string[]) {
  const [tasks, setTasks] = useState<FinishedSubagent[] | null>(null);
  const backend = ui.ctx?.backend;
  const hasBridgeRead = typeof ui.readSessionSubagents === "function";
  const key = [...new Set(sessionIds.filter(Boolean))].sort().join("\n");
  useEffect(() => {
    setTasks(null);
    const ids = key ? key.split("\n") : [];
    if (!ids.length || (!hasBridgeRead && typeof backend?.invoke !== "function")) return;
    let live = true;
    void Promise.all(
      ids.map((sessionId) =>
        Promise.resolve(
          hasBridgeRead
            ? ui.readSessionSubagents({ sessionId, limit: FINISHED_LIMIT })
            : backend!.invoke<Reply>("session_subagents", { sessionId, limit: FINISHED_LIMIT }),
        ).then(
          (reply) =>
            reply && reply.available === true && Array.isArray(reply.subagents)
              ? reply.subagents.filter(isTask)
              : null,
          () => null,
        ),
      ),
    ).then((replies) => {
      if (!live || replies.every((r) => r === null)) return;
      const seen = new Set<string>();
      const merged = replies
        .flatMap((r) => r ?? [])
        .filter((t) => {
          const k = `${t.parentSessionId}\n${t.id}`;
          if (seen.has(k)) return false;
          seen.add(k);
          return true;
        })
        .sort((a, b) => Date.parse(b.finishedAt) - Date.parse(a.finishedAt))
        .slice(0, FINISHED_LIMIT);
      setTasks(merged);
    });
    return () => {
      live = false;
    };
  }, [key, backend, hasBridgeRead, ui]);
  return tasks;
}

/** "Done", "Cancelled", "Failed": the pill on a finished task. */
export function finishedLabel(status: string): string {
  const s = status.trim().toLowerCase();
  if (s === "done" || s === "completed" || s === "complete") return "Done";
  return s ? s[0]!.toUpperCase() + s.slice(1) : "Done";
}
