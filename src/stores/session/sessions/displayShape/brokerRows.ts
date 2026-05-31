import type { ChatMessage, ToolCallChip } from "@/lib/types";
import type { ChatUiRow } from "./chatRowCache";
import type { CommittedDisplayShape } from "./types";

const CHAT_SURFACE = "chat";

// Broker-backed committed rows: join the SQLite display skeleton (order + kind
// + node id) with PACT content hydrated for the window, producing the same
// ChatUiRow[] shape the pact-stream path yields. Content still comes from
// PACT, never from SQLite.
export function chatRowsFromBrokerShape(
  sessionId: string,
  shape: CommittedDisplayShape,
): ChatUiRow[] {
  const rows: ChatUiRow[] = [];
  shape.rows.forEach((shapeRow, index) => {
    const nodeId = shapeRow.pact_node_id;
    if (!nodeId) return;
    const content = shape.contentsByNodeId[nodeId];
    if (!isRecordValue(content)) return;
    const seq = index + 1;
    const timestamp =
      typeof content.timestamp === "number" && Number.isFinite(content.timestamp)
        ? content.timestamp
        : Date.now();
    const base = {
      key: `${sessionId}:${shapeRow.row_id}`,
      row_id: shapeRow.row_id,
      session_id: sessionId,
      surface: CHAT_SURFACE,
      seq,
      created_at_ms: timestamp,
      updated_at_ms: timestamp,
    } as const;

    if (content.type === "tool_call") {
      const toolCallId = stringValue(content.toolCallId) ??
        stringValue(content.tool_call_id) ??
        stringValue(content.id) ??
        nodeId;
      const toolCall: ToolCallChip = {
        id: toolCallId,
        kind: "tool_call",
        name: stringValue(content.name) ?? "tool",
        params: isRecordValue(content.params) ? content.params : {},
        status:
          content.status === "running" ||
          content.status === "done" ||
          content.status === "error"
            ? content.status
            : "done",
        result: content.result,
        error: typeof content.error === "string" ? content.error : undefined,
        durationMs: numberValue(content.durationMs),
        timestamp,
        anchorMessageId: stringValue(content.anchorMessageId),
        anchorMessageCount: numberValue(content.anchorMessageCount),
        sequence: numberValue(content.sequence) ?? seq,
        eventClass: stringValue(content.eventClass),
        signature: stringValue(content.signature),
        toolCallId,
        sessionId,
        taskId: stringValue(content.taskId),
        turnId: stringValue(content.turnId),
        rowSource: stringValue(content.rowSource) ?? "display_shape_broker",
        startedAtMs: numberValue(content.startedAtMs),
        endedAtMs: numberValue(content.endedAtMs),
        startEventId: stringValue(content.startEventId),
        endEventId: stringValue(content.endEventId),
      };
      rows.push({
        ...base,
        kind: "tool_call",
        payload: { tool_call: toolCall },
      });
      return;
    }

    rows.push({
      ...base,
      kind: "message",
      payload: {
        message: {
          id: nodeId,
          role: (typeof content.role === "string"
            ? content.role
            : "assistant") as ChatMessage["role"],
          content: typeof content.content === "string" ? content.content : "",
          timestamp,
          metadata: isRecordValue(content.metadata) ? content.metadata : undefined,
          auxiliarySurface:
            typeof content.auxiliarySurface === "string"
              ? content.auxiliarySurface
              : null,
          chatKind: (content.chatKind ?? null) as ChatMessage["chatKind"],
          renderKind: (content.renderKind ?? null) as ChatMessage["renderKind"],
          xmlKind: (content.xmlKind ?? null) as ChatMessage["xmlKind"],
        },
      },
    });
  });
  return rows;
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function numberValue(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}
