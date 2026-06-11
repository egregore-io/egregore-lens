import type { OverseerEvent } from "@/ports";
import { JsonValueNode } from "./jsonTree";
import { truncateDebugText, type ContextExplorerRuntime } from "./helpers";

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
    return "lens-explorer-phase-base lens-explorer-phase-error";
  }
  if (phase === "start") {
    return "lens-explorer-phase-base lens-explorer-phase-start";
  }
  if (phase === "end") {
    return "lens-explorer-phase-base lens-explorer-phase-end";
  }
  return "lens-explorer-phase-base lens-explorer-phase-default";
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
      <pre className="lens-explorer-fallback-pre">
        {fallbackText}
      </pre>
    );
  }

  return (
    <div className="lens-explorer-lifecycle-body">
      {status ? (
        <div className="lens-explorer-lifecycle-status">
          <div className="lens-explorer-lifecycle-status-row">
            <span className="lens-explorer-lifecycle-status-label">{status.label}</span>
            <span className="lens-explorer-lifecycle-status-time">
              {formatOverseerTime(status.timestamp)}
            </span>
          </div>
          {status.detail ? (
            <div className="lens-explorer-lifecycle-status-detail">{status.detail}</div>
          ) : null}
        </div>
      ) : null}
      {events.length > 0 ? (
        <div className="lens-explorer-lifecycle-events">
          {events.map((event, index) => (
            <div
              key={`${event.trigger_id ?? "overseer"}:${event.phase}:${event.timestamp_ms ?? index}:${index}`}
              className="lens-explorer-lifecycle-event"
            >
              <div className="lens-explorer-lifecycle-event-header">
                <span className={overseerPhaseClass(event.phase)}>
                  {event.phase || "event"}
                </span>
                <span className="lens-explorer-lifecycle-event-kind">
                  {event.kind || "wake"}
                </span>
                <span className="lens-explorer-lifecycle-event-time">
                  {formatOverseerTime(event.timestamp_ms)}
                </span>
              </div>
              <div className="lens-explorer-lifecycle-event-body">
                {event.reason ? <span>reason: {event.reason}</span> : null}
                {event.branch_id ? <span>branch: {event.branch_id}</span> : null}
                {event.run_id ? <span>run: {event.run_id}</span> : null}
                {event.trigger_id ? <span>trigger: {event.trigger_id}</span> : null}
                {event.duration_ms != null ? (
                  <span>duration: {event.duration_ms}ms</span>
                ) : null}
                {event.error ? <span className="lens-explorer-lifecycle-event-error">{event.error}</span> : null}
              </div>
              {event.result ? (
                <details className="lens-explorer-lifecycle-result">
                  <summary className="lens-explorer-lifecycle-result-summary">
                    result
                  </summary>
                  <div className="lens-explorer-lifecycle-result-body">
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
        <div className="lens-explorer-lifecycle-no-events">
          No lifecycle events have arrived in this Context Explorer view yet.
        </div>
      )}
    </div>
  );
}
