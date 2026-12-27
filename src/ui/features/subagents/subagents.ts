import type { NexusSubagent, NexusSubagentKind } from "@/runtime/nexus/contract/types";
import {
  liveSubagentsOf,
  normalizeNexusSubagent,
  normalizeNexusSubagents,
  parseSubagentStartedAt,
} from "@/runtime/nexus/contract/subagents";

export type { NexusSubagent, NexusSubagentKind };
export {
  liveSubagentsOf,
  normalizeNexusSubagent,
  normalizeNexusSubagents,
  parseSubagentStartedAt,
};

export type RunningSubagentItem = NexusSubagent & {
  parentAgent?: string;
  parentAgentId?: string;
  parentSessionId?: string;
};

export type SubagentParentSource = {
  agentId?: string | null;
  sessionId?: string | null;
  parentAgent?: string | null;
  subagents?: readonly (NexusSubagent | null | undefined)[] | null;
};

function nonEmptyText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** The helpers that still work beside the agent's own turn. Null when none is known. */
export function helpersInWords(items: readonly unknown[] | undefined): string | null {
  return items?.length ? `${items.length} ${items.length === 1 ? "helper" : "helpers"} working` : null;
}

export function formatSubagentsRunningLabel(count: number): string {
  const safe = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
  return safe === 1 ? "1 subagent running" : `${safe} subagents running`;
}

export function formatSubagentElapsed(
  startedAt: number,
  nowMs: number = Date.now(),
): string {
  if (!Number.isFinite(startedAt) || !Number.isFinite(nowMs)) return "0s";
  const totalSeconds = Math.max(0, Math.floor((nowMs - startedAt) / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) {
    return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
  }
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return `${hours}h ${String(remMinutes).padStart(2, "0")}m`;
}

export function dedupeMachineSubagents(
  sources: readonly SubagentParentSource[],
): RunningSubagentItem[] {
  const byKey = new Map<string, RunningSubagentItem>();
  for (const source of sources) {
    const parentAgent = nonEmptyText(source.parentAgent);
    const parentAgentId = nonEmptyText(source.agentId);
    const parentSessionId = nonEmptyText(source.sessionId);
    const parentKey = parentAgentId ?? parentSessionId ?? parentAgent ?? "";
    for (const item of liveSubagentsOf(source.subagents)) {
      const key = `${parentKey}::${item.id}`;
      if (!byKey.has(key)) {
        byKey.set(key, {
          ...item,
          ...(parentAgent ? { parentAgent } : {}),
          ...(parentAgentId ? { parentAgentId } : {}),
          ...(parentSessionId ? { parentSessionId } : {}),
        });
      }
    }
  }
  return [...byKey.values()].sort(
    (left, right) =>
      left.startedAt - right.startedAt ||
      (left.parentAgent ?? "").localeCompare(right.parentAgent ?? "") ||
      left.id.localeCompare(right.id),
  );
}
