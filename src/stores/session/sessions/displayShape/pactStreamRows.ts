import type { LensRuntimeContract } from "@/runtime";
import type { LensProjectionWindow } from "@/lib/types";
import type { ChatUiRow } from "./chatRowCache";

const CHAT_SURFACE = "chat";

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function chatRowsFromPactStream(
  sessionId: string,
  stream: LensProjectionWindow,
): ChatUiRow[] {
  const rows: ChatUiRow[] = [];
  (stream.rows ?? []).forEach((raw, index) => {
    if (!isRecordValue(raw)) return;
    const rowId = typeof raw.row_id === "string" ? raw.row_id : null;
    const kind = raw.kind === "message" || raw.kind === "tool_call" ? raw.kind : null;
    const payload = isRecordValue(raw.payload) ? raw.payload : null;
    if (!rowId || !kind || !payload) return;
    const seq =
      typeof raw.seq === "number" && Number.isFinite(raw.seq)
        ? raw.seq
        : index + 1;
    const createdAt =
      typeof raw.created_at_ms === "number" && Number.isFinite(raw.created_at_ms)
        ? raw.created_at_ms
        : Date.now();
    rows.push({
      key: `${sessionId}:${rowId}`,
      row_id: rowId,
      session_id:
        typeof raw.session_id === "string" && raw.session_id
          ? raw.session_id
          : sessionId,
      surface: CHAT_SURFACE,
      seq,
      kind,
      payload: payload as ChatUiRow["payload"],
      created_at_ms: createdAt,
      updated_at_ms:
        typeof raw.updated_at_ms === "number" && Number.isFinite(raw.updated_at_ms)
          ? raw.updated_at_ms
          : createdAt,
    });
  });
  return rows.sort((a, b) => a.seq - b.seq);
}

export async function loadPactStreamChatRows(
  sessionId: string,
  runtime: LensRuntimeContract,
  mode: "activity_surface" | "live_surface" | "current_surface",
  agentId: string | null = null,
  options: {
    anchorRowId?: string | null;
    anchorSeq?: number | null;
    direction?: "before" | "after" | "around";
    limit?: number;
  } = {},
): Promise<{
  rows: ChatUiRow[];
  streamWindow: LensProjectionWindow;
}> {
  const streamWindow = await runtime.sessions.getPactStream(sessionId, {
    mode,
    agent_id: agentId,
    anchor_row_id: options.anchorRowId ?? null,
    anchor_seq: options.anchorSeq ?? null,
    direction: options.direction ?? "before",
    limit: options.limit ?? 80,
  });
  return {
    rows: chatRowsFromPactStream(sessionId, streamWindow),
    streamWindow,
  };
}
