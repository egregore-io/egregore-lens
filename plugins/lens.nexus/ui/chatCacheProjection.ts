/**
 * Pure, zero-JSON paint-only projection, reconciliation, and bounded byte
 * estimation for Lens's local chat cache.
 *
 * Design invariants:
 * - Cache stores ONLY what is needed to paint the visible chat: ids, order
 *   keys, display text, and concise one-line tool summaries.
 * - Full tool arguments and full tool results are NEVER cached; tool details
 *   load on demand from saved transcript history when expanded.
 * - ZERO `JSON.parse` / `JSON.stringify` calls in this module so bounded
 *   projection never blocks the renderer main thread; exact JSON parsing and
 *   serialization live strictly inside `chatPipeline.worker.ts`.
 */

import type { NexusConversationRow } from "./chatContract";
import type { NexusObserveToolCall } from "./runtime";
import { stepOutcome } from "./commentStep";
import {
  sameRowOrder,
} from "./deliveryStatus";
import {
  orderConversationRows,
} from "./conversationOrder";

export const LOCAL_CHAT_CACHE_LIMIT = 50;
export const LOCAL_CHAT_CACHE_MAX_CONVERSATIONS = 64;
export const LOCAL_CHAT_CACHE_MAX_CONVERSATION_BYTES = 512 * 1024;
export const LOCAL_CHAT_CACHE_MAX_TOTAL_BYTES = 4 * 1024 * 1024;
export const LOCAL_CHAT_CACHE_MAX_BODY_CHARS = 32 * 1024;
export const LOCAL_CHAT_CACHE_MAX_TOOL_SUMMARY_CHARS = 200;

const SALIENT_TOOL_ARG_KEYS = [
  "command",
  "cmd",
  "path",
  "file_path",
  "query",
  "operation",
  "action",
  "pattern",
  "url",
  "description",
] as const;

const FAST_ARG_PREFIX_SCAN_LIMIT = 4096;
const MAX_COMPACT_ARGS_CHARS = 6 * 1024;

/** Collapse newlines/whitespace into one compact display line. */
function collapseOneLine(raw: string, maxChars = LOCAL_CHAT_CACHE_MAX_TOOL_SUMMARY_CHARS): string {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (!collapsed) return "";
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxChars - 1))}…`;
}

/** RFC 8259 string escaping without invoking `JSON.stringify`. */
function escapeJsonString(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    const ch = value.charCodeAt(i);
    if (ch === 0x22) out += "\\\"";
    else if (ch === 0x5c) out += "\\\\";
    else if (ch === 0x08) out += "\\b";
    else if (ch === 0x0c) out += "\\f";
    else if (ch === 0x0a) out += "\\n";
    else if (ch === 0x0d) out += "\\r";
    else if (ch === 0x09) out += "\\t";
    else if (ch < 0x20) out += `\\u${ch.toString(16).padStart(4, "0")}`;
    else out += value[i]!;
  }
  return out;
}

/** Unescape common JSON string escapes extracted by bounded prefix scan. */
function unescapeExtractedJsonSnippet(raw: string): string {
  return raw
    .replace(/\\\\"/g, "\"")
    .replace(/\\"/g, "\"")
    .replace(/\\n/g, " ")
    .replace(/\\r/g, " ")
    .replace(/\\t/g, " ")
    .replace(/\\\\/g, "\\");
}

/**
 * Extract one salient one-line key/value summary from a tool call using only
 * a bounded 4 KiB prefix scan — NEVER calling `JSON.parse` on arbitrary tool
 * payloads.
 */
export function extractOneLineToolSummary(
  tool: Pick<NexusObserveToolCall, "name" | "args" | "summary">,
): { key: string | null; text: string } {
  if (typeof tool.summary === "string" && tool.summary.trim()) {
    return { key: "command", text: collapseOneLine(tool.summary) };
  }
  const rawArgs = typeof tool.args === "string" ? tool.args.trim() : "";
  if (rawArgs) {
    const prefix = rawArgs.slice(0, FAST_ARG_PREFIX_SCAN_LIMIT);
    for (const key of SALIENT_TOOL_ARG_KEYS) {
      // Matches both single-encoded `"command":"..."` and double-encoded `\"command\":\"...\"`.
      const re = new RegExp(`\\\\?"${key}\\\\?"\\s*:\\s*\\\\?"((?:\\\\.|[^"\\\\]){1,400})\\\\?"`);
      const match = prefix.match(re);
      if (match && match[1]) {
        const cleaned = unescapeExtractedJsonSnippet(match[1]);
        const oneLine = collapseOneLine(cleaned);
        if (oneLine) {
          const normalizedKey = key === "file_path" ? "path" : key === "cmd" ? "command" : key;
          return { key: normalizedKey, text: oneLine };
        }
      }
    }
    if (!prefix.startsWith("{") && !prefix.startsWith("[") && !prefix.startsWith("\"{\\\"")) {
      const stripped = prefix.replace(/^"+|"+$/g, "");
      const oneLine = collapseOneLine(unescapeExtractedJsonSnippet(stripped));
      if (oneLine) return { key: null, text: oneLine };
    }
  }
  const name = typeof tool.name === "string" ? collapseOneLine(tool.name) : "";
  return { key: null, text: name };
}

/** The lines of one string in raw JSON, still escaped. Reads on from the quote, once. */
function escapedLines(raw: string, key: string): string[] | null {
  const opening = new RegExp(`"${key}"\\s*:\\s*"`).exec(raw);
  if (!opening) return null;
  const lines: string[] = [];
  let from = opening.index + opening[0].length;
  for (let i = from; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === '"') return [...lines, raw.slice(from, i)];
    if (ch !== "\\") continue;
    if (raw[i + 1] === "n") {
      lines.push(raw.slice(from, i));
      from = i + 2;
    }
    i += 1;
  }
  return null;
}

const CHANGE_KEYS = [["old_string", "new_string"], ["old_text", "new_text"], ["oldText", "newText"]] as const;
const PATCH_KEYS = ["patch", "diff", "input"] as const;
const PATCHED_FILE = /^(?:\*\*\* (?:Add|Update|Delete) File: |\+\+\+ )/;

/** How many lines a change added and took away, and which files a patch names: what one sees of it. */
function changeForCache(args: string): string[] {
  let added = 0;
  let removed = 0;
  let files: string[] = [];
  for (const [was, is] of CHANGE_KEYS) {
    const after = escapedLines(args, is);
    if (!after) continue;
    const before = escapedLines(args, was) ?? [];
    if (before.length === 1 && !before[0]) before.pop();
    if (after.length === 1 && !after[0]) after.pop();
    let start = 0;
    while (start < before.length && start < after.length && before[start] === after[start]) start += 1;
    let end = 0;
    while (end < before.length - start && end < after.length - start && before.at(-1 - end) === after.at(-1 - end)) end += 1;
    [added, removed] = [after.length - start - end, before.length - start - end];
    break;
  }
  if (!added && !removed) {
    for (const key of PATCH_KEYS) {
      const lines = escapedLines(args, key);
      if (!lines?.some((line) => PATCHED_FILE.test(line))) continue;
      files = lines.filter((line) => PATCHED_FILE.test(line)).slice(0, 20).map((line) => line.slice(0, LOCAL_CHAT_CACHE_MAX_TOOL_SUMMARY_CHARS));
      added = lines.filter((line) => /^\+(?!\+\+ )/.test(line)).length;
      removed = lines.filter((line) => /^-(?!-- )/.test(line)).length;
      break;
    }
  }
  return [
    ...(added || removed ? [`"lines_added":${added}`, `"lines_removed":${removed}`] : []),
    ...(files.length ? [`"patch":"${files.join("\\n")}"`] : []),
  ];
}

/** Project a tool call down to paint-only fields (never full args or results). */
export function projectToolForLocalCache(tool: NexusObserveToolCall): NexusObserveToolCall {
  const id = String(tool.id ?? "");
  const name = String(tool.name ?? "");
  const status = String(tool.status ?? "");
  // What was proven stays proven when its result is gone.
  const accepted = stepOutcome(tool) === "sent" ? { accepted: true } : {};
  // What was projected already says all it can. Read again, its summary would pass for a command.
  if (tool.detailsOmitted && tool.args && tool.args.length <= MAX_COMPACT_ARGS_CHARS) {
    return { id, name, status, args: tool.args, result: "", ...(tool.summary ? { summary: collapseOneLine(tool.summary) } : {}), detailsOmitted: true, ...accepted };
  }
  const { key, text } = extractOneLineToolSummary(tool);
  const parts = [
    ...(key && text ? [`"${escapeJsonString(key)}":"${escapeJsonString(text)}"`] : []),
    ...(typeof tool.args === "string" && !tool.summary ? changeForCache(tool.args) : []),
  ];
  const compactArgs = parts.length ? `{${parts.join(",")}}` : "";
  return {
    id,
    name,
    status,
    args: compactArgs,
    result: "",
    ...(text ? { summary: text } : {}),
    detailsOmitted: true,
    ...accepted,
  };
}

/** Stable message identifier used for deduplication and reconciliation. */
export function stableRowMessageId(row: NexusConversationRow): string {
  const messageId = typeof row.messageId === "string" ? row.messageId.trim() : "";
  if (messageId) return `mid:${messageId}`;
  const occId = typeof row.occurrenceId === "string" ? row.occurrenceId.trim() : "";
  if (occId) return `occ:${occId}`;
  const nativeId = typeof row.nativeMessageId === "string" ? row.nativeMessageId.trim() : "";
  if (nativeId) return `nid:${nativeId}`;
  const key = typeof row.key === "string" ? row.key.trim() : "";
  if (key) return `key:${key}`;
  return `ts:${row.when}:${row.author}:${row.body}`;
}

/** Fast conservative byte estimate for one paint-only cached row (zero `JSON.stringify`). */
export function estimateRowByteSize(row: NexusConversationRow): number {
  let bytes = 160;
  bytes += row.key.length + row.author.length + row.body.length;
  if (row.summary) bytes += row.summary.length + 12;
  if (row.messageId) bytes += row.messageId.length + 16;
  if (row.clientMessageId) bytes += row.clientMessageId.length + 20;
  if (row.occurrenceId) bytes += row.occurrenceId.length + 18;
  if (row.nativeMessageId) bytes += row.nativeMessageId.length + 20;
  if (row.nativeTurnId) bytes += row.nativeTurnId.length + 18;
  if (row.sessionId) bytes += row.sessionId.length + 14;
  if (row.tool) {
    bytes +=
      96 +
      row.tool.id.length +
      row.tool.name.length +
      row.tool.status.length +
      row.tool.args.length +
      row.tool.result.length +
      (row.tool.summary?.length ?? 0);
  }
  if (row.order) bytes += 96;
  if (row.pactOrder) bytes += 96;
  return bytes;
}

/** Fast conservative byte estimate for a bounded list of paint-only rows. */
export function estimateRowsByteSize(rows: readonly NexusConversationRow[]): number {
  let total = 2;
  for (let i = 0; i < rows.length; i += 1) {
    total += estimateRowByteSize(rows[i]!) + (i > 0 ? 1 : 0);
  }
  return total;
}

function sameCachedRow(a: NexusConversationRow, b: NexusConversationRow): boolean {
  if (a === b) return true;
  if (
    a.key !== b.key ||
    a.author !== b.author ||
    a.authorKind !== b.authorKind ||
    a.sessionId !== b.sessionId ||
    a.mine !== b.mine ||
    a.turnOrigin !== b.turnOrigin ||
    a.wakeupSource !== b.wakeupSource ||
    a.isMeta !== b.isMeta ||
    a.body !== b.body ||
    a.when !== b.when ||
    (a.summary ?? null) !== (b.summary ?? null) ||
    (a.messageId ?? null) !== (b.messageId ?? null) ||
    (a.occurrenceId ?? null) !== (b.occurrenceId ?? null) ||
    (a.nativeMessageId ?? null) !== (b.nativeMessageId ?? null) ||
    (a.nativeTurnId ?? null) !== (b.nativeTurnId ?? null) ||
    (a.clientMessageId ?? null) !== (b.clientMessageId ?? null) ||
    (a.stepNumber ?? null) !== (b.stepNumber ?? null) ||
    (a.stepId ?? null) !== (b.stepId ?? null) ||
    (a.turnId ?? null) !== (b.turnId ?? null) ||
    (a.helperId ?? null) !== (b.helperId ?? null) ||
    (a.parentTurnId ?? null) !== (b.parentTurnId ?? null) ||
    (a.bridgeHelperId ?? null) !== (b.bridgeHelperId ?? null) ||
    (a.bridgeStepId ?? null) !== (b.bridgeStepId ?? null) ||
    (a.bridgePieceSeq ?? null) !== (b.bridgePieceSeq ?? null) ||
    (a.rowSource ?? null) !== (b.rowSource ?? null) ||
    (a.channel ?? null) !== (b.channel ?? null) ||
    Boolean(a.recordedTurnEnded) !== Boolean(b.recordedTurnEnded) ||
    (a.deliveryStatus ?? null) !== (b.deliveryStatus ?? null) ||
    (a.deliveryReason ?? null) !== (b.deliveryReason ?? null) ||
    (a.outgoingStatus ?? null) !== (b.outgoingStatus ?? null) ||
    (a.outgoingReason ?? null) !== (b.outgoingReason ?? null) ||
    (a.outgoingRecipient ?? null) !== (b.outgoingRecipient ?? null) ||
    Boolean(a.systemLine) !== Boolean(b.systemLine) ||
    !sameRowOrder(a.order, b.order) ||
    !sameRowOrder(a.pactOrder, b.pactOrder)
  ) {
    return false;
  }
  if (Boolean(a.tool) !== Boolean(b.tool)) return false;
  if (a.tool && b.tool) {
    if (
      a.tool.id !== b.tool.id ||
      a.tool.name !== b.tool.name ||
      a.tool.status !== b.tool.status ||
      a.tool.args !== b.tool.args ||
      a.tool.result !== b.tool.result ||
      (a.tool.summary ?? null) !== (b.tool.summary ?? null) ||
      Boolean(a.tool.detailsOmitted) !== Boolean(b.tool.detailsOmitted) ||
      Boolean(a.tool.accepted) !== Boolean(b.tool.accepted)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Reconcile cached conversation rows with authoritative live Gateway rows by
 * stable message id:
 * - Zero duplicates
 * - Preserves authoritative Gateway order (no reordering)
 * - Applies edits/corrections from live rows
 * - Removes messages deleted upstream (when mode === "replace")
 * - Reuses unchanged row object identities to prevent unnecessary redraws
 */
export function reconcileCachedConversationRows(
  cached: readonly NexusConversationRow[],
  live: readonly NexusConversationRow[],
  options: { mode?: "replace" | "append"; limit?: number } = {},
): readonly NexusConversationRow[] {
  const mode = options.mode ?? "replace";
  const byIdCached = new Map<string, NexusConversationRow>();
  for (const row of cached) {
    const id = stableRowMessageId(row);
    if (!byIdCached.has(id)) byIdCached.set(id, row);
  }

  const liveDeduped: NexusConversationRow[] = [];
  const liveIndex = new Map<string, number>();
  for (const row of live) {
    const id = stableRowMessageId(row);
    const prevIdx = liveIndex.get(id);
    if (prevIdx === undefined) {
      liveIndex.set(id, liveDeduped.length);
      liveDeduped.push(row);
    } else {
      liveDeduped[prevIdx] = row;
    }
  }

  let reconciled: NexusConversationRow[];
  if (mode === "replace") {
    reconciled = liveDeduped.map((row) => {
      const existing = byIdCached.get(stableRowMessageId(row));
      return existing && sameCachedRow(existing, row) ? existing : row;
    });
  } else {
    const merged: NexusConversationRow[] = [];
    const mergedIndex = new Map<string, number>();
    for (const row of cached) {
      const id = stableRowMessageId(row);
      if (mergedIndex.has(id)) continue;
      mergedIndex.set(id, merged.length);
      merged.push(row);
    }
    for (const row of liveDeduped) {
      const id = stableRowMessageId(row);
      const idx = mergedIndex.get(id);
      if (idx === undefined) {
        mergedIndex.set(id, merged.length);
        merged.push(row);
      } else {
        merged[idx] = sameCachedRow(merged[idx]!, row) ? merged[idx]! : row;
      }
    }
    reconciled = merged;
  }

  reconciled = orderConversationRows(reconciled);

  if (options.limit !== undefined && options.limit > 0 && reconciled.length > options.limit) {
    reconciled = reconciled.slice(-options.limit);
  }
  if (
    reconciled.length === cached.length &&
    reconciled.every((row, index) => row === cached[index])
  ) {
    return cached;
  }
  return reconciled;
}

/**
 * Project one row down to paint-only fields safe for local cache storage:
 * ids, order keys, bounded display text, and one-line tool summaries (NEVER
 * full tool arguments or results).
 */
export function sanitizeRowForLocalCache(row: NexusConversationRow): NexusConversationRow | null {
  if (!row || typeof row !== "object") return null;
  if (row.deliveryStatus || row.outgoingStatus || row.evidence) return null;
  if (typeof row.key !== "string" || !row.key.trim()) return null;
  if (row.key.startsWith("bridge:snapshot:open-turns-truncated:") ||
      (row.key.startsWith("bridge:turn:") && row.key.endsWith(":truncated"))) return null;
  if (typeof row.author !== "string" || typeof row.body !== "string") return null;
  const boundedBody =
    row.body.length > LOCAL_CHAT_CACHE_MAX_BODY_CHARS
      ? `${row.body.slice(0, LOCAL_CHAT_CACHE_MAX_BODY_CHARS - 1)}…`
      : row.body;
  return {
    key: row.key,
    rowSource: row.rowSource ?? "cache",
    ...(row.order ? { order: row.order } : {}),
    ...(row.pactOrder ? { pactOrder: row.pactOrder } : {}),
    author: row.author,
    authorKind: typeof row.authorKind === "string" ? row.authorKind : (row.mine ? "human" : "agent"),
    sessionId: typeof row.sessionId === "string" ? row.sessionId : null,
    mine: Boolean(row.mine),
    body: boundedBody,
    when: Number.isFinite(row.when) ? row.when : 0,
    ...(typeof row.summary === "string" ? { summary: row.summary } : {}),
    ...(typeof row.messageId === "string" && row.messageId.trim() ? { messageId: row.messageId.trim() } : {}),
    ...(row.turnOrigin ? { turnOrigin: row.turnOrigin } : {}),
    ...(row.wakeupSource ? { wakeupSource: row.wakeupSource } : {}),
    ...(row.isMeta ? { isMeta: true } : {}),
    ...(typeof row.clientMessageId === "string" && row.clientMessageId.trim()
      ? { clientMessageId: row.clientMessageId.trim() }
      : {}),
    ...(typeof row.occurrenceId === "string" && row.occurrenceId.trim()
      ? { occurrenceId: row.occurrenceId.trim() }
      : {}),
    ...(typeof row.nativeMessageId === "string" && row.nativeMessageId.trim()
      ? { nativeMessageId: row.nativeMessageId.trim() }
      : {}),
    ...(typeof row.nativeTurnId === "string" && row.nativeTurnId.trim()
      ? { nativeTurnId: row.nativeTurnId.trim() }
      : {}),
    ...(typeof row.stepNumber === "number" && Number.isFinite(row.stepNumber)
      ? { stepNumber: row.stepNumber }
      : row.stepNumber === null
        ? { stepNumber: null }
        : {}),
    ...(typeof row.stepId === "string" && row.stepId.trim()
      ? { stepId: row.stepId.trim() }
      : {}),
    ...(typeof row.turnId === "string" && row.turnId.trim()
      ? { turnId: row.turnId.trim() }
      : {}),
    ...(typeof row.helperId === "string" && row.helperId.trim()
      ? { helperId: row.helperId.trim() }
      : {}),
    ...(typeof row.parentTurnId === "string" && row.parentTurnId.trim()
      ? { parentTurnId: row.parentTurnId.trim() }
      : {}),
    ...(typeof row.bridgeHelperId === "string" && row.bridgeHelperId.trim()
      ? { bridgeHelperId: row.bridgeHelperId.trim() }
      : {}),
    ...(typeof row.bridgeStepId === "string" && row.bridgeStepId.trim()
      ? { bridgeStepId: row.bridgeStepId.trim() }
      : {}),
    ...(typeof row.bridgePieceSeq === "number" && Number.isFinite(row.bridgePieceSeq)
      ? { bridgePieceSeq: row.bridgePieceSeq }
      : {}),
    ...(row.channel === "reasoning" || row.channel === "command" ? { channel: row.channel } : {}),
    ...(row.tool && typeof row.tool === "object"
      ? { tool: projectToolForLocalCache(row.tool) }
      : {}),
    ...(row.slashCommand ? { slashCommand: row.slashCommand } : {}),
    ...(row.markdownSettled === true ? { markdownSettled: true } : {}),
    // Where a turn ended: without it an answer could be drawn as words on the way.
    ...(row.recordedTurnEnded || row.liveTurnEnded ? { recordedTurnEnded: true } : {}),
  };
}

/**
 * Bounded, zero-JSON newest-to-oldest paint-only projection and byte budgeting.
 * Scans at most the newest `limit * 2` rows so work is strictly O(limit) even
 * when passed a long transcript, with ZERO `JSON.stringify` calls.
 */
export function trimRowsForLocalCache(
  rows: readonly NexusConversationRow[],
  options: { limit?: number; maxBytes?: number } = {},
): { rows: NexusConversationRow[]; bytes: number } {
  const limit = Math.max(1, options.limit ?? LOCAL_CHAT_CACHE_LIMIT);
  const maxBytes = Math.max(1024, options.maxBytes ?? LOCAL_CHAT_CACHE_MAX_CONVERSATION_BYTES);
  const scanStart = Math.max(0, rows.length - limit * 2);
  const seen = new Set<string>();
  const keptReversed: NexusConversationRow[] = [];
  let totalBytes = 2; // "[]"

  for (let i = rows.length - 1; i >= scanStart && keptReversed.length < limit; i -= 1) {
    const clean = sanitizeRowForLocalCache(rows[i]!);
    if (!clean) continue;
    const id = stableRowMessageId(clean);
    if (seen.has(id)) continue;
    const addedBytes = estimateRowByteSize(clean) + (keptReversed.length > 0 ? 1 : 0);
    if (totalBytes + addedBytes > maxBytes) {
      break;
    }
    seen.add(id);
    totalBytes += addedBytes;
    keptReversed.push(clean);
  }
  keptReversed.reverse();
  return { rows: keptReversed, bytes: keptReversed.length === 0 ? 2 : totalBytes };
}

/**
 * Sanitize already-decoded cached messages into bounded paint-only rows with
 * ZERO `JSON.parse` calls. String-encoded payloads are parsed strictly inside
 * `chatPipeline.worker.ts`.
 */
export function hydrateCachedRows(
  raw: unknown,
  limit = LOCAL_CHAT_CACHE_LIMIT,
): NexusConversationRow[] {
  if (!Array.isArray(raw)) return [];
  const cap = Math.max(1, limit);
  const start = Math.max(0, raw.length - cap * 2);
  const out: NexusConversationRow[] = [];
  for (let i = start; i < raw.length; i += 1) {
    const item = raw[i];
    if (!item || typeof item !== "object") continue;
    const clean = sanitizeRowForLocalCache(item as NexusConversationRow);
    if (clean) out.push(clean);
  }
  return out.length > cap ? out.slice(-cap) : out;
}
