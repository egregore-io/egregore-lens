import type { OverseerEvent } from "@/ports";
import { JsonValueNode } from "./jsonTree";
import { truncateDebugText, type ContextExplorerRuntime } from "./ContextExplorerSurface.helpers";

export function appendOverseerEvent(
  previous: OverseerEvent[],
  event: OverseerEvent,
): OverseerEvent[] {
  const key = overseerEventKey(event);
  const withoutExisting = previous.filter((item) => overseerEventKey(item) !== key);
  return [...withoutExisting, event].slice(-80);
}

export function overseerEventKey(event: OverseerEvent): string {
  return [
    event.session_id ?? "",
    event.task_id ?? "",
    event.trigger_id ?? "",
    event.phase ?? "",
    event.timestamp_ms ?? "",
  ].join(":");
}

export function formatOverseerLifecycleText(
  events: OverseerEvent[],
  status: ContextExplorerRuntime["overseerStatus"],
  maxChars: number,
): string {
  const lines: string[] = [];
  if (status) {
    lines.push(
      `current ${status.label}${status.detail ? ` — ${status.detail}` : ""}`,
    );
  }
  for (const event of events) {
    const parts = [
      formatOverseerTime(event.timestamp_ms),
      event.phase || "event",
      event.kind || "wake",
      event.reason ? `reason=${event.reason}` : null,
      event.branch_id ? `branch=${event.branch_id}` : null,
      event.run_id ? `run=${event.run_id}` : null,
      event.duration_ms != null ? `${event.duration_ms}ms` : null,
      event.error ? `error=${event.error}` : null,
    ].filter(Boolean);
    lines.push(parts.join(" · "));
  }
  return truncateDebugText(lines.join("\n"), maxChars);
}

export function formatOverseerTime(value: unknown): string {
  const timestamp = typeof value === "number" && Number.isFinite(value) ? value : null;
  if (timestamp == null) return "-";
  return new Date(timestamp).toLocaleTimeString();
}

export function overseerPhaseClass(phase: string): string {
  if (phase === "error") {
    return "rounded bg-destructive/15 px-1.5 py-0.5 font-mono text-[10px] text-destructive";
  }
  if (phase === "start") {
    return "rounded bg-amber-300/15 px-1.5 py-0.5 font-mono text-[10px] text-amber-200";
  }
  if (phase === "end") {
    return "rounded bg-emerald-400/15 px-1.5 py-0.5 font-mono text-[10px] text-emerald-200";
  }
  return "rounded bg-accent px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground";
}

export function extractOverseerRequests(
  snapshot: unknown,
  events: OverseerEvent[],
): unknown[] {
  const found: unknown[] = [];
  collectOverseerRequestValues(snapshot, found, 0);
  for (const event of events) {
    collectOverseerRequestValues(event.result, found, 0);
  }
  return found;
}

export function collectOverseerRequestValues(
  value: unknown,
  found: unknown[],
  depth: number,
): void {
  if (value == null || depth > 7) return;
  if (Array.isArray(value)) {
    for (const item of value) collectOverseerRequestValues(item, found, depth + 1);
    return;
  }
  if (typeof value !== "object") return;
  const record = value as Record<string, unknown>;
  for (const [key, child] of Object.entries(record)) {
    const lowered = key.toLowerCase();
    const looksLikeRequestLog =
      lowered.includes("provider_request") ||
      lowered.includes("request_log") ||
      lowered.includes("outbound_ai_request") ||
      lowered.includes("wire_request");
    if (looksLikeRequestLog) {
      if (Array.isArray(child)) found.push(...child);
      else if (child != null) found.push(child);
      continue;
    }
    collectOverseerRequestValues(child, found, depth + 1);
  }
}

export function OverseerLifecycleContent({
  events,
  status,
  snapshot,
  fallbackText,
}: {
  events: OverseerEvent[];
  status: ContextExplorerRuntime["overseerStatus"];
  snapshot: unknown;
  fallbackText: string;
}) {
  if (events.length === 0 && !status && !snapshot) {
    return (
      <pre className="min-h-0 flex-1 overflow-auto p-3 font-mono text-[11px] leading-5 text-muted-foreground">
        {fallbackText}
      </pre>
    );
  }

  return (
    <div className="min-h-0 flex-1 overflow-auto bg-background/40 p-3 text-xs">
      {status ? (
        <div className="mb-3 rounded-md border border-amber-300/30 bg-amber-300/10 px-3 py-2 text-amber-100">
          <div className="flex items-center justify-between gap-3">
            <span className="font-medium">{status.label}</span>
            <span className="font-mono text-[10px] text-amber-100/70">
              {formatOverseerTime(status.timestamp)}
            </span>
          </div>
          {status.detail ? (
            <div className="mt-1 text-[11px] text-amber-100/75">{status.detail}</div>
          ) : null}
        </div>
      ) : null}
      {events.length > 0 ? (
        <div className="space-y-2">
          {events.map((event, index) => (
            <div
              key={`${event.trigger_id ?? "overseer"}:${event.phase}:${event.timestamp_ms ?? index}:${index}`}
              className="rounded-md border border-border/70 bg-card/70 px-3 py-2"
            >
              <div className="flex items-center gap-2">
                <span className={overseerPhaseClass(event.phase)}>
                  {event.phase || "event"}
                </span>
                <span className="font-medium text-foreground">
                  {event.kind || "wake"}
                </span>
                <span className="ml-auto font-mono text-[10px] text-muted-foreground">
                  {formatOverseerTime(event.timestamp_ms)}
                </span>
              </div>
              <div className="mt-1 grid gap-1 font-mono text-[11px] text-muted-foreground">
                {event.reason ? <span>reason: {event.reason}</span> : null}
                {event.branch_id ? <span>branch: {event.branch_id}</span> : null}
                {event.run_id ? <span>run: {event.run_id}</span> : null}
                {event.trigger_id ? <span>trigger: {event.trigger_id}</span> : null}
                {event.duration_ms != null ? (
                  <span>duration: {event.duration_ms}ms</span>
                ) : null}
                {event.error ? <span className="text-destructive">{event.error}</span> : null}
              </div>
              {event.result ? (
                <details className="mt-2 rounded border border-border/60 bg-background/50">
                  <summary className="cursor-pointer px-2 py-1 text-[11px] text-muted-foreground">
                    result
                  </summary>
                  <div className="border-t border-border/60 p-2 font-mono text-[11px] leading-5">
                    <JsonValueNode
                      value={event.result}
                      depth={0}
                      root
                      expandAll={false}
                    />
                  </div>
                </details>
              ) : null}
            </div>
          ))}
        </div>
      ) : (
        <div className="text-sm text-muted-foreground">
          No lifecycle events have arrived in this Context Explorer view yet.
        </div>
      )}
    </div>
  );
}
