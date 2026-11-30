import type { NexusSubagent, NexusSubagentKind } from "@/runtime/nexus/contract/types";

export type { NexusSubagent, NexusSubagentKind };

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

export function parseSubagentStartedAt(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) {
      const parsed = Date.parse(trimmed);
      return Number.isFinite(parsed) ? parsed : null;
    }
  }
  return null;
}

export function normalizeNexusSubagent(raw: unknown): NexusSubagent | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const id = nonEmptyText(record.id);
  const who = nonEmptyText(record.who);
  const live = record.live;
  const startedAt = parseSubagentStartedAt(record.startedAt ?? record.started_at);
  if (!id || !who || typeof live !== "boolean" || startedAt === null) {
    return null;
  }
  const kind = nonEmptyText(record.kind);
  const task = nonEmptyText(record.task);
  const model = nonEmptyText(record.model);
  return {
    id,
    who,
    ...(kind ? { kind } : {}),
    ...(task ? { task } : {}),
    startedAt,
    ...(model ? { model } : {}),
    live,
  };
}

export function normalizeNexusSubagents(raw: unknown): NexusSubagent[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const parsed: NexusSubagent[] = [];
  for (const entry of raw) {
    const item = normalizeNexusSubagent(entry);
    if (item) parsed.push(item);
  }
  return parsed;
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

export function liveSubagentsOf(
  items: readonly (NexusSubagent | null | undefined)[] | null | undefined,
): NexusSubagent[] {
  if (!Array.isArray(items) || items.length === 0) return [];
  const byId = new Map<string, NexusSubagent>();
  for (const raw of items) {
    const normalized = normalizeNexusSubagent(raw);
    if (!normalized || !normalized.live) continue;
    if (!byId.has(normalized.id)) {
      byId.set(normalized.id, normalized);
    }
  }
  return [...byId.values()].sort(
    (left, right) => left.startedAt - right.startedAt || left.id.localeCompare(right.id),
  );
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
