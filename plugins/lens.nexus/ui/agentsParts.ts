import { useMemo, useSyncExternalStore } from "react";
import type { AgentRosterRowFact } from "./agentsPageModel";
import type { NexusUi } from "./runtime";

export type AgentsPart = "waiting" | "working" | "unread" | "quiet";
const NOOP = () => () => {};

/** The parts of the agents the rail offers beside their page. */
export function useAgentsParts(ui: NexusUi, rows: readonly AgentRosterRowFact[], offline: boolean) {
  const tracker = ui.unread ?? null;
  const version = useSyncExternalStore(tracker?.subscribe ?? NOOP, tracker?.getVersion ?? (() => 0), () => 0);
  const gateway = offline ? null : ui.store.getSnapshot().status?.gatewayUrl ?? null;
  return useMemo(() => {
    const unread = (row: AgentRosterRowFact) => Boolean(tracker && gateway && row.agentId && row.sessionId &&
      tracker.mark(gateway, { kind: "agent", agentId: row.agentId, sessionId: row.sessionId }));
    const of = (group: AgentRosterRowFact["stateGroup"]) => rows.filter((row) => row.stateGroup === group);
    return [
      { id: "waiting", label: "Waiting for you", rows: of("waiting"), empty: "Nobody waits for you." },
      { id: "working", label: "Working now", rows: of("working"), empty: "Nobody works now." },
      { id: "unread", label: "Something unread", rows: rows.filter(unread), empty: "You have read everything." },
      { id: "quiet", label: "Quiet", rows: of("quiet"), empty: "Nobody is quiet." },
    ] as const satisfies readonly { id: AgentsPart; label: string; rows: readonly AgentRosterRowFact[]; empty: string }[];
  }, [rows, tracker, gateway, version]);
}
