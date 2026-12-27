import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import type { LensStoreTransport, LensWriteOp } from "../../threads/storage/transport";
import {
  fingerprintParts,
  runCoreTakeover,
  type CoreTakeoverReport,
  type LegacyReadResult,
  type LegacyTakeoverKind,
  type UnreadableLegacyItem,
} from "../coreTakeover";
import type { NeedsYouActionKind, NeedsYouItem, NeedsYouStatus, NeedsYouType } from "./needsYouStore";
import { NEEDS_YOU_SUBJECT } from "./needsYouTables";

function loadDatabaseSync(): (new (location: string, options?: { readOnly?: boolean }) => DatabaseSyncType) | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require("node:sqlite") as {
      DatabaseSync?: new (location: string, options?: { readOnly?: boolean }) => DatabaseSyncType;
    };
    return typeof mod?.DatabaseSync === "function" ? mod.DatabaseSync : null;
  } catch {
    return null;
  }
}

export interface LegacyNeedsYouData {
  readonly items: readonly NeedsYouItem[];
}

export function legacyNeedsYouDbPath(dataHome: string): string | null {
  const candidates = [
    path.join(dataHome, "cache", "ui-cache.sqlite3"),
    path.join(dataHome, "ui-cache.sqlite3"),
  ];
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? null;
}

function normalizeStatus(raw: unknown): NeedsYouStatus {
  const s = String(raw ?? "open").trim().toLowerCase();
  if (s === "resolved" || s === "dismissed") return s;
  return "open";
}

function normalizeType(raw: unknown): NeedsYouType {
  const t = String(raw ?? "conversation").trim().toLowerCase();
  if (t === "decision" || t === "action") return t;
  return "conversation";
}

function normalizeActionKind(raw: unknown): NeedsYouActionKind {
  const k = String(raw ?? "").trim().toLowerCase();
  if (k === "command" || k === "sign_in" || k === "general") return k;
  return "";
}

function toFiniteNumber(raw: unknown, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

function toNullableNumber(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

/**
 * Read-only inspection of ALL Needs you rows (open, resolved, and dismissed; no
 * LIMIT 500; preserving exact `id` and `created_at`) from legacy `ui-cache.sqlite3`.
 * Never modifies or deletes the legacy database.
 */
export function readLegacyNeedsYouDetailed(
  dataHome: string,
): LegacyReadResult<LegacyNeedsYouData> {
  const legacyDbPath = legacyNeedsYouDbPath(dataHome);
  if (!legacyDbPath) {
    return { found: false, fingerprint: "", data: { items: [] }, unreadable: [] };
  }

  const DatabaseSyncCtor = loadDatabaseSync();
  if (!DatabaseSyncCtor) {
    return {
      found: true,
      fingerprint: fingerprintParts(["needs_you", "sqlite-unavailable"]),
      data: { items: [] },
      unreadable: [{ id: path.basename(legacyDbPath), reason: "SQLite reader unavailable" }],
    };
  }

  let db: DatabaseSyncType | null = null;
  const items: NeedsYouItem[] = [];
  const unreadable: UnreadableLegacyItem[] = [];

  try {
    db = new DatabaseSyncCtor(legacyDbPath, { readOnly: true });
    const hasTable = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'needs_you_items'")
      .get();
    if (!hasTable) {
      return { found: false, fingerprint: "", data: { items: [] }, unreadable: [] };
    }
    const rows = db
      .prepare("SELECT * FROM needs_you_items ORDER BY created_at ASC, id ASC")
      .all() as Array<Record<string, unknown>>;

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const id = typeof row.id === "string" && row.id.trim() ? row.id : "";
      const agentId = typeof row.agent_id === "string" ? row.agent_id.trim() : "";
      const reason = typeof row.reason === "string" ? row.reason.trim() : "";
      if (!id || !agentId || !reason) {
        unreadable.push({
          id: id || `row:${i}`,
          reason: !id
            ? "missing id"
            : !agentId
              ? "missing agent_id"
              : "missing reason",
        });
        continue;
      }
      const createdAt = toFiniteNumber(row.created_at, 0);
      const updatedAt = toFiniteNumber(row.updated_at, createdAt);
      items.push({
        id,
        type: normalizeType(row.type),
        status: normalizeStatus(row.status),
        project_id: typeof row.project_id === "string" ? row.project_id : null,
        agent_id: agentId,
        agent_name: typeof row.agent_name === "string" ? row.agent_name : "",
        reason,
        detail: typeof row.detail === "string" ? row.detail : "",
        link: typeof row.link === "string" ? row.link : "",
        dedupe_key:
          typeof row.dedupe_key === "string" && row.dedupe_key.trim()
            ? row.dedupe_key
            : `${normalizeType(row.type)}:${agentId}:${id}`,
        version_key: typeof row.version_key === "string" ? row.version_key : "",
        action_kind: normalizeActionKind(row.action_kind),
        command: typeof row.command === "string" ? row.command : null,
        cwd: typeof row.cwd === "string" ? row.cwd : null,
        sign_in_url: typeof row.sign_in_url === "string" ? row.sign_in_url : null,
        session_id: typeof row.session_id === "string" ? row.session_id : null,
        message_id: typeof row.message_id === "string" ? row.message_id : null,
        gateway_url: typeof row.gateway_url === "string" ? row.gateway_url : null,
        ask_user_json: typeof row.ask_user_json === "string" ? row.ask_user_json : null,
        metadata_json: typeof row.metadata_json === "string" ? row.metadata_json : "{}",
        revision: Math.max(1, Math.floor(toFiniteNumber(row.revision, 1))),
        request_count: Math.max(1, Math.floor(toFiniteNumber(row.request_count, 1))),
        created_at: createdAt,
        updated_at: updatedAt,
        last_notified_at: toNullableNumber(row.last_notified_at),
        resolved_at: toNullableNumber(row.resolved_at),
        resolved_by: typeof row.resolved_by === "string" ? row.resolved_by : null,
        resolution_reason: typeof row.resolution_reason === "string" ? row.resolution_reason : "",
      });
    }
  } catch (error) {
    unreadable.push({
      id: path.basename(legacyDbPath),
      reason: error instanceof Error ? error.message : String(error),
    });
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors on read-only handle
    }
  }

  const fpParts: string[] = ["needs_you:v1"];
  for (const item of items) {
    fpParts.push(
      [
        item.id,
        item.type,
        item.status,
        item.project_id ?? "",
        item.agent_id,
        item.reason,
        item.detail,
        String(item.revision),
        String(item.request_count),
        String(item.created_at),
        String(item.updated_at),
        String(item.resolved_at ?? ""),
        item.resolved_by ?? "",
        item.resolution_reason,
      ].join("|"),
    );
  }
  for (const u of unreadable) {
    fpParts.push(`unreadable:${u.id}|${u.reason}`);
  }

  return {
    found: true,
    fingerprint: fingerprintParts(fpParts),
    data: { items },
    unreadable,
  };
}

export const legacyNeedsYouTakeoverKind: LegacyTakeoverKind<LegacyNeedsYouData> = {
  kind: "needs_you",
  subject: NEEDS_YOU_SUBJECT,
  readLegacy(dataHome) {
    return readLegacyNeedsYouDetailed(dataHome);
  },
  toOps(data) {
    // Group rows into compact multi-row upsert ops (<= 200 rows and <= 192 KiB per op)
    // so 140 items fit in a single op and 3,000+ rows stay well under bridge limits.
    const MAX_ROWS_PER_OP = 200;
    const MAX_BYTES_PER_OP = 192 * 1024;
    const ops: LensWriteOp[] = [];
    let chunk: Array<Record<string, unknown>> = [];
    let chunkBytes = 0;

    const flush = () => {
      if (chunk.length === 0) return;
      ops.push({
        table: "needs_you_items",
        op: "upsert",
        conflictColumns: ["id"],
        rows: chunk,
      });
      chunk = [];
      chunkBytes = 0;
    };

    for (const item of data.items) {
      const row = {
        id: item.id,
        type: item.type,
        status: item.status,
        project_id: item.project_id,
        agent_id: item.agent_id,
        agent_name: item.agent_name,
        reason: item.reason,
        detail: item.detail,
        link: item.link,
        dedupe_key: item.dedupe_key,
        version_key: item.version_key,
        action_kind: item.action_kind,
        command: item.command,
        cwd: item.cwd,
        sign_in_url: item.sign_in_url,
        session_id: item.session_id,
        message_id: item.message_id,
        gateway_url: item.gateway_url,
        ask_user_json: item.ask_user_json,
        metadata_json: item.metadata_json,
        revision: item.revision,
        request_count: item.request_count,
        created_at: item.created_at,
        updated_at: item.updated_at,
        last_notified_at: item.last_notified_at,
        resolved_at: item.resolved_at,
        resolved_by: item.resolved_by,
        resolution_reason: item.resolution_reason,
      };
      const rowBytes = Buffer.byteLength(JSON.stringify(row), "utf8");
      if (chunk.length > 0 && (chunk.length >= MAX_ROWS_PER_OP || chunkBytes + rowBytes > MAX_BYTES_PER_OP)) {
        flush();
      }
      chunk.push(row);
      chunkBytes += rowBytes;
    }
    flush();

    return { ops, importedCount: data.items.length };
  },
};

/**
 * Atomic, fingerprint-tracked takeover of all Needs you rows (including full
 * resolved/dismissed history and original `created_at` timestamps) into `lens.db`.
 * Writes all rows and the `core_takeover_marks` row in ONE bridge batch, leaving
 * `ui-cache.sqlite3` untouched byte for byte.
 */
export async function takeoverLegacyNeedsYouAtomic(
  transport: LensStoreTransport,
  dataHome: string,
  options?: { now?: () => number },
): Promise<CoreTakeoverReport> {
  return runCoreTakeover(transport, dataHome, legacyNeedsYouTakeoverKind, options);
}

/** Backwards-compatible alias taking the bridge transport directly. */
export async function applyLegacyNeedsYouTakeover(
  transport: LensStoreTransport,
  dataHome: string,
): Promise<CoreTakeoverReport> {
  return takeoverLegacyNeedsYouAtomic(transport, dataHome);
}
