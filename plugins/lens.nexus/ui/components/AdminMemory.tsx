// Memory in use and restart history (T-1526) from GET /api/v1/admin/memory,
// through the plugin command admin_memory_usage. The route needs admin, so a
// paired device, an older Gateway or an offline one reads as null and the
// pages keep their "not available yet" state. Readings are never invented.
import { useEffect, useState } from "react";
import { cn } from "@/lib/utils";
import type { NexusUi } from "../runtime";

export type MemoryPoint = { at: string; bytes: number };
export type AgentMemoryReading = {
  agentId: string;
  name: string;
  state: string;
  currentBytes: number | null;
  peakBytes: number | null;
  limitBytes: number | null;
};
export type RestartRecord = {
  agentId: string;
  at: string;
  trigger: string | null;
  reason: string | null;
  actor: string | null;
};
export type AdminMemory = {
  available: true;
  machine: { currentBytes: number; peakBytes: number; limitBytes: number | null; history: MemoryPoint[] };
  agents: AgentMemoryReading[];
  restarts: RestartRecord[];
};

function isMemory(value: unknown): value is AdminMemory {
  if (!value || typeof value !== "object") return false;
  const v = value as Partial<AdminMemory>;
  return (
    v.available === true &&
    !!v.machine &&
    Number.isFinite(v.machine.currentBytes) &&
    Array.isArray(v.machine.history) &&
    Array.isArray(v.agents) &&
    Array.isArray(v.restarts)
  );
}

/** Today's readings for the machine, or one agent when `agentId` is given. */
export function useAdminMemory(ui: NexusUi, agentId?: string | null, enabled = true) {
  const [memory, setMemory] = useState<AdminMemory | null>(null);
  const backend = ui.ctx?.backend;
  useEffect(() => {
    if (!enabled || typeof backend?.invoke !== "function") return;
    let live = true;
    Promise.resolve(
      backend.invoke<unknown>("admin_memory_usage", {
        windowHours: 24,
        ...(agentId ? { agentId } : {}),
      }),
    ).then(
      (result) => {
        if (live) setMemory(isMemory(result) ? result : null);
      },
      () => {
        if (live) setMemory(null);
      },
    );
    return () => {
      live = false;
    };
  }, [agentId, backend, enabled]);
  return memory;
}

const GB = 1024 ** 3;
const MB = 1024 ** 2;

/** 2.8 GB, 6 GB, 420 MB. */
export function bytesLabel(bytes: number | null | undefined): string | null {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return null;
  if (bytes < 0.1 * GB) return `${Math.round(bytes / MB)} MB`;
  return `${(bytes / GB).toFixed(1).replace(/\.0$/, "")} GB`;
}

/** The agent's reading from a machine-wide or per-agent answer. */
export function readingFor(memory: AdminMemory | null, agentId: string | null | undefined) {
  return agentId ? (memory?.agents.find((a) => a.agentId === agentId) ?? null) : null;
}

/** "Started by Owner", "Restarted after update", "Restarted at its memory limit". */
export function restartText(r: RestartRecord): string {
  if (r.reason === "user") return r.actor ? `Restarted by ${r.actor}` : "Restarted by hand";
  if (r.reason === "update") return "Restarted after update";
  if (r.reason === "memory_limit") return "Restarted at its memory limit";
  if (r.reason === "crash") return "Restarted after it stopped";
  if (r.reason === "scheduled") return "Scheduled restart";
  return r.trigger === "automatic" ? "Restarted automatically" : "Restarted";
}

/** "Today · 09:18", "Yesterday · 16:10", "Mon 14 Dec · 08:02". */
export function restartWhen(at: string, now = Date.now()): string {
  const d = new Date(at);
  const time = d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hour12: false });
  const day = new Date(now);
  day.setHours(0, 0, 0, 0);
  const start = new Date(d);
  start.setHours(0, 0, 0, 0);
  const diff = Math.round((day.getTime() - start.getTime()) / 86_400_000);
  const label =
    diff === 0
      ? "Today"
      : diff === 1
        ? "Yesterday"
        : d.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" });
  return `${label} · ${time}`;
}

/** At most `count` bars; each is the highest reading in its slice of the day. */
export function memoryBars(history: readonly MemoryPoint[], count = 46): number[] {
  if (!history.length) return [];
  const size = Math.max(1, Math.ceil(history.length / count));
  const bars: number[] = [];
  for (let i = 0; i < history.length; i += size)
    bars.push(Math.max(...history.slice(i, i + size).map((p) => p.bytes)));
  return bars;
}

export function MemoryBars({
  history,
  className,
  testId,
}: {
  history: readonly MemoryPoint[];
  className?: string;
  testId?: string;
}) {
  const bars = memoryBars(history);
  const max = Math.max(0, ...bars);
  const last = Math.max(1, bars.length - 1);
  return (
    <div
      className={cn("nx-activity-bars nx-mem-bars", className)}
      role="img"
      aria-label={`Memory in use today, highest ${bytesLabel(max) ?? "0 MB"}`}
      data-testid={testId}
    >
      {bars.map((bytes, i) => (
        <i
          key={i}
          style={{
            height: max ? `${(bytes / max) * 100}%` : "0%",
            opacity: (0.6 + (0.4 * i) / last).toFixed(2),
          }}
        />
      ))}
    </div>
  );
}
