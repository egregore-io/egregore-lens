// Agent activity sparkline: message counts per hour over the last 42
// hours from GET /api/v1/agents/:agentId/activity, through the plugin command
// agent_activity_history. Bars scale to the busiest hour in the window and
// fade toward the oldest. Anything short of a real reading (refused, unknown
// agent, older Gateway, offline) keeps the caller's "not available yet" state.
import { useEffect, useState, type ReactNode } from "react";
import { cn } from "@/lib/utils";
import type { NexusUi } from "../runtime";

export const ACTIVITY_BUCKETS = 42;

export type AgentActivityPoint = { start: string; count: number };
export type AgentActivityHistory =
  | { available: false }
  | { available: true; agentId: string; bucket: string; end: string; points: AgentActivityPoint[] };

function isHistory(value: unknown): value is Extract<AgentActivityHistory, { available: true }> {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    v.available === true &&
    Array.isArray(v.points) &&
    v.points.every(
      (p) =>
        p && typeof p === "object" &&
        typeof (p as AgentActivityPoint).start === "string" &&
        Number.isFinite((p as AgentActivityPoint).count) &&
        (p as AgentActivityPoint).count >= 0,
    )
  );
}

/** Reads the last 42 hourly buckets for one agent; null until a real reading arrives. */
export function useAgentActivity(ui: NexusUi, agentId: string | null | undefined) {
  const [points, setPoints] = useState<AgentActivityPoint[] | null>(null);
  const backend = ui.ctx?.backend;
  useEffect(() => {
    setPoints(null);
    if (!agentId) return;
    if (typeof ui.readAgentActivityHistory !== "function" && typeof backend?.invoke !== "function") {
      return;
    }
    let live = true;
    const req =
      typeof ui.readAgentActivityHistory === "function"
        ? ui.readAgentActivityHistory({
            agentId,
            buckets: ACTIVITY_BUCKETS,
            bucket: "1h",
          })
        : backend!.invoke<AgentActivityHistory>("agent_activity_history", {
            agentId,
            buckets: ACTIVITY_BUCKETS,
            bucket: "1h",
          });
    Promise.resolve(req).then(
      (result) => {
        if (live && isHistory(result) && result.points.length) setPoints(result.points);
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [agentId, backend, ui]);
  return points;
}

/** 42 bars scaled to the busiest bucket; a quiet window draws flat stubs. */
export function ActivityBars({
  points,
  className,
  testId,
}: {
  points: readonly AgentActivityPoint[];
  className?: string;
  testId?: string;
}) {
  const max = points.reduce((m, p) => Math.max(m, p.count), 0);
  const total = points.reduce((sum, p) => sum + p.count, 0);
  const last = Math.max(1, points.length - 1);
  return (
    <div
      className={cn("nx-activity-bars", className)}
      role="img"
      aria-label={`${total} ${total === 1 ? "message" : "messages"} in the last ${points.length} hours`}
      data-testid={testId}
    >
      {points.map((point, i) => (
        <i
          key={point.start}
          data-count={point.count}
          style={{
            height: max ? `${(point.count / max) * 100}%` : "0%",
            opacity: (0.2 + (0.7 * i) / last).toFixed(2),
          }}
        />
      ))}
    </div>
  );
}

/** The bars for one agent, or `fallback` while there is no real reading. */
export function AgentActivity({
  ui,
  agentId,
  fallback,
  className,
  testId,
}: {
  ui: NexusUi;
  agentId: string | null | undefined;
  fallback: ReactNode;
  className?: string;
  testId?: string;
}) {
  const points = useAgentActivity(ui, agentId);
  return points ? <ActivityBars points={points} className={className} testId={testId} /> : <>{fallback}</>;
}
