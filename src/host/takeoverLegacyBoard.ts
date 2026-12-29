import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import type { LensRow, LensStoreTransport, LensWriteOp } from "@/threads/storage/transport";
import {
  TASKS_SUBJECT,
  classifyStageEvent,
  nullableString,
} from "@/tasks/core/schema";
import { TICKETS_SUBJECT } from "@/tickets/core/schema";
import {
  fingerprintParts,
  runCoreTakeover,
  type CoreTakeoverReport,
  type LegacyReadResult,
  type UnreadableLegacyItem,
} from "./coreTakeover";

const EXPLICIT_TICKET_KINDS = new Set(["issue", "bug", "feature", "research"]);

function loadDatabaseSync():
  | (new (location: string, options?: { readOnly?: boolean }) => DatabaseSyncType)
  | null {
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

function toEpochMs(value: unknown, fallback = 0): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    if (value <= 0) return fallback;
    return value < 1e11 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value === "string" && value.trim()) {
    const asNum = Number(value);
    if (Number.isFinite(asNum)) return toEpochMs(asNum, fallback);
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return Math.round(parsed);
  }
  return fallback;
}

function toNullableEpochMs(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const ms = toEpochMs(value, -1);
  return ms >= 0 ? ms : null;
}

function toNullableInt(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === "string" && value.trim()) {
    const n = Number(value);
    if (Number.isFinite(n)) return Math.trunc(n);
  }
  return null;
}

function parseJsonObjectStrict(raw: unknown): { ok: true; value: Record<string, unknown> } | { ok: false } {
  if (raw === null || raw === undefined) return { ok: true, value: {} };
  if (typeof raw !== "string") return { ok: false };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: {} };
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { ok: true, value: parsed as Record<string, unknown> };
    }
    return { ok: false };
  } catch {
    return { ok: false };
  }
}

function parseJsonObject(raw: unknown): Record<string, unknown> {
  const res = parseJsonObjectStrict(raw);
  return res.ok ? res.value : {};
}

function collectTags(itemObj: Record<string, unknown>, metaObj: Record<string, unknown>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const sources = [itemObj.tags, itemObj.labels, metaObj.tags, metaObj.labels];
  for (const src of sources) {
    if (!Array.isArray(src)) continue;
    for (const entry of src) {
      const clean = String(entry ?? "").trim();
      if (clean && !seen.has(clean)) {
        seen.add(clean);
        out.push(clean);
      }
    }
  }
  return out;
}

function normalizeAssigneeJson(rawCol: unknown, itemObj: Record<string, unknown>): string | null {
  const fromItem = itemObj.assignee;
  const candidate =
    fromItem && typeof fromItem === "object" && !Array.isArray(fromItem)
      ? (fromItem as Record<string, unknown>)
      : parseJsonObject(rawCol);
  const name = String(candidate.name ?? candidate.label ?? candidate.id ?? "").trim();
  if (!name) return null;
  return JSON.stringify({
    id: typeof candidate.id === "string" ? candidate.id : null,
    name,
    kind: typeof candidate.kind === "string" ? candidate.kind : null,
  });
}

function parseStageTransitionBody(
  body: string,
  fallbackStatus: string,
): { fromStatus: string | null; toStatus: string } {
  const trimmed = body.trim();
  const arrowMatch = /^([^\s->→]+)\s*(?:->|→)\s*([^\s->→]+)/.exec(trimmed);
  if (arrowMatch) {
    return { fromStatus: arrowMatch[1].trim(), toStatus: arrowMatch[2].trim() };
  }
  const toMatch = /\bto\s+([a-z0-9_-]+)/i.exec(trimmed);
  if (toMatch) {
    return { fromStatus: null, toStatus: toMatch[1].trim() };
  }
  return { fromStatus: null, toStatus: fallbackStatus };
}

function tableExists(db: DatabaseSyncType, name: string): boolean {
  const row = db
    .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name) as { ok?: number } | undefined;
  return Boolean(row?.ok);
}

function readTableRows(db: DatabaseSyncType, name: string): Array<Record<string, unknown>> {
  if (!tableExists(db, name)) return [];
  return db.prepare(`SELECT * FROM "${name}"`).all() as Array<Record<string, unknown>>;
}

function resolveLegacyDbPath(dataHome?: string, legacyDbPath?: string): string | null {
  const candidates = legacyDbPath
    ? [legacyDbPath]
    : dataHome
      ? [path.join(dataHome, "cache", "ui-cache.sqlite3"), path.join(dataHome, "ui-cache.sqlite3")]
      : [];
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? null;
}

interface ParsedLegacyBoard {
  readonly taskRows: LensRow[];
  readonly dependencyRows: LensRow[];
  readonly taskUpdateRows: LensRow[];
  readonly stageHistoryRows: LensRow[];
  readonly documentRows: LensRow[];
  readonly columnRows: LensRow[];
  readonly columnScopeRows: LensRow[];
  readonly ticketRows: LensRow[];
  readonly ticketLinkRows: LensRow[];
  readonly trackRows: LensRow[];
  readonly counterRows: LensRow[];
  readonly deletedRefRows: LensRow[];
  readonly taskUnreadable: UnreadableLegacyItem[];
  readonly ticketUnreadable: UnreadableLegacyItem[];
  readonly taskFingerprint: string;
  readonly ticketFingerprint: string;
  readonly counts: LegacyBoardCounts;
}

function readLegacyBoard(sourcePath: string): ParsedLegacyBoard {
  const DatabaseSyncCtor = loadDatabaseSync();
  if (!DatabaseSyncCtor) {
    throw new Error("SQLite reader is unavailable");
  }

  let db: DatabaseSyncType | null = null;
  let legacyItems: Array<Record<string, unknown>> = [];
  let legacyUpdates: Array<Record<string, unknown>> = [];
  let legacyDocs: Array<Record<string, unknown>> = [];
  let legacyItemLinks: Array<Record<string, unknown>> = [];
  let legacyBoardLinks: Array<Record<string, unknown>> = [];
  let legacyColumns: Array<Record<string, unknown>> = [];
  let legacyColumnScopes: Array<Record<string, unknown>> = [];
  let legacyTracks: Array<Record<string, unknown>> = [];
  let legacyCounters: Array<Record<string, unknown>> = [];
  let legacyDeleted: Array<Record<string, unknown>> = [];

  try {
    db = new DatabaseSyncCtor(sourcePath, { readOnly: true });
    legacyItems = readTableRows(db, "action_items");
    legacyUpdates = readTableRows(db, "action_item_updates");
    legacyDocs = readTableRows(db, "action_item_documents");
    legacyItemLinks = readTableRows(db, "action_item_links");
    legacyBoardLinks = readTableRows(db, "board_links");
    legacyColumns = readTableRows(db, "action_columns");
    legacyColumnScopes = readTableRows(db, "action_column_scopes");
    legacyTracks = readTableRows(db, "action_tracks");
    legacyCounters = readTableRows(db, "ref_counters");
    legacyDeleted = readTableRows(db, "board_deleted_tickets");
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors
    }
  }

  const taskUnreadable: UnreadableLegacyItem[] = [];
  const ticketUnreadable: UnreadableLegacyItem[] = [];

  const latestStatusChangeAtByItem = new Map<string, number>();
  const latestAssigneeChangeAtByItem = new Map<string, number>();
  const statusByItemId = new Map<string, string>();
  for (const row of legacyItems) {
    const id = nullableString(row.id);
    if (id) statusByItemId.set(id, String(row.status ?? "todo"));
  }

  const taskUpdateRows: LensRow[] = [];
  const stageHistoryRows: LensRow[] = [];

  for (const row of legacyUpdates) {
    const id = nullableString(row.id);
    const taskId = nullableString(row.item_id);
    if (!id || !taskId) {
      taskUnreadable.push({ id: id ?? "unknown-update", reason: "missing update id or task id" });
      continue;
    }
    const kind = String(row.kind ?? "note");
    const body = String(row.body ?? "");
    const author = String(row.author ?? "system");
    const createdAt = toEpochMs(row.created_at, 0);

    taskUpdateRows.push({
      id,
      task_id: taskId,
      kind,
      body,
      findings_json: nullableString(row.findings_json),
      author,
      source: String(row.source ?? "ui"),
      auto: row.auto ? 1 : 0,
      bus_message_id: nullableString(row.bus_message_id),
      created_at: createdAt,
    });

    if (kind === "status_change") {
      const prev = latestStatusChangeAtByItem.get(taskId) ?? 0;
      if (createdAt > prev) latestStatusChangeAtByItem.set(taskId, createdAt);
      const { fromStatus, toStatus } = parseStageTransitionBody(
        body,
        statusByItemId.get(taskId) ?? "todo",
      );
      stageHistoryRows.push({
        id: `sh_mig_${id}`,
        task_id: taskId,
        from_status: fromStatus,
        to_status: toStatus,
        event_kind: classifyStageEvent(toStatus, false),
        actor: author,
        at: createdAt,
      });
    } else if (kind === "assignee_change") {
      const prev = latestAssigneeChangeAtByItem.get(taskId) ?? 0;
      if (createdAt > prev) latestAssigneeChangeAtByItem.set(taskId, createdAt);
    }
  }

  const taskRows: LensRow[] = [];
  const ticketRows: LensRow[] = [];
  let maxTaskRef = 0;

  for (const row of legacyItems) {
    const id = nullableString(row.id);
    if (!id) {
      taskUnreadable.push({ id: "missing-id", reason: "task row missing id" });
      continue;
    }
    const itemParsed = parseJsonObjectStrict(row.item_json);
    const title = nullableString(row.title) ?? (itemParsed.ok ? nullableString(itemParsed.value.title) : null);
    if (!itemParsed.ok && !title) {
      taskUnreadable.push({ id, reason: "corrupt item_json and missing title" });
      continue;
    }
    const itemObj = itemParsed.ok ? itemParsed.value : {};
    const metaObj = parseJsonObject(row.metadata_json);
    const createdAt = toEpochMs(row.created_at ?? itemObj.createdAt, 0);
    const updatedAt = toEpochMs(row.updated_at ?? itemObj.updatedAt, createdAt);
    const completedAt = toNullableEpochMs(row.completed_at ?? itemObj.completedAt);
    const archivedAt = toNullableEpochMs(row.archived_at ?? itemObj.archivedAt);
    const statusChangedAt =
      toNullableEpochMs(row.status_changed_at ?? itemObj.statusChangedAt) ??
      latestStatusChangeAtByItem.get(id) ??
      updatedAt;

    const tags = collectTags(itemObj, metaObj);
    const rawKind = nullableString(itemObj.kind ?? metaObj.kind);
    const isIdea =
      rawKind?.toLowerCase() === "idea" ||
      Boolean(itemObj.isIdea) ||
      tags.some((tag) => tag.toLowerCase() === "idea");

    const assigneeJson = normalizeAssigneeJson(row.assignee_json, itemObj);
    const assignedAt =
      toNullableEpochMs(itemObj.assignedAt ?? itemObj.assigned_at) ??
      (assigneeJson ? (latestAssigneeChangeAtByItem.get(id) ?? null) : null);

    const projectId = nullableString(row.project_id ?? itemObj.projectId);
    const refNumber = toNullableInt(row.ref_number ?? itemObj.refNumber);
    if (refNumber !== null && refNumber > maxTaskRef) maxTaskRef = refNumber;

    const trackId = nullableString(row.track_id ?? itemObj.trackId);
    const repo = nullableString(row.repo ?? itemObj.repo);
    const acceptanceCriteria = String(row.acceptance_criteria ?? itemObj.acceptanceCriteria ?? "");
    const reviewer = nullableString(itemObj.reviewer ?? metaObj.reviewer);

    taskRows.push({
      id,
      title: title ?? "",
      description: String(row.description ?? itemObj.description ?? ""),
      project_id: projectId,
      is_idea: isIdea ? 1 : 0,
      tags_json: JSON.stringify(tags),
      status: String(row.status ?? itemObj.status ?? "todo"),
      priority: String(row.priority ?? itemObj.priority ?? "medium"),
      assignee_json: assigneeJson,
      parent_id: nullableString(row.parent_id ?? itemObj.parentId),
      position: toNullableInt(itemObj.position) ?? 0,
      blocked_reason: nullableString(itemObj.blockedReason ?? itemObj.blocked_reason),
      planned_start: toNullableEpochMs(itemObj.plannedStart ?? itemObj.planned_start),
      planned_end: toNullableEpochMs(itemObj.plannedEnd ?? itemObj.planned_end),
      estimate_minutes: toNullableInt(itemObj.estimateMinutes ?? itemObj.estimate_minutes),
      due_at: toNullableEpochMs(itemObj.dueAt ?? itemObj.due_at),
      status_changed_at: statusChangedAt,
      assigned_at: assignedAt,
      completed_at: completedAt,
      archived_at: archivedAt,
      archived_by: nullableString(row.archived_by ?? itemObj.archivedBy),
      archive_reason: nullableString(row.archive_reason ?? itemObj.archiveReason),
      created_at: createdAt,
      updated_at: updatedAt,
      revision: Math.max(1, toNullableInt(itemObj.revision) ?? 1),
    });

    const hasExplicitTicketKind =
      rawKind !== null && EXPLICIT_TICKET_KINDS.has(rawKind.toLowerCase());
    const hasTicketPart =
      refNumber !== null ||
      (projectId !== null &&
        (trackId !== null ||
          repo !== null ||
          acceptanceCriteria.trim().length > 0 ||
          reviewer !== null ||
          hasExplicitTicketKind));

    if (hasTicketPart) {
      ticketRows.push({
        task_id: id,
        ref_number: refNumber,
        kind: rawKind?.toLowerCase() || (isIdea ? "idea" : "issue"),
        track_id: trackId,
        repo,
        acceptance_criteria: acceptanceCriteria,
        reviewer,
        origin_json: nullableString(row.origin_json),
        metadata_json:
          typeof row.metadata_json === "string" && row.metadata_json.trim()
            ? row.metadata_json
            : "{}",
        created_at: createdAt,
        updated_at: updatedAt,
        revision: Math.max(1, toNullableInt(itemObj.revision) ?? 1),
      });
    }
  }

  const dependencyRows: LensRow[] = [];
  const seenDeps = new Set<string>();
  const ticketLinkRows: LensRow[] = [];
  const seenLinkIds = new Set<string>();

  for (const row of legacyItemLinks) {
    const id = nullableString(row.id);
    const sourceId = nullableString(row.source_item_id);
    const targetId = nullableString(row.target_item_id);
    if (!id || !sourceId || !targetId) {
      ticketUnreadable.push({ id: id ?? "unknown-link", reason: "missing link endpoints" });
      continue;
    }
    const kind = String(row.kind ?? "relates_to");
    const createdAt = toEpochMs(row.created_at, 0);
    if (kind === "blocks") {
      const key = `${targetId}::${sourceId}`;
      if (!seenDeps.has(key)) {
        seenDeps.add(key);
        dependencyRows.push({
          task_id: targetId,
          depends_on_task_id: sourceId,
          created_at: createdAt,
        });
      }
    } else if (!seenLinkIds.has(id)) {
      seenLinkIds.add(id);
      ticketLinkRows.push({
        id,
        source_task_id: sourceId,
        target_task_id: targetId,
        kind,
        to_type: "item",
        to_ref: targetId,
        to_version: null,
        state: "active",
        metadata_json: "{}",
        created_by: String(row.created_by ?? "system"),
        created_at: createdAt,
      });
    }
  }

  for (const row of legacyBoardLinks) {
    const id = nullableString(row.id);
    const fromId = nullableString(row.from_id);
    if (!id || !fromId) {
      ticketUnreadable.push({ id: id ?? "unknown-board-link", reason: "missing board link source" });
      continue;
    }
    const toType = String(row.to_type ?? "item");
    const toRef = String(row.to_ref ?? "");
    const kind = String(row.kind ?? "relates_to");
    const state = String(row.state ?? "active");
    const createdAt = toEpochMs(row.created_at, 0);
    if (kind === "blocks" && toType === "item" && state === "active" && toRef) {
      const key = `${toRef}::${fromId}`;
      if (!seenDeps.has(key)) {
        seenDeps.add(key);
        dependencyRows.push({
          task_id: toRef,
          depends_on_task_id: fromId,
          created_at: createdAt,
        });
      }
    } else if (!seenLinkIds.has(id)) {
      seenLinkIds.add(id);
      ticketLinkRows.push({
        id,
        source_task_id: fromId,
        target_task_id: toType === "item" && toRef ? toRef : null,
        kind,
        to_type: toType,
        to_ref: toRef || null,
        to_version: nullableString(row.to_version),
        state,
        metadata_json:
          typeof row.metadata_json === "string" && row.metadata_json.trim()
            ? row.metadata_json
            : "{}",
        created_by: "system",
        created_at: createdAt,
      });
    }
  }

  const documentRows: LensRow[] = [];
  for (const row of legacyDocs) {
    const id = nullableString(row.id);
    const taskId = nullableString(row.item_id);
    const target = nullableString(row.target);
    if (!id || !taskId || !target) {
      taskUnreadable.push({ id: id ?? "unknown-doc", reason: "missing document fields" });
      continue;
    }
    documentRows.push({
      id,
      task_id: taskId,
      kind: String(row.kind) === "url" ? "url" : "file",
      target,
      label: String(row.label ?? ""),
      created_by: String(row.created_by ?? "system"),
      created_at: toEpochMs(row.created_at, 0),
    });
  }

  const columnRows: LensRow[] = legacyColumns.map((row) => ({
    scope: String(row.project_scope),
    id: String(row.id),
    name: String(row.name),
    kind: String(row.kind),
    colour: String(row.colour ?? ""),
    position: toNullableInt(row.position) ?? 0,
    counts_in_metrics:
      row.counts_in_metrics === null || row.counts_in_metrics === undefined
        ? 1
        : row.counts_in_metrics
          ? 1
          : 0,
    created_at: toEpochMs(row.created_at, 0),
    updated_at: toEpochMs(row.updated_at, 0),
  }));

  const columnScopeRows: LensRow[] = legacyColumnScopes.map((row) => ({
    scope: String(row.project_scope),
    fallback_id: String(row.fallback_id),
    updated_at: toEpochMs(row.updated_at, 0),
  }));

  const trackRows: LensRow[] = legacyTracks.map((row) => ({
    id: String(row.id),
    project_id: String(row.project_id),
    ref_number: toNullableInt(row.ref_number),
    name: String(row.name),
    summary: String(row.summary ?? ""),
    position: toNullableInt(row.position) ?? 0,
    state: String(row.state) === "archived" ? "archived" : "active",
    created_at: toEpochMs(row.created_at, 0),
    updated_at: toEpochMs(row.updated_at, 0),
  }));

  const deletedRefRows: LensRow[] = [];
  for (const row of legacyDeleted) {
    const taskId = nullableString(row.id);
    if (!taskId) continue;
    const recordsObj = parseJsonObject(row.records);
    const refFromRecords = toNullableInt(
      recordsObj.ref_number ?? recordsObj.refNumber ?? row.ref_number,
    );
    if (refFromRecords !== null && refFromRecords > maxTaskRef) {
      maxTaskRef = refFromRecords;
    }
    deletedRefRows.push({
      task_id: taskId,
      ref_number: refFromRecords,
      deleted_at: toEpochMs(recordsObj.deleted_at ?? recordsObj.deletedAt, 0),
    });
  }

  const counterMap = new Map<string, number>();
  for (const row of legacyCounters) {
    const name = String(row.name);
    const value = Math.max(0, toNullableInt(row.value) ?? 0);
    counterMap.set(name, value);
  }
  if (maxTaskRef > (counterMap.get("task") ?? 0)) {
    counterMap.set("task", maxTaskRef);
  }
  const counterRows: LensRow[] = Array.from(counterMap.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, value]) => ({ name, value }));

  const taskFingerprint = fingerprintParts([
    JSON.stringify(taskRows),
    JSON.stringify(dependencyRows),
    JSON.stringify(taskUpdateRows),
    JSON.stringify(stageHistoryRows),
    JSON.stringify(documentRows),
    JSON.stringify(columnRows),
    JSON.stringify(columnScopeRows),
    JSON.stringify(taskUnreadable),
  ]);

  const ticketFingerprint = fingerprintParts([
    JSON.stringify(ticketRows),
    JSON.stringify(ticketLinkRows),
    JSON.stringify(trackRows),
    JSON.stringify(counterRows),
    JSON.stringify(deletedRefRows),
    JSON.stringify(ticketUnreadable),
  ]);

  const counts: LegacyBoardCounts = {
    tasks: taskRows.length,
    tickets: ticketRows.length,
    updates: taskUpdateRows.length,
    stageHistory: stageHistoryRows.length,
    dependencies: dependencyRows.length,
    ticketLinks: ticketLinkRows.length,
    documents: documentRows.length,
    columns: columnRows.length,
    tracks: trackRows.length,
    deletedRefs: deletedRefRows.length,
    refCounters: counterRows.length,
  };

  return {
    taskRows,
    dependencyRows,
    taskUpdateRows,
    stageHistoryRows,
    documentRows,
    columnRows,
    columnScopeRows,
    ticketRows,
    ticketLinkRows,
    trackRows,
    counterRows,
    deletedRefRows,
    taskUnreadable,
    ticketUnreadable,
    taskFingerprint,
    ticketFingerprint,
    counts,
  };
}

function buildUpsertOp(table: string, conflictColumns: string[], rows: LensRow[]): LensWriteOp | null {
  if (rows.length === 0) return null;
  return {
    table,
    op: "upsert",
    conflictColumns,
    rows,
  };
}

export interface LegacyBoardCounts {
  readonly tasks: number;
  readonly tickets: number;
  readonly updates: number;
  readonly stageHistory: number;
  readonly dependencies: number;
  readonly ticketLinks: number;
  readonly documents: number;
  readonly columns: number;
  readonly tracks: number;
  readonly deletedRefs: number;
  readonly refCounters: number;
}

export interface LegacyBoardTakeoverReport {
  readonly skipped: boolean;
  readonly sourcePath: string | null;
  readonly tasksReport: CoreTakeoverReport;
  readonly ticketsReport: CoreTakeoverReport;
  readonly before: LegacyBoardCounts;
  readonly after: LegacyBoardCounts;
}

const EMPTY_COUNTS: LegacyBoardCounts = {
  tasks: 0,
  tickets: 0,
  updates: 0,
  stageHistory: 0,
  dependencies: 0,
  ticketLinks: 0,
  documents: 0,
  columns: 0,
  tracks: 0,
  deletedRefs: 0,
  refCounters: 0,
};

export interface TakeoverLegacyBoardOptions {
  readonly dataHome?: string;
  readonly legacyDbPath?: string;
  readonly taskTransport: LensStoreTransport;
  readonly ticketTransport: LensStoreTransport;
  readonly now?: () => number;
}

/**
 * One-time read-only takeover of legacy Action Board and Project Management
 * tables from `ui-cache.sqlite3` using the shared atomic `coreTakeover` mark.
 *
 * The legacy database is opened read-only and never modified; no separate disk
 * marker file is created.
 */
export async function takeoverLegacyBoard(
  options: TakeoverLegacyBoardOptions,
): Promise<LegacyBoardTakeoverReport> {
  const { dataHome, legacyDbPath, taskTransport, ticketTransport, now } = options;
  const sourcePath = resolveLegacyDbPath(dataHome, legacyDbPath);

  let parsedCache: ParsedLegacyBoard | null = null;
  const readOnce = (): ParsedLegacyBoard | null => {
    if (!sourcePath) return null;
    if (!parsedCache) parsedCache = readLegacyBoard(sourcePath);
    return parsedCache;
  };

  const tasksReport = await runCoreTakeover<ParsedLegacyBoard | null>(
    taskTransport,
    dataHome ?? "",
    {
      kind: "tasks",
      subject: TASKS_SUBJECT,
      readLegacy(): LegacyReadResult<ParsedLegacyBoard | null> {
        const parsed = readOnce();
        if (!parsed) {
          return { found: false, fingerprint: "", data: null, unreadable: [] };
        }
        return {
          found: true,
          fingerprint: parsed.taskFingerprint,
          data: parsed,
          unreadable: parsed.taskUnreadable,
        };
      },
      toOps(data) {
        if (!data) return { ops: [], importedCount: 0 };
        const ops = [
          buildUpsertOp("tasks", ["id"], data.taskRows),
          buildUpsertOp("task_dependencies", ["task_id", "depends_on_task_id"], data.dependencyRows),
          buildUpsertOp("task_updates", ["id"], data.taskUpdateRows),
          buildUpsertOp("task_stage_history", ["id"], data.stageHistoryRows),
          buildUpsertOp("task_documents", ["id"], data.documentRows),
          buildUpsertOp("board_columns", ["scope", "id"], data.columnRows),
          buildUpsertOp("board_column_scopes", ["scope"], data.columnScopeRows),
        ].filter((op): op is LensWriteOp => op !== null);
        return { ops, importedCount: data.taskRows.length };
      },
    },
    { now },
  );

  const ticketsReport = await runCoreTakeover<ParsedLegacyBoard | null>(
    ticketTransport,
    dataHome ?? "",
    {
      kind: "tickets",
      subject: TICKETS_SUBJECT,
      readLegacy(): LegacyReadResult<ParsedLegacyBoard | null> {
        const parsed = readOnce();
        if (!parsed) {
          return { found: false, fingerprint: "", data: null, unreadable: [] };
        }
        return {
          found: true,
          fingerprint: parsed.ticketFingerprint,
          data: parsed,
          unreadable: parsed.ticketUnreadable,
        };
      },
      toOps(data) {
        if (!data) return { ops: [], importedCount: 0 };
        const ops = [
          buildUpsertOp("project_tickets", ["task_id"], data.ticketRows),
          buildUpsertOp("ticket_links", ["id"], data.ticketLinkRows),
          buildUpsertOp("project_tracks", ["id"], data.trackRows),
          buildUpsertOp("ticket_ref_counters", ["name"], data.counterRows),
          buildUpsertOp("deleted_ticket_refs", ["task_id"], data.deletedRefRows),
        ].filter((op): op is LensWriteOp => op !== null);
        return { ops, importedCount: data.ticketRows.length };
      },
    },
    { now },
  );

  const skipped =
    (tasksReport.status === "empty" || tasksReport.status === "unchanged") &&
    (ticketsReport.status === "empty" || ticketsReport.status === "unchanged");

  const parsedBoard = readOnce();
  if (!sourcePath || !parsedBoard) {
    return {
      skipped: true,
      sourcePath: null,
      tasksReport,
      ticketsReport,
      before: EMPTY_COUNTS,
      after: EMPTY_COUNTS,
    };
  }

  const countTable = async (
    transport: LensStoreTransport,
    subject: string,
    table: string,
  ): Promise<number> => {
    let total = 0;
    for (;;) {
      const page = await transport.read({
        subject,
        table,
        limit: 2000,
        offset: total,
        orderBy: [{ col: "insertion_order", dir: "asc" }],
      });
      total += page.rows.length;
      if (!page.truncated || page.rows.length === 0) return total;
    }
  };

  const [
    afterTasks,
    afterTickets,
    afterUpdates,
    afterStageHistory,
    afterDeps,
    afterTicketLinks,
    afterDocs,
    afterCols,
    afterTracks,
    afterDeleted,
    afterCounters,
  ] = await Promise.all([
    countTable(taskTransport, TASKS_SUBJECT, "tasks"),
    countTable(ticketTransport, TICKETS_SUBJECT, "project_tickets"),
    countTable(taskTransport, TASKS_SUBJECT, "task_updates"),
    countTable(taskTransport, TASKS_SUBJECT, "task_stage_history"),
    countTable(taskTransport, TASKS_SUBJECT, "task_dependencies"),
    countTable(ticketTransport, TICKETS_SUBJECT, "ticket_links"),
    countTable(taskTransport, TASKS_SUBJECT, "task_documents"),
    countTable(taskTransport, TASKS_SUBJECT, "board_columns"),
    countTable(ticketTransport, TICKETS_SUBJECT, "project_tracks"),
    countTable(ticketTransport, TICKETS_SUBJECT, "deleted_ticket_refs"),
    countTable(ticketTransport, TICKETS_SUBJECT, "ticket_ref_counters"),
  ]);

  const after: LegacyBoardCounts = {
    tasks: afterTasks,
    tickets: afterTickets,
    updates: afterUpdates,
    stageHistory: afterStageHistory,
    dependencies: afterDeps,
    ticketLinks: afterTicketLinks,
    documents: afterDocs,
    columns: afterCols,
    tracks: afterTracks,
    deletedRefs: afterDeleted,
    refCounters: afterCounters,
  };

  return {
    skipped,
    sourcePath,
    tasksReport,
    ticketsReport,
    before: parsedBoard.counts,
    after,
  };
}
