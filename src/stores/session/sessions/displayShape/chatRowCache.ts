import type {
  AuxiliaryChatBubble,
  ChatMessage,
  ChatStreamRow,
  ToolCallChip,
} from "@/lib/types";
import type { SessionUiRow } from "@/lib/sessionEvents";

const DB_NAME = "egregore-lens-chat-stream-v1";
const DB_VERSION = 1;
export const CHAT_CACHE_SCHEMA_VERSION = 3;
const STORE_ROWS = "chat_rows";
const STORE_META = "chat_meta";
const INDEX_SESSION_SEQ = "session_seq";
const CHAT_SURFACE = "chat";
const CACHE_STRING_LIMIT = 200_000;
const CACHE_LIST_LIMIT = 500;
const CACHE_DEPTH_LIMIT = 16;

export type ChatUiRowKind =
  | "message"
  | "tool_call"
  | "tool_result"
  | "auxiliary_wake"
  | "auxiliary_thought"
  | "notification"
  | "scaffold_mutation";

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
  auxiliary?: AuxiliaryChatBubble;
  notification?: Record<string, unknown>;
  scaffold_mutation?: Record<string, unknown>;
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
  auxiliaryBubbles: AuxiliaryChatBubble[];
}

export interface ChatCacheIdentity {
  schema_version: number;
  session_id: string;
  history_id?: string | null;
  profile_id?: string | null;
  current_cycle_number?: number | null;
  row_count: number;
  message_count?: number | null;
  tool_count?: number | null;
  latest_event_seq?: number | null;
  head_row_id: string | null;
  head_message_id: string | null;
}

let dbPromise: Promise<IDBDatabase> | null = null;

export function materializeChatRows(
  sessionId: string,
  stream: ChatStreamRow[],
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
      if (item.metadata?.lens_ephemeral) continue;
      pushRow(`chat:message:${item.id}`, "message", {
        message: compactMessageForCache(stripMessageKind(item)),
      });
      continue;
    }
    if (item.kind === "auxiliary") {
      continue;
    }

    for (const call of item.calls) {
      pushRow(`chat:tool_call:${call.id}`, "tool_call", {
        tool_call: compactToolCallForCache(call),
      });
    }
  }

  return rows;
}

export function chatRowsToState(rows: readonly ChatUiRow[]): HydratedChatState {
  const messages: ChatMessage[] = [];
  const toolCallsById = new Map<string, ToolCallChip>();
  const auxiliaryById = new Map<string, AuxiliaryChatBubble>();
  let messageCount = 0;
  for (const row of rows.slice().sort((a, b) => a.seq - b.seq)) {
    if (row.kind === "message" && row.payload.message) {
      const message = normalizeChatMessage(
        row.payload.message,
        row.row_id,
        row.created_at_ms,
      );
      if (message && !isAuxiliaryDebugMessage(message)) {
        messages.push(message);
        messageCount += 1;
      }
      continue;
    }
    if (row.kind === "tool_call" && row.payload.tool_call) {
      toolCallsById.set(
        row.payload.tool_call.id,
        normalizeHydratedToolCall(row.payload.tool_call, row, messageCount),
      );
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
      continue;
    }
    if (
      (row.kind === "auxiliary_wake" || row.kind === "auxiliary_thought") &&
      row.payload.auxiliary
    ) {
      if (!showAuxiliaryDebugSurfaces()) continue;
      auxiliaryById.set(row.payload.auxiliary.id, row.payload.auxiliary);
    }
  }
  return {
    messages,
    toolCalls: [...toolCallsById.values()],
    auxiliaryBubbles: [...auxiliaryById.values()],
  };
}

function showAuxiliaryDebugSurfaces() {
  return (
    typeof window !== "undefined" &&
    window.localStorage.getItem("egregore.showAuxiliaryDebugSurfaces") === "true"
  );
}

function isAuxiliaryDebugMessage(message: ChatMessage) {
  if (showAuxiliaryDebugSurfaces()) return false;
  return (
    message.chatKind === "auxiliary_chat" ||
    message.renderKind === "peer_ingress" ||
    message.renderKind === "peer_thought" ||
    message.xmlKind === "introspective_thoughts"
  );
}

export function sessionUiRowsToChatRows(rows: SessionUiRow[]): ChatUiRow[] {
  return rows
    .map((row) => {
      if (row.surface !== CHAT_SURFACE) return null;
      if (!isChatUiRowKind(row.kind)) return null;
      const rawPayload = row.payload as ChatUiRowPayload & { item?: unknown };
      const payload = normalizePayload(
        row.kind,
        rawPayload,
        row.row_id,
        row.created_at_ms,
      );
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
  if (row.kind === "message" && row.payload.message) {
    const message = row.payload.message;
    return [
      row.row_id,
      row.seq,
      row.kind,
      message.id,
      message.role,
      message.timestamp,
      message.chatKind ?? "",
      message.renderKind ?? "",
      message.xmlKind ?? "",
      message.content.length,
      hashString(message.content),
    ].join("|");
  }
  if (row.kind === "tool_call" && row.payload.tool_call) {
    const call = row.payload.tool_call;
    return [
      row.row_id,
      row.seq,
      row.kind,
      call.id,
      call.name,
      call.status,
      call.timestamp,
      call.startedAtMs ?? "",
      call.endedAtMs ?? "",
      call.anchorMessageId ?? "",
      call.anchorMessageCount ?? "",
      stablePayloadDigest(call.params),
      stablePayloadDigest(call.result),
      call.error ?? "",
    ].join("|");
  }
  return [
    row.row_id,
    row.seq,
    row.kind,
    stablePayloadDigest(row.payload),
  ].join("|");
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
  fallbackMessageId?: string,
  fallbackTimestamp?: number,
): ChatUiRowPayload | null {
  if (kind === "message") {
    const message = payload.message ?? payload.item;
    const normalized = normalizeChatMessage(
      message,
      fallbackMessageId,
      fallbackTimestamp,
    );
    return normalized ? { message: normalized } : null;
  }
  if (kind === "tool_call") {
    const call = payload.tool_call ?? payload.item;
    return isToolCallChip(call) ? { tool_call: call } : null;
  }
  if (kind === "auxiliary_wake" || kind === "auxiliary_thought") {
    const auxiliary = payload.auxiliary ?? payload.item;
    return isAuxiliaryChatBubble(auxiliary) ? { auxiliary } : null;
  }
  if (kind === "notification") {
    const notification = payload.notification ?? payload.item;
    return isRecord(notification) ? { notification } : null;
  }
  if (kind === "scaffold_mutation") {
    const scaffoldMutation = payload.scaffold_mutation ?? payload.item;
    return isRecord(scaffoldMutation) ? { scaffold_mutation: scaffoldMutation } : null;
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

function compactMessageForCache(message: ChatMessage): ChatMessage {
  return {
    ...message,
    content: compactString(message.content, CACHE_STRING_LIMIT),
    metadata: compactUnknownForCache(message.metadata) as
      | Record<string, unknown>
      | undefined,
  };
}

function compactToolCallForCache(call: ToolCallChip): ToolCallChip {
  return {
    ...call,
    params: compactUnknownForCache(call.params) as Record<string, unknown>,
    result: compactUnknownForCache(call.result),
    error:
      typeof call.error === "string"
        ? compactString(call.error, CACHE_STRING_LIMIT)
        : call.error,
  };
}

function compactUnknownForCache(value: unknown, depth = 0): unknown {
  if (value == null) return value;
  if (typeof value === "string") return compactString(value, CACHE_STRING_LIMIT);
  if (typeof value !== "object") return value;
  if (depth > CACHE_DEPTH_LIMIT) {
    return { lens_truncated: true, reason: "chat_cache_depth_limit" };
  }
  if (Array.isArray(value)) {
    const out = value
      .slice(0, CACHE_LIST_LIMIT)
      .map((item) => compactUnknownForCache(item, depth + 1));
    if (value.length > CACHE_LIST_LIMIT) {
      out.push({
        lens_truncated: true,
        reason: "chat_cache_list_limit",
        remaining_items: value.length - CACHE_LIST_LIMIT,
      });
    }
    return out;
  }
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    out[key] = compactUnknownForCache(child, depth + 1);
  }
  return out;
}

function compactString(value: string, limit: number): string {
  if (value.length <= limit) return value;
  return `${value.slice(0, limit)}\n...[truncated ${value.length - limit} chars for chat UI cache]`;
}

function stablePayloadDigest(value: unknown): string {
  if (value == null) return "";
  if (typeof value === "string") return `${value.length}:${hashString(value)}`;
  try {
    const encoded = JSON.stringify(value);
    return `${encoded.length}:${hashString(encoded)}`;
  } catch {
    return String(value);
  }
}

function hashString(value: string): string {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function canUseIndexedDb(): boolean {
  return typeof indexedDB !== "undefined";
}

function normalizeHydratedToolCall(
  call: ToolCallChip,
  row: ChatUiRow,
  precedingMessageCount: number,
): ToolCallChip {
  const hasAnchor =
    typeof call.anchorMessageId === "string" ||
    (typeof call.anchorMessageCount === "number" &&
      Number.isFinite(call.anchorMessageCount));
  return {
    ...call,
    timestamp:
      typeof call.timestamp === "number" && Number.isFinite(call.timestamp)
        ? call.timestamp
        : row.created_at_ms,
    anchorMessageCount: hasAnchor
      ? call.anchorMessageCount
      : precedingMessageCount,
  };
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
  return (
    kind === "message" ||
    kind === "tool_call" ||
    kind === "tool_result" ||
    kind === "auxiliary_wake" ||
    kind === "auxiliary_thought" ||
    kind === "notification" ||
    kind === "scaffold_mutation"
  );
}

function normalizeChatMessage(
  value: unknown,
  fallbackId?: string,
  fallbackTimestamp?: number,
): ChatMessage | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Partial<ChatMessage> & {
    auxiliary_surface?: unknown;
    chat_kind?: unknown;
    render_kind?: unknown;
    text?: unknown;
    timestamp_ms?: unknown;
    created_at_ms?: unknown;
    xml_kind?: unknown;
  };
  const content =
    typeof raw.content === "string"
      ? raw.content
      : typeof raw.text === "string"
        ? raw.text
        : null;
  const timestamp =
    numberFromUnknown(raw.timestamp) ??
    numberFromUnknown(raw.timestamp_ms) ??
    numberFromUnknown(raw.created_at_ms) ??
    numberFromUnknown(fallbackTimestamp);
  const id = typeof raw.id === "string" && raw.id ? raw.id : fallbackId;
  if (
    !id ||
    !isChatMessageRole(raw.role) ||
    content === null ||
    timestamp === null
  ) {
    return null;
  }
  return {
    id,
    role: raw.role,
    content,
    timestamp,
    metadata:
      raw.metadata && typeof raw.metadata === "object" && !Array.isArray(raw.metadata)
        ? raw.metadata as Record<string, unknown>
        : undefined,
    auxiliarySurface:
      typeof raw.auxiliarySurface === "string"
        ? raw.auxiliarySurface
        : typeof raw.auxiliary_surface === "string"
          ? raw.auxiliary_surface
          : null,
    chatKind:
      isChatKind(raw.chatKind)
        ? raw.chatKind
        : isChatKind(raw.chat_kind)
          ? raw.chat_kind
          : null,
    renderKind:
      isChatRenderKind(raw.renderKind)
        ? raw.renderKind
        : isChatRenderKind(raw.render_kind)
          ? raw.render_kind
          : null,
    xmlKind:
      isChatXmlKind(raw.xmlKind)
        ? raw.xmlKind
        : isChatXmlKind(raw.xml_kind)
          ? raw.xml_kind
          : null,
  };
}

function isChatMessageRole(role: unknown): role is ChatMessage["role"] {
  return (
    role === "user" ||
    role === "assistant" ||
    role === "system" ||
    role === "tool"
  );
}

function isChatKind(value: unknown): value is NonNullable<ChatMessage["chatKind"]> {
  return (
    value === "worker_chat" ||
    value === "peer_chat" ||
    value === "auxiliary_chat"
  );
}

function isChatRenderKind(
  value: unknown,
): value is NonNullable<ChatMessage["renderKind"]> {
  return (
    value === "user_message" ||
    value === "assistant_message" ||
    value === "tool_request" ||
    value === "tool_response" ||
    value === "tool_summary" ||
    value === "worker_context_copy" ||
    value === "peer_ingress" ||
    value === "peer_thought" ||
    value === "internal_thought" ||
    value === "provider_reasoning" ||
    value === "provider_reasoning_opaque" ||
    value === "notification" ||
    value === "unknown_xml"
  );
}

function isChatXmlKind(value: unknown): value is NonNullable<ChatMessage["xmlKind"]> {
  return (
    value === "introspective_thoughts" ||
    value === "internal_thoughts" ||
    value === "notification" ||
    value === "worker_system_prompt" ||
    value === "worker_scaffolds" ||
    value === "ctx" ||
    value === "none"
  );
}

function numberFromUnknown(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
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

function isAuxiliaryChatBubble(value: unknown): value is AuxiliaryChatBubble {
  if (!value || typeof value !== "object") return false;
  const raw = value as Partial<AuxiliaryChatBubble>;
  return (
    raw.kind === "auxiliary" &&
    typeof raw.id === "string" &&
    typeof raw.name === "string" &&
    typeof raw.phase === "string" &&
    typeof raw.summary === "string" &&
    typeof raw.timestamp === "number"
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
