import type { ContextSnapshot } from "@/lib/types";

export function truncateDebugText(text: string, _maxChars: number): string {
  return text;
}

export function formatDebugValue(value: unknown, _maxChars: number): string {
  if (value == null) return "";
  let text: string;
  try {
    text = JSON.stringify(value, null, 2);
  } catch {
    text = String(value);
  }
  return text;
}

export function formatNumber(value: number): string {
  return new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 }).format(
    value,
  );
}

export function formatByteCount(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(1)} MB`;
  if (bytes >= 1_000) return `${(bytes / 1_000).toFixed(1)} KB`;
  return `${formatNumber(bytes)} B`;
}

export function buildDebugReport(input: {
  snapshot: ContextSnapshot | null;
  sessionId: string | null;
  inFlight: boolean;
  messages: number;
  toolCalls: number;
  pending: number;
  queuedAdds: number;
  queuedRemovals: number;
  activeProfile: string | null;
  windowMode: boolean;
}): string {
  return formatDebugValue(
    {
      captured_at: new Date().toISOString(),
      lens_runtime: {
        surface: input.windowMode ? "window" : "side_panel",
        session_id: input.sessionId,
        profile_id: input.activeProfile,
        in_flight: input.inFlight,
        messages: input.messages,
        tool_calls: input.toolCalls,
        queued_messages: input.pending,
        queued_context_adds: input.queuedAdds,
        queued_context_removals: input.queuedRemovals,
      },
      snapshot: input.snapshot,
    },
    100_000,
  );
}

export function shortSessionLabel(sessionId: string): string {
  return sessionId.length > 10 ? `${sessionId.slice(0, 10)}…` : sessionId;
}
