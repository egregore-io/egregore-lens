import type { NexusSubagent } from "./types";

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

/** Nexus lists an agent's background commands among its subagents. They are none, and it does not tell when they end. */
const BACKGROUND_COMMAND = "background_process";

/** The subagents that run now. */
export function liveSubagentsOf(
  items: readonly (NexusSubagent | null | undefined)[] | null | undefined,
): NexusSubagent[] {
  if (!Array.isArray(items) || items.length === 0) return [];
  const byId = new Map<string, NexusSubagent>();
  for (const raw of items) {
    const normalized = normalizeNexusSubagent(raw);
    if (!normalized || !normalized.live || normalized.kind === BACKGROUND_COMMAND) continue;
    if (!byId.has(normalized.id)) {
      byId.set(normalized.id, normalized);
    }
  }
  return [...byId.values()].sort(
    (left, right) => left.startedAt - right.startedAt || left.id.localeCompare(right.id),
  );
}
