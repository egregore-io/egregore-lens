import type { BaseEvent } from "@ag-ui/client";
import { reportRendererFailure } from "@/lib/rendererLog";

// The lens-side typed component DTO — the TS mirror of pactree's
// `component_to_dict`. Carried out-of-band on a `lens.component` CUSTOM event
// keyed by `pact_id` (== the AG-UI component/message id). Kept in sync with the
// python side by hand, like the shared event-kind constants.
export const LENS_COMPONENT_EVENT = "lens.component";

export interface ComponentDTO {
  type: string; // discriminator → registry key
  pact_id: string; // pact node id == AG-UI component/message id
  content?: string;
  attrs?: Record<string, unknown>;
  children?: ComponentDTO[];
}

// Per-session/per-agent AG-UI channel. The main agent keeps the legacy
// `agui:<session>` channel; non-main agents stream on `agui:<session>:<agent>`.
export const aguiChannel = (
  sessionId: string,
  agentId?: string | null,
): string => {
  const normalizedAgentId =
    typeof agentId === "string" && agentId.trim() ? agentId.trim() : null;
  return normalizedAgentId
    ? `agui:${sessionId}:${normalizedAgentId}`
    : `agui:${sessionId}`;
};

// Decode the AG-UI events out of one channel frame. The python
// `ag_ui.encoder.EventEncoder` emits SSEframing — `data: <json>\n\n` per event —
// so a frame is one (occasionally several) `data:` line(s) of event JSON.
export function decodeAguiFrame(frame: string): BaseEvent[] {
  const out: BaseEvent[] = [];
  for (const line of frame.split("\n")) {
    if (!line.startsWith("data:")) continue;
    const json = line.slice(5).trim();
    if (!json) continue;
    try {
      out.push(JSON.parse(json) as BaseEvent);
    } catch (error) {
      // partial / non-JSON frame — skip (the next frame completes it)
      reportRendererFailure(
        "chat.agui.frame_decode_failed",
        "lens.runtime.agui",
        "dropped malformed AG-UI SSE JSON frame",
        { error, details: { length: json.length } },
      );
    }
  }
  return out;
}

// A run terminates on either of these AG-UI run-boundary event types.
export function isRunTerminal(event: BaseEvent): boolean {
  const type = (event as { type?: string }).type;
  return type === "RUN_FINISHED" || type === "RUN_ERROR";
}

// The global bus lane: bus_relay emits scaffold STATE_SNAPSHOT/DELTA (+ CUSTOM
// facts) here, tagged by agent_id/lane_id — separate from the per-session turn
// channel. The transport forwards STATE off it so useAgent panels stay live.
export const GLOBAL_AGUI_CHANNEL = "agui";

export function isStateEvent(event: BaseEvent): boolean {
  const type = (event as { type?: string }).type;
  return type === "STATE_SNAPSHOT" || type === "STATE_DELTA";
}

// Diagnostic logger for the whole AG-UI chat path. console.* in the renderer is
// forwarded to the terminal by electron/main.cjs, so these surface in the same
// log stream as the python bridge. Greppable prefix.
export function aguiLog(msg: string, data?: unknown): void {
  if (data !== undefined) console.info(`[lens:agui] ${msg} ${safeJson(data)}`);
  else console.info(`[lens:agui] ${msg}`);
}

export function aguiError(msg: string, error?: unknown): void {
  console.error(`[lens:agui] ${msg}${error !== undefined ? ` ${safeJson(error)}` : ""}`);
}

function safeJson(value: unknown): string {
  if (value instanceof Error) {
    return JSON.stringify({ name: value.name, message: value.message, stack: value.stack });
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
