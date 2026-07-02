import type { LensRuntimeContract } from "@/runtime";
import type { SessionEvent } from "@/lib/sessionEvents";
import {
  ASSISTANT_MESSAGE,
  AUX_LANE_TURN,
  SESSION_CREATED,
  TOOL_END,
  TOOL_ERROR,
  TOOL_OUTPUT,
  TOOL_START,
  USER_MESSAGE,
} from "@/lib/protocol";
import type { ProjectDashboardScope } from "@/ui/extensions/host";
import type { ProjectDetail } from "@/runtime/types/projects";
import type { SessionMeta } from "@/runtime/types/sessions";

const BACKFILL_SESSION_LIMIT = 8;
const BACKFILL_EVENT_LIMIT = 80;
const ACTIVITY_LIMIT = 20;

export type ProjectActivityItem = {
  id: string;
  kind: string;
  label: string;
  sessionId: string;
  timestamp: number;
  detail?: string;
};

export type ProjectActivityState = {
  items: ProjectActivityItem[];
  loading: boolean;
  showMore: () => void;
  visibleCount: number;
};

export async function loadBusActivityBackfill({
  detail,
  runtime,
  scope,
}: {
  detail: ProjectDetail | null;
  runtime: LensRuntimeContract;
  scope: ProjectDashboardScope;
}): Promise<ProjectActivityItem[]> {
  const sessions = await sessionsForActivity({ detail, runtime, scope });
  const events = await Promise.all(
    sessions.slice(0, BACKFILL_SESSION_LIMIT).map(async (session) => {
      try {
        const page = await runtime.sessions.listEvents(session.id, {
          after_seq: 0,
          limit: BACKFILL_EVENT_LIMIT,
        });
        return (page.events ?? []).map((event) =>
          activityItemFromSessionEvent(event),
        );
      } catch {
        return [];
      }
    }),
  );
  return uniqueActivityItems(events.flat())
    .sort((a, b) => b.timestamp - a.timestamp)
    .slice(0, ACTIVITY_LIMIT);
}

export function activityItemFromSessionEvent(
  event: SessionEvent,
): ProjectActivityItem {
  const payload = recordValue(event.payload);
  const message = recordValue(payload?.message);
  const content = stringValue(message?.content) ?? stringValue(payload?.content);
  const toolName =
    stringValue(payload?.tool_name) ??
    stringValue(payload?.name) ??
    stringValue(payload?.signature);
  const createdSession = sessionCreatedSummary(event.kind, payload);
  return {
    id: event.event_id || `${event.session_id}:${event.seq ?? event.timestamp_ms}`,
    kind: event.kind,
    label: createdSession?.label ?? activityLabel(event.kind, toolName),
    sessionId: event.session_id,
    timestamp: event.timestamp_ms || Date.now(),
    detail: createdSession?.detail ?? (content ? compactText(content) : undefined),
  };
}

export function activityEventMatchesScope({
  event,
  projectId,
  sessionIds,
}: {
  event: SessionEvent;
  projectId?: string | null;
  sessionIds: Set<string>;
}): boolean {
  if (!projectId) return true;
  if (sessionIds.has(event.session_id)) return true;
  const payload = recordValue(event.payload);
  return stringValue(payload?.project_id) === projectId;
}

export function mergeActivityItems(
  current: ProjectActivityItem[],
  next: ProjectActivityItem,
): ProjectActivityItem[] {
  return uniqueActivityItems([next, ...current])
    .sort((a, b) => b.timestamp - a.timestamp)
    .slice(0, ACTIVITY_LIMIT);
}

async function sessionsForActivity({
  detail,
  runtime,
  scope,
}: {
  detail: ProjectDetail | null;
  runtime: LensRuntimeContract;
  scope: ProjectDashboardScope;
}): Promise<SessionMeta[]> {
  if (scope.kind === "project") {
    return (detail?.sessions ?? [])
      .slice()
      .sort((a, b) => b.updated_at - a.updated_at);
  }
  try {
    const result = await runtime.sessions.list({ fallback: false });
    return (result.sessions ?? [])
      .filter((session) => !session.archived_at)
      .sort((a, b) => b.updated_at - a.updated_at);
  } catch {
    return [];
  }
}

function uniqueActivityItems(items: ProjectActivityItem[]): ProjectActivityItem[] {
  const seen = new Set<string>();
  const unique: ProjectActivityItem[] = [];
  for (const item of items) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    unique.push(item);
  }
  return unique;
}

function activityLabel(kind: string, toolName?: string | null): string {
  if (kind === SESSION_CREATED) return "Session created";
  if (kind === USER_MESSAGE) return "User message";
  if (kind === ASSISTANT_MESSAGE) return "Assistant response";
  if (kind === AUX_LANE_TURN) return "Auxiliary turn";
  if (kind === TOOL_START) return toolName ? `Started ${toolName}` : "Tool started";
  if (kind === TOOL_OUTPUT) return toolName ? `${toolName} output` : "Tool output";
  if (kind === TOOL_END) return toolName ? `Finished ${toolName}` : "Tool finished";
  if (kind === TOOL_ERROR) return toolName ? `${toolName} errored` : "Tool error";
  return kind.replace(/_/g, " ");
}

function sessionCreatedSummary(
  kind: string,
  payload: Record<string, unknown> | null,
): { label: string; detail?: string } | null {
  if (kind !== SESSION_CREATED) return null;
  const title =
    stringValue(payload?.title) ??
    stringValue(payload?.session_title) ??
    stringValue(payload?.profile_name) ??
    stringValue(payload?.profile_id);
  const detail = joinActivityDetails(
    stringValue(payload?.project_name) ?? stringValue(payload?.project_id),
    stringValue(payload?.profile_name) ?? stringValue(payload?.profile_id),
    modelLabel(stringValue(payload?.provider)),
  );
  return {
    label: title ? `Created ${title}` : "Session created",
    detail: detail || undefined,
  };
}

function compactText(value: string): string {
  const compact = value.replace(/\s+/g, " ").trim();
  return compact.length > 110 ? `${compact.slice(0, 107)}...` : compact;
}

function recordValue(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function modelLabel(provider: string | null): string | null {
  if (!provider) return null;
  return provider.split(":").pop() || provider;
}

function joinActivityDetails(
  ...values: Array<string | null | undefined>
): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out.join(" · ");
}
