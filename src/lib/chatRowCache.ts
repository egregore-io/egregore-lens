import type { ChatMessage, ChatStreamItem, ToolCallChip } from "./types";
import type { SessionUiRow } from "./sessionEvents";

const DB_NAME = "egregore-lens-ui-cache";
const DB_VERSION = 2;
const STORE_ROWS = "chat_rows";
const STORE_META = "chat_meta";
const INDEX_SESSION_SEQ = "session_seq";
const CHAT_SURFACE = "chat";

export type ChatUiRowKind = "message" | "tool_call";

export interface ChatUiRowPayload {
  message?: ChatMessage;
  tool_call?: ToolCallChip;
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
  return stream.map((item, index) => {
    const seq = index + 1;
    const rowId =
      item.kind === "message"
        ? `chat:message:${item.id}`
        : `chat:tool:${item.id}`;
    return {
      key: rowKey(sessionId, rowId),
      row_id: rowId,
      session_id: sessionId,
      surface: CHAT_SURFACE,
      seq,
      kind: item.kind,
      payload:
        item.kind === "message"
          ? { message: stripMessageKind(item) }
          : { tool_call: item },
      created_at_ms: now,
      updated_at_ms: now,
    };
  });
}

export function chatRowsToState(rows: readonly ChatUiRow[]): HydratedChatState {
  const messages: ChatMessage[] = [];
  const toolCalls: ToolCallChip[] = [];
  for (const row of rows.slice().sort((a, b) => a.seq - b.seq)) {
    if (row.kind === "message" && row.payload.message) {
      messages.push(row.payload.message);
    } else if (row.kind === "tool_call" && row.payload.tool_call) {
      toolCalls.push(row.payload.tool_call);
    }
  }
  return { messages, toolCalls };
}

export function sessionUiRowsToChatRows(rows: SessionUiRow[]): ChatUiRow[] {
  return rows
    .map((row) => {
      if (row.surface !== CHAT_SURFACE) return null;
      if (row.kind !== "message" && row.kind !== "tool_call") return null;
      const rawPayload = row.payload as ChatUiRowPayload & { item?: unknown };
      const payload: ChatUiRowPayload =
        rawPayload.message || rawPayload.tool_call
          ? rawPayload
          : row.kind === "message" && isChatMessage(rawPayload.item)
            ? { message: rawPayload.item }
            : row.kind === "tool_call" && isToolCallChip(rawPayload.item)
              ? { tool_call: rawPayload.item }
              : {};
      if (row.kind === "message" && !isChatMessage(payload.message)) return null;
      if (row.kind === "tool_call" && !isToolCallChip(payload.tool_call)) return null;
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
      resolve(result ?? null);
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
      if (identity) {
        tx.objectStore(STORE_META).put(identity);
      }
    };
  });
}

export async function writeChatCacheIdentity(
  identity: ChatCacheIdentity,
): Promise<void> {
  if (!canUseIndexedDb()) return;
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_META, "readwrite");
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
    tx.objectStore(STORE_META).put(identity);
  });
}

export async function upsertChatRows(rows: ChatUiRow[]): Promise<void> {
  if (rows.length === 0 || !canUseIndexedDb()) return;
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_ROWS, "readwrite");
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
    const store = tx.objectStore(STORE_ROWS);
    for (const row of rows) store.put(row);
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

function rowKey(sessionId: string, rowId: string) {
  return `${sessionId}\u0000${rowId}`;
}

function stripMessageKind(
  item: ChatMessage & { kind: "message" },
): ChatMessage {
  const { kind: _kind, ...message } = item;
  void _kind;
  return message;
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
      if (!db.objectStoreNames.contains(STORE_ROWS)) {
        const store = db.createObjectStore(STORE_ROWS, { keyPath: "key" });
        store.createIndex(INDEX_SESSION_SEQ, ["session_id", "seq"], {
          unique: false,
        });
      }
      if (!db.objectStoreNames.contains(STORE_META)) {
        db.createObjectStore(STORE_META, { keyPath: "session_id" });
      }
    };
    request.onsuccess = () => resolve(request.result);
  });
  return dbPromise;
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
