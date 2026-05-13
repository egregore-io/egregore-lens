import type { ChatMessage, ChatStreamItem, ToolCallChip } from "./types";
import type { SessionUiRow } from "./sessionEvents";

const DB_NAME = "egregore-lens-chat-stream-v1";
const DB_VERSION = 1;
export const CHAT_CACHE_SCHEMA_VERSION = 1;
const STORE_ROWS = "chat_rows";
const STORE_META = "chat_meta";
const INDEX_SESSION_SEQ = "session_seq";
const CHAT_SURFACE = "chat";

export type ChatUiRowKind = "message" | "tool_call" | "tool_result";

export interface ToolResultRow {
  tool_call_id: string;
  status: ToolCallChip["status"];
  result?: unknown;
  error?: string;
  durationMs?: number | null;
  endedAtMs?: number | null;
}

export interface ChatUiRowPayload {
  message?: ChatMessage;
  tool_call?: ToolCallChip;
  tool_result?: ToolResultRow;
}

export interface ChatUiRow {
  key: string;
  row_id: string;
  session_id: string;
  surface: typeof CHAT_SURFACE;
  seq: number;
  kind: ChatUiRowKind;
  payload: ChatUiRowPayload;
  created_at_ms: number;
  updated_at_ms: number;
}

export interface HydratedChatState {
  messages: ChatMessage[];
  toolCalls: ToolCallChip[];
}

export interface ChatCacheIdentity {
  schema_version: number;
  session_id: string;
  history_id?: string | null;
  profile_id?: string | null;
  current_cycle_number?: number | null;
  row_count: number;
  message_count?: number | null;
  head_row_id: string | null;
  head_message_id: string | null;
}

let dbPromise: Promise<IDBDatabase> | null = null;

export function materializeChatRows(
  sessionId: string,
  stream: ChatStreamItem[],
): ChatUiRow[] {
  const now = Date.now();
  const rows: ChatUiRow[] = [];
  const pushRow = (
    rowId: string,
    kind: ChatUiRowKind,
    payload: ChatUiRowPayload,
  ) => {
    const seq = rows.length + 1;
    rows.push({
      key: rowKey(sessionId, rowId),
      row_id: rowId,
      session_id: sessionId,
      surface: CHAT_SURFACE,
      seq,
      kind,
      payload,
      created_at_ms: now,
      updated_at_ms: now,
    });
  };

  for (const item of stream) {
    if (item.kind === "message") {
      pushRow(`chat:message:${item.id}`, "message", {
        message: stripMessageKind(item),
      });
      continue;
    }

    pushRow(`chat:tool_call:${item.id}`, "tool_call", {
      tool_call: stripToolResult(item),
    });
    if (item.status !== "running" || item.result !== undefined || item.error) {
      pushRow(`chat:tool_result:${item.id}`, "tool_result", {
        tool_result: {
          tool_call_id: item.id,
          status: item.status,
          result: item.result,
          error: item.error,
          durationMs: item.durationMs,
          endedAtMs: item.endedAtMs,
        },
      });
    }
  }

  return rows;
}

export function chatRowsToState(rows: readonly ChatUiRow[]): HydratedChatState {
  const messages: ChatMessage[] = [];
  const toolCallsById = new Map<string, ToolCallChip>();
  for (const row of rows.slice().sort((a, b) => a.seq - b.seq)) {
    if (row.kind === "message" && row.payload.message) {
      messages.push(row.payload.message);
      continue;
    }
    if (row.kind === "tool_call" && row.payload.tool_call) {
      toolCallsById.set(row.payload.tool_call.id, row.payload.tool_call);
      continue;
    }
    if (row.kind === "tool_result" && row.payload.tool_result) {
      const result = row.payload.tool_result;
      const call = toolCallsById.get(result.tool_call_id);
      if (!call) continue;
      toolCallsById.set(result.tool_call_id, {
        ...call,
        status: result.status,
        result: result.result,
        error: result.error,
        durationMs: result.durationMs,
        endedAtMs: result.endedAtMs,
      });
    }
  }
  return { messages, toolCalls: [...toolCallsById.values()] };
}

export function sessionUiRowsToChatRows(rows: SessionUiRow[]): ChatUiRow[] {
  return rows
    .map((row) => {
      if (row.surface !== CHAT_SURFACE) return null;
      if (!isChatUiRowKind(row.kind)) return null;
      const rawPayload = row.payload as ChatUiRowPayload & { item?: unknown };
      const payload = normalizePayload(row.kind, rawPayload);
      if (!payload) return null;
      return {
        key: rowKey(row.session_id, row.row_id),
        row_id: row.row_id,
        session_id: row.session_id,
        surface: CHAT_SURFACE,
        seq: row.seq,
        kind: row.kind,
        payload,
        created_at_ms: row.created_at_ms,
        updated_at_ms: row.updated_at_ms,
      } satisfies ChatUiRow;
    })
    .filter((row): row is ChatUiRow => row !== null)
    .sort((a, b) => a.seq - b.seq);
}

export async function readChatRows(sessionId: string): Promise<ChatUiRow[]> {
  if (!canUseIndexedDb()) return [];
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_ROWS, "readonly");
    const store = tx.objectStore(STORE_ROWS);
    const index = store.index(INDEX_SESSION_SEQ);
    const request = index.getAll(
      IDBKeyRange.bound([sessionId, 0], [sessionId, Number.MAX_SAFE_INTEGER]),
    );
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      resolve((request.result as ChatUiRow[]).sort((a, b) => a.seq - b.seq));
    };
  });
}

export async function readChatCacheIdentity(
  sessionId: string,
): Promise<ChatCacheIdentity | null> {
  if (!canUseIndexedDb()) return null;
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_META, "readonly");
    const store = tx.objectStore(STORE_META);
    const request = store.get(sessionId);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const result = request.result as ChatCacheIdentity | undefined;
      resolve(result?.schema_version === CHAT_CACHE_SCHEMA_VERSION ? result : null);
    };
  });
}

export async function replaceChatRows(
  sessionId: string,
  rows: ChatUiRow[],
  identity?: ChatCacheIdentity | null,
): Promise<void> {
  if (!canUseIndexedDb()) return;
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(
      identity ? [STORE_ROWS, STORE_META] : [STORE_ROWS],
      "readwrite",
    );
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
    const store = tx.objectStore(STORE_ROWS);
    const index = store.index(INDEX_SESSION_SEQ);
    const request = index.openKeyCursor(
      IDBKeyRange.bound([sessionId, 0], [sessionId, Number.MAX_SAFE_INTEGER]),
    );
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const cursor = request.result;
      if (cursor) {
        store.delete(cursor.primaryKey);
        cursor.continue();
        return;
      }
      for (const row of rows) store.put(row);
      if (identity) tx.objectStore(STORE_META).put(identity);
    };
  });
}

export function chatRowSignature(row: ChatUiRow): string {
  return JSON.stringify({
    row_id: row.row_id,
    seq: row.seq,
    kind: row.kind,
    payload: row.payload,
  });
}

export function toSessionUiRow(row: ChatUiRow): Omit<
  SessionUiRow,
  "created_at_ms" | "updated_at_ms"
> {
  return {
    row_id: row.row_id,
    session_id: row.session_id,
    surface: row.surface,
    seq: row.seq,
    kind: row.kind,
    payload: row.payload as Record<string, unknown>,
    event_start_id: null,
    event_end_id: null,
  };
}

function normalizePayload(
  kind: ChatUiRowKind,
  payload: ChatUiRowPayload & { item?: unknown },
): ChatUiRowPayload | null {
  if (kind === "message") {
    const message = payload.message ?? payload.item;
    return isChatMessage(message) ? { message } : null;
  }
  if (kind === "tool_call") {
    const call = payload.tool_call ?? payload.item;
    return isToolCallChip(call) ? { tool_call: call } : null;
  }
  const result = payload.tool_result ?? payload.item;
  return isToolResultRow(result) ? { tool_result: result } : null;
}

function rowKey(sessionId: string, rowId: string) {
  return `${sessionId}\u0000${rowId}`;
}

function stripMessageKind(item: ChatMessage & { kind: "message" }): ChatMessage {
  const { kind: _kind, ...message } = item;
  void _kind;
  return message;
}

function stripToolResult(item: ToolCallChip): ToolCallChip {
  const {
    result: _result,
    error: _error,
    durationMs: _durationMs,
    endedAtMs: _endedAtMs,
    ...call
  } = item;
  void _result;
  void _error;
  void _durationMs;
  void _endedAtMs;
  return call;
}

function canUseIndexedDb(): boolean {
  return typeof indexedDB !== "undefined";
}

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onerror = () => reject(request.error);
    request.onupgradeneeded = () => {
      const db = request.result;
      const store = db.createObjectStore(STORE_ROWS, { keyPath: "key" });
      store.createIndex(INDEX_SESSION_SEQ, ["session_id", "seq"], {
        unique: false,
      });
      db.createObjectStore(STORE_META, { keyPath: "session_id" });
    };
    request.onsuccess = () => resolve(request.result);
  });
  return dbPromise;
}

function isChatUiRowKind(kind: string): kind is ChatUiRowKind {
  return kind === "message" || kind === "tool_call" || kind === "tool_result";
}

function isChatMessage(value: unknown): value is ChatMessage {
  if (!value || typeof value !== "object") return false;
  const raw = value as Partial<ChatMessage>;
  return (
    typeof raw.id === "string" &&
    (raw.role === "user" ||
      raw.role === "assistant" ||
      raw.role === "system" ||
      raw.role === "tool") &&
    typeof raw.content === "string" &&
    typeof raw.timestamp === "number"
  );
}

function isToolCallChip(value: unknown): value is ToolCallChip {
  if (!value || typeof value !== "object") return false;
  const raw = value as Partial<ToolCallChip>;
  return (
    raw.kind === "tool_call" &&
    typeof raw.id === "string" &&
    typeof raw.name === "string" &&
    (raw.status === "running" || raw.status === "done" || raw.status === "error")
  );
}

function isToolResultRow(value: unknown): value is ToolResultRow {
  if (!value || typeof value !== "object") return false;
  const raw = value as Partial<ToolResultRow>;
  return (
    typeof raw.tool_call_id === "string" &&
    (raw.status === "running" || raw.status === "done" || raw.status === "error")
  );
}
