import { humanDisplayName } from "../lib/humanLabels";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import {
  LensStoreError,
  giveWay,
  type LensRow,
  type LensStoreTransport,
  type LensWriteOp,
} from "@/threads/storage/transport";
import {
  LEGACY_BOARD_IMPORTS_TABLE,
  TASKS_SUBJECT,
  classifyStageEvent,
  nullableString,
} from "@/tasks/core/schema";
import { TICKETS_SUBJECT } from "@/tickets/core/schema";
import {
  fingerprintParts,
  readTakeoverMark,
  runCoreTakeover,
  type CoreTakeoverReport,
  type LegacyReadResult,
  type UnreadableLegacyItem,
} from "./coreTakeover";

const READ_TRIES = 8;
const DELETE_IN_LIMIT = 256;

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
  const rawName = String(candidate.name ?? candidate.label ?? "").trim();
  const idText = typeof candidate.id === "string" ? candidate.id : null;
  const name = rawName ? humanDisplayName(rawName, "Column", idText) : "";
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
  const firstLine = body.trim().split(/\r?\n/, 1)[0]?.trim() ?? "";
  const stripped = firstLine.replace(/^status\s*:?\s+/i, "").trim();
  const arrowMatch = /^(.+?)\s*(?:->|→)\s*(.+)$/.exec(stripped);
  if (arrowMatch) {
    const fromStatus = arrowMatch[1].trim();
    const toStatus = arrowMatch[2].trim();
    if (fromStatus && toStatus) {
      return { fromStatus, toStatus };
    }
  }
  const toMatch = /\bto\s+([a-z0-9][a-z0-9 _-]*)$/i.exec(stripped);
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

    const hasTicketPart = refNumber !== null || projectId !== null;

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
    const archivedItems = Array.isArray(recordsObj.action_items) ? recordsObj.action_items : [];
    const firstActionItem =
      archivedItems.length > 0 &&
      archivedItems[0] &&
      typeof archivedItems[0] === "object" &&
      !Array.isArray(archivedItems[0])
        ? (archivedItems[0] as Record<string, unknown>)
        : null;
    const refFromRecords = toNullableInt(
      firstActionItem?.ref_number ??
        firstActionItem?.refNumber ??
        recordsObj.ref_number ??
        recordsObj.refNumber ??
        row.ref_number,
    );
    if (refFromRecords !== null && refFromRecords > maxTaskRef) {
      maxTaskRef = refFromRecords;
    }
    deletedRefRows.push({
      task_id: taskId,
      ref_number: refFromRecords,
      deleted_at: toEpochMs(
        recordsObj.deleted_at ??
          recordsObj.deletedAt ??
          firstActionItem?.deleted_at ??
          firstActionItem?.updated_at,
        0,
      ),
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

function buildDeleteInOps(table: string, col: string, ids: readonly string[]): LensWriteOp[] {
  const ops: LensWriteOp[] = [];
  for (let i = 0; i < ids.length; i += DELETE_IN_LIMIT) {
    const slice = ids.slice(i, i + DELETE_IN_LIMIT);
    if (slice.length === 0) continue;
    ops.push({
      table,
      op: "delete",
      filter: [{ col, op: "in", value: slice }],
    });
  }
  return ops;
}

async function readTableAllConsistent(
  transport: LensStoreTransport,
  subject: string,
  table: string,
): Promise<{ rows: LensRow[]; revision: number; bootEpoch: string } | null> {
  const rows: LensRow[] = [];
  let revision: number | null = null;
  let bootEpoch: string | null = null;
  for (;;) {
    const page = await transport.read({
      subject,
      table,
      limit: 2000,
      offset: rows.length,
      orderBy: [{ col: "insertion_order", dir: "asc" }],
    });
    if (revision === null) {
      revision = page.revision;
      bootEpoch = page.bootEpoch;
    } else if (page.revision !== revision || page.bootEpoch !== bootEpoch) {
      return null;
    }
    rows.push(...page.rows);
    if (!page.truncated || page.rows.length === 0) {
      return { rows, revision, bootEpoch: bootEpoch ?? "" };
    }
  }
}

async function readTablesConsistent(
  transport: LensStoreTransport,
  subject: string,
  tables: readonly string[],
): Promise<Record<string, LensRow[]>> {
  for (let attempt = 0; attempt < READ_TRIES; attempt++) {
    const results = await Promise.all(
      tables.map((table) => readTableAllConsistent(transport, subject, table)),
    );
    if (results.some((res) => res === null)) {
      await giveWay(attempt);
      continue;
    }
    const first = results[0];
    if (!first) {
      return {};
    }
    const consistent = results.every(
      (res) => res !== null && res.revision === first.revision && res.bootEpoch === first.bootEpoch,
    );
    if (!consistent) {
      await giveWay(attempt);
      continue;
    }
    const out: Record<string, LensRow[]> = {};
    tables.forEach((table, idx) => {
      out[table] = results[idx]?.rows ?? [];
    });
    return out;
  }
  throw new LensStoreError("stale_revision", `Failed to read consistent ${subject} snapshot for resync`);
}

function isExistingNewer(existing: LensRow, incoming: LensRow): boolean {
  const existingUpdated = toEpochMs(existing.updated_at, 0);
  const incomingUpdated = toEpochMs(incoming.updated_at, 0);
  if (existingUpdated !== incomingUpdated) {
    return existingUpdated > incomingUpdated;
  }
  return (toNullableInt(existing.revision) ?? 1) > (toNullableInt(incoming.revision) ?? 1);
}

interface ImportEntry {
  readonly entityType: string;
  readonly entityId: string;
}

function importKey(entityType: string, entityId: string): string {
  return `${entityType}\u0000${entityId}`;
}

function buildImportSet(rows: readonly LensRow[]): Set<string> {
  const out = new Set<string>();
  for (const row of rows) {
    const entityType = nullableString(row.entity_type);
    const entityId = nullableString(row.entity_id);
    if (entityType && entityId) {
      out.add(importKey(entityType, entityId));
    }
  }
  return out;
}

function buildDeleteImportOps(entries: readonly ImportEntry[]): LensWriteOp[] {
  const byType = new Map<string, string[]>();
  for (const entry of entries) {
    const list = byType.get(entry.entityType);
    if (list) list.push(entry.entityId);
    else byType.set(entry.entityType, [entry.entityId]);
  }
  const ops: LensWriteOp[] = [];
  for (const [entityType, ids] of byType) {
    for (let i = 0; i < ids.length; i += DELETE_IN_LIMIT) {
      const slice = ids.slice(i, i + DELETE_IN_LIMIT);
      if (slice.length === 0) continue;
      ops.push({
        table: LEGACY_BOARD_IMPORTS_TABLE,
        op: "delete",
        filter: [
          { col: "entity_type", op: "eq", value: entityType },
          { col: "entity_id", op: "in", value: slice },
        ],
      });
    }
  }
  return ops;
}

function collectTaskImportRows(data: ParsedLegacyBoard): LensRow[] {
  const rows: LensRow[] = [];
  for (const row of data.taskRows) {
    rows.push({ entity_type: "task", entity_id: String(row.id) });
  }
  for (const row of data.dependencyRows) {
    rows.push({
      entity_type: "task_dependency",
      entity_id: importKey(String(row.task_id), String(row.depends_on_task_id)),
    });
  }
  for (const row of data.taskUpdateRows) {
    rows.push({ entity_type: "task_update", entity_id: String(row.id) });
  }
  for (const row of data.stageHistoryRows) {
    rows.push({ entity_type: "task_stage_history", entity_id: String(row.id) });
  }
  for (const row of data.documentRows) {
    rows.push({ entity_type: "task_document", entity_id: String(row.id) });
  }
  for (const row of data.columnRows) {
    rows.push({
      entity_type: "board_column",
      entity_id: importKey(String(row.scope), String(row.id)),
    });
  }
  for (const row of data.columnScopeRows) {
    rows.push({ entity_type: "board_column_scope", entity_id: String(row.scope) });
  }
  return rows;
}

function collectTicketImportRows(data: ParsedLegacyBoard): LensRow[] {
  const rows: LensRow[] = [];
  for (const row of data.ticketRows) {
    rows.push({ entity_type: "ticket", entity_id: String(row.task_id) });
  }
  for (const row of data.ticketLinkRows) {
    rows.push({ entity_type: "ticket_link", entity_id: String(row.id) });
  }
  for (const row of data.trackRows) {
    rows.push({ entity_type: "project_track", entity_id: String(row.id) });
  }
  return rows;
}

function shouldDeleteMissing(
  entityType: string,
  entityId: string,
  existing: LensRow,
  importedIds: ReadonlySet<string>,
  prevCompletedAt: number,
  legacyDeletedAt: number | undefined,
): boolean {
  const wasImported = importedIds.has(importKey(entityType, entityId));
  if (!wasImported && legacyDeletedAt === undefined) {
    return false;
  }
  const createdAt = toEpochMs(existing.created_at, 0);
  const updatedAt = toEpochMs(existing.updated_at, createdAt);
  if (updatedAt > prevCompletedAt) {
    return false;
  }
  if (legacyDeletedAt !== undefined && legacyDeletedAt > 0 && updatedAt > legacyDeletedAt) {
    return false;
  }
  return true;
}

function isSuppressedByNewStoreDeletion(
  incoming: LensRow,
  existingDeletedRow: LensRow | undefined,
): boolean {
  if (!existingDeletedRow) return false;
  const deletedAt = toEpochMs(existingDeletedRow.deleted_at, 0);
  if (deletedAt === 0) return true;
  const incomingUpdated = toEpochMs(incoming.updated_at, 0);
  return incomingUpdated <= deletedAt;
}

function collectLocalChildTaskIds(
  taskTables: Record<string, LensRow[]>,
  taskImportedIds: ReadonlySet<string>,
  ticketTables: Record<string, LensRow[]>,
  ticketImportedIds: ReadonlySet<string>,
): Set<string> {
  const local = new Set<string>();
  for (const row of taskTables.task_documents ?? []) {
    const id = nullableString(row.id);
    const tid = nullableString(row.task_id);
    if (id && tid && !taskImportedIds.has(importKey("task_document", id))) local.add(tid);
  }
  for (const row of taskTables.task_updates ?? []) {
    const id = nullableString(row.id);
    const tid = nullableString(row.task_id);
    if (id && tid && !taskImportedIds.has(importKey("task_update", id))) local.add(tid);
  }
  for (const row of taskTables.task_dependencies ?? []) {
    const tid = nullableString(row.task_id);
    const depId = nullableString(row.depends_on_task_id);
    if (tid && depId && !taskImportedIds.has(importKey("task_dependency", importKey(tid, depId)))) {
      local.add(tid);
      local.add(depId);
    }
  }
  for (const row of ticketTables.ticket_reviews ?? []) {
    const tid = nullableString(row.task_id);
    if (tid) local.add(tid);
  }
  for (const row of ticketTables.ticket_links ?? []) {
    const id = nullableString(row.id);
    const srcId = nullableString(row.source_task_id);
    const tgtId = nullableString(row.target_task_id);
    if (id && srcId && !ticketImportedIds.has(importKey("ticket_link", id))) {
      local.add(srcId);
      if (tgtId) local.add(tgtId);
    }
  }
  return local;
}

async function buildTaskResyncOps(
  data: ParsedLegacyBoard,
  taskTransport: LensStoreTransport,
  ticketTransport: LensStoreTransport,
): Promise<{ ops: LensWriteOp[]; importedCount: number }> {
  const [{ mark: prevMark }, { mark: prevTicketMark }, existingTaskTables, existingTicketTables] = await Promise.all([
    readTakeoverMark(taskTransport, TASKS_SUBJECT, "tasks"),
    readTakeoverMark(ticketTransport, TICKETS_SUBJECT, "tickets"),
    readTablesConsistent(taskTransport, TASKS_SUBJECT, [
      "tasks",
      "task_dependencies",
      "task_updates",
      "task_stage_history",
      "task_documents",
      "board_columns",
      "board_column_scopes",
      LEGACY_BOARD_IMPORTS_TABLE,
    ]),
    readTablesConsistent(ticketTransport, TICKETS_SUBJECT, [
      "project_tickets",
      "ticket_links",
      "ticket_reviews",
      "deleted_ticket_refs",
      LEGACY_BOARD_IMPORTS_TABLE,
    ]),
  ]);
  const prevCompletedAt = prevMark?.completedAt ?? 0;
  const prevTicketCompletedAt = prevTicketMark?.completedAt ?? 0;
  const ticketImportedIds = buildImportSet(existingTicketTables[LEGACY_BOARD_IMPORTS_TABLE]);
  const existingTicketsById = new Map<string, LensRow>();
  for (const row of existingTicketTables.project_tickets) {
    const tid = nullableString(row.task_id);
    if (tid) existingTicketsById.set(tid, row);
  }
  const incomingTicketsById = new Map<string, LensRow>();
  for (const row of data.ticketRows) {
    const tid = nullableString(row.task_id);
    if (tid) incomingTicketsById.set(tid, row);
  }
  const importedIds = buildImportSet(existingTaskTables[LEGACY_BOARD_IMPORTS_TABLE]);
  const importsToAdd: LensRow[] = [];
  const importsToDelete: ImportEntry[] = [];
  const recordImport = (entityType: string, entityId: string) => {
    const key = importKey(entityType, entityId);
    if (!importedIds.has(key)) {
      importedIds.add(key);
      importsToAdd.push({ entity_type: entityType, entity_id: entityId });
    }
  };
  const removeImport = (entityType: string, entityId: string) => {
    const key = importKey(entityType, entityId);
    if (importedIds.has(key)) {
      importedIds.delete(key);
      importsToDelete.push({ entityType, entityId });
    }
  };

  const existingTasks = new Map<string, LensRow>();
  for (const row of existingTaskTables.tasks) {
    const id = nullableString(row.id);
    if (id) existingTasks.set(id, row);
  }
  const existingDeletedById = new Map<string, LensRow>();
  for (const row of existingTicketTables.deleted_ticket_refs) {
    const id = nullableString(row.task_id);
    if (id) existingDeletedById.set(id, row);
  }
  const legacyDeletedAtById = new Map<string, number>();
  for (const row of data.deletedRefRows) {
    const id = nullableString(row.task_id);
    if (id) legacyDeletedAtById.set(id, toEpochMs(row.deleted_at, 0));
  }

  const localChildTaskIds = collectLocalChildTaskIds(
    existingTaskTables,
    importedIds,
    existingTicketTables,
    ticketImportedIds,
  );
  const incomingTaskIds = new Set<string>();
  const suppressedTaskIds = new Set<string>();
  const protectedTaskIds = new Set<string>();
  const detachedTaskIds = new Set<string>();
  const tasksToUpsert: LensRow[] = [];

  for (const incoming of data.taskRows) {
    const id = String(incoming.id);
    incomingTaskIds.add(id);
    const existing = existingTasks.get(id);
    if (!existing && isSuppressedByNewStoreDeletion(incoming, existingDeletedById.get(id))) {
      suppressedTaskIds.add(id);
      continue;
    }
    const existingTicket = existingTicketsById.get(id);
    const incomingTicket = incomingTicketsById.get(id);
    const ticketIsNewer = Boolean(existingTicket && incomingTicket && isExistingNewer(existingTicket, incomingTicket));
    if (existing && (isExistingNewer(existing, incoming) || ticketIsNewer || localChildTaskIds.has(id))) {
      protectedTaskIds.add(id);
      detachedTaskIds.add(id);
      removeImport("task", id);
      continue;
    }
    tasksToUpsert.push(incoming);
    recordImport("task", id);
  }

  const deletedTaskIds: string[] = [];
  for (const [id, existing] of existingTasks) {
    if (incomingTaskIds.has(id)) continue;
    const existingTicket = existingTicketsById.get(id);
    const incomingTicket = incomingTicketsById.get(id);
    const ticketProtected = Boolean(
      existingTicket &&
        (incomingTicket
          ? isExistingNewer(existingTicket, incomingTicket)
          : !shouldDeleteMissing(
              "ticket",
              id,
              existingTicket,
              ticketImportedIds,
              prevTicketCompletedAt,
              legacyDeletedAtById.get(id),
            )),
    );
    if (
      !ticketProtected &&
      !localChildTaskIds.has(id) &&
      shouldDeleteMissing("task", id, existing, importedIds, prevCompletedAt, legacyDeletedAtById.get(id))
    ) {
      deletedTaskIds.push(id);
      removeImport("task", id);
    } else {
      protectedTaskIds.add(id);
      detachedTaskIds.add(id);
      removeImport("task", id);
    }
  }
  const deletedTaskIdSet = new Set(deletedTaskIds);

  const ops: LensWriteOp[] = [];
  const pushUpsert = (table: string, conflictColumns: string[], rows: LensRow[]) => {
    const op = buildUpsertOp(table, conflictColumns, rows);
    if (op) ops.push(op);
  };

  pushUpsert("tasks", ["id"], tasksToUpsert);
  ops.push(...buildDeleteInOps("task_dependencies", "task_id", deletedTaskIds));
  ops.push(...buildDeleteInOps("task_dependencies", "depends_on_task_id", deletedTaskIds));
  ops.push(...buildDeleteInOps("task_updates", "task_id", deletedTaskIds));
  ops.push(...buildDeleteInOps("task_stage_history", "task_id", deletedTaskIds));
  ops.push(...buildDeleteInOps("task_documents", "task_id", deletedTaskIds));
  ops.push(...buildDeleteInOps("tasks", "id", deletedTaskIds));

  // Dependencies
  const legacyDepKeys = new Set<string>();
  const depsToUpsert: LensRow[] = [];
  for (const row of data.dependencyRows) {
    const tid = String(row.task_id);
    const depId = String(row.depends_on_task_id);
    const depKey = importKey(tid, depId);
    legacyDepKeys.add(depKey);
    if (suppressedTaskIds.has(tid) || suppressedTaskIds.has(depId)) continue;
    if (protectedTaskIds.has(tid)) continue;
    depsToUpsert.push(row);
    recordImport("task_dependency", depKey);
  }
  pushUpsert("task_dependencies", ["task_id", "depends_on_task_id"], depsToUpsert);
  for (const existing of existingTaskTables.task_dependencies) {
    const tid = String(existing.task_id);
    const depId = String(existing.depends_on_task_id);
    const depKey = importKey(tid, depId);
    if (deletedTaskIdSet.has(tid) || deletedTaskIdSet.has(depId)) {
      removeImport("task_dependency", depKey);
      continue;
    }
    if (protectedTaskIds.has(tid)) {
      if (detachedTaskIds.has(tid)) removeImport("task_dependency", depKey);
      continue;
    }
    if (legacyDepKeys.has(depKey)) continue;
    if (importedIds.has(importKey("task_dependency", depKey)) && toEpochMs(existing.created_at, 0) <= prevCompletedAt) {
      removeImport("task_dependency", depKey);
      ops.push({
        table: "task_dependencies",
        op: "delete",
        filter: [
          { col: "task_id", op: "eq", value: tid },
          { col: "depends_on_task_id", op: "eq", value: depId },
        ],
      });
    }
  }

  // Updates
  const legacyUpdateIds = new Set<string>();
  const updatesToUpsert: LensRow[] = [];
  for (const row of data.taskUpdateRows) {
    const id = String(row.id);
    const tid = String(row.task_id);
    legacyUpdateIds.add(id);
    if (suppressedTaskIds.has(tid)) continue;
    updatesToUpsert.push(row);
    recordImport("task_update", id);
  }
  pushUpsert("task_updates", ["id"], updatesToUpsert);
  const updateIdsToDelete: string[] = [];
  for (const existing of existingTaskTables.task_updates) {
    const id = String(existing.id);
    const tid = String(existing.task_id);
    if (deletedTaskIdSet.has(tid)) {
      removeImport("task_update", id);
      continue;
    }
    if (protectedTaskIds.has(tid)) {
      if (detachedTaskIds.has(tid)) removeImport("task_update", id);
      continue;
    }
    if (legacyUpdateIds.has(id)) continue;
    if (importedIds.has(importKey("task_update", id)) && toEpochMs(existing.created_at, 0) <= prevCompletedAt) {
      removeImport("task_update", id);
      updateIdsToDelete.push(id);
    }
  }
  ops.push(...buildDeleteInOps("task_updates", "id", updateIdsToDelete));

  // Stage history (only delete imported migrated entries missing from legacy)
  const legacyHistoryIds = new Set<string>();
  const historyToUpsert: LensRow[] = [];
  for (const row of data.stageHistoryRows) {
    const id = String(row.id);
    const tid = String(row.task_id);
    legacyHistoryIds.add(id);
    if (suppressedTaskIds.has(tid)) continue;
    historyToUpsert.push(row);
    recordImport("task_stage_history", id);
  }
  pushUpsert("task_stage_history", ["id"], historyToUpsert);
  const historyIdsToDelete: string[] = [];
  for (const existing of existingTaskTables.task_stage_history) {
    const id = String(existing.id);
    const tid = String(existing.task_id);
    if (deletedTaskIdSet.has(tid)) {
      removeImport("task_stage_history", id);
      continue;
    }
    if (protectedTaskIds.has(tid)) {
      if (detachedTaskIds.has(tid)) removeImport("task_stage_history", id);
      continue;
    }
    if (legacyHistoryIds.has(id)) continue;
    if (importedIds.has(importKey("task_stage_history", id)) && toEpochMs(existing.at, 0) <= prevCompletedAt) {
      removeImport("task_stage_history", id);
      historyIdsToDelete.push(id);
    }
  }
  ops.push(...buildDeleteInOps("task_stage_history", "id", historyIdsToDelete));

  // Documents
  const legacyDocIds = new Set<string>();
  const docsToUpsert: LensRow[] = [];
  for (const row of data.documentRows) {
    const id = String(row.id);
    const tid = String(row.task_id);
    legacyDocIds.add(id);
    if (suppressedTaskIds.has(tid)) continue;
    if (protectedTaskIds.has(tid)) continue;
    docsToUpsert.push(row);
    recordImport("task_document", id);
  }
  pushUpsert("task_documents", ["id"], docsToUpsert);
  const docIdsToDelete: string[] = [];
  for (const existing of existingTaskTables.task_documents) {
    const id = String(existing.id);
    const tid = String(existing.task_id);
    if (deletedTaskIdSet.has(tid)) {
      removeImport("task_document", id);
      continue;
    }
    if (protectedTaskIds.has(tid)) {
      if (detachedTaskIds.has(tid)) removeImport("task_document", id);
      continue;
    }
    if (legacyDocIds.has(id)) continue;
    if (importedIds.has(importKey("task_document", id)) && toEpochMs(existing.created_at, 0) <= prevCompletedAt) {
      removeImport("task_document", id);
      docIdsToDelete.push(id);
    }
  }
  ops.push(...buildDeleteInOps("task_documents", "id", docIdsToDelete));

  // Columns
  const existingColumns = new Map<string, LensRow>();
  for (const row of existingTaskTables.board_columns) {
    existingColumns.set(importKey(String(row.scope), String(row.id)), row);
  }
  const legacyColumnKeys = new Set<string>();
  const colsToUpsert: LensRow[] = [];
  for (const row of data.columnRows) {
    const key = importKey(String(row.scope), String(row.id));
    legacyColumnKeys.add(key);
    const existing = existingColumns.get(key);
    if (existing && isExistingNewer(existing, row)) {
      removeImport("board_column", key);
      continue;
    }
    colsToUpsert.push(row);
    recordImport("board_column", key);
  }
  pushUpsert("board_columns", ["scope", "id"], colsToUpsert);
  for (const [key, existing] of existingColumns) {
    if (legacyColumnKeys.has(key)) continue;
    if (shouldDeleteMissing("board_column", key, existing, importedIds, prevCompletedAt, undefined)) {
      removeImport("board_column", key);
      ops.push({
        table: "board_columns",
        op: "delete",
        filter: [
          { col: "scope", op: "eq", value: String(existing.scope) },
          { col: "id", op: "eq", value: String(existing.id) },
        ],
      });
    } else {
      removeImport("board_column", key);
    }
  }

  // Column scopes
  const existingScopes = new Map<string, LensRow>();
  for (const row of existingTaskTables.board_column_scopes) {
    existingScopes.set(String(row.scope), row);
  }
  const legacyScopeKeys = new Set<string>();
  const scopesToUpsert: LensRow[] = [];
  for (const row of data.columnScopeRows) {
    const scope = String(row.scope);
    legacyScopeKeys.add(scope);
    const existing = existingScopes.get(scope);
    if (existing && isExistingNewer(existing, row)) {
      removeImport("board_column_scope", scope);
      continue;
    }
    scopesToUpsert.push(row);
    recordImport("board_column_scope", scope);
  }
  pushUpsert("board_column_scopes", ["scope"], scopesToUpsert);
  const scopesToDelete: string[] = [];
  for (const [scope, existing] of existingScopes) {
    if (legacyScopeKeys.has(scope)) continue;
    if (!importedIds.has(importKey("board_column_scope", scope))) continue;
    removeImport("board_column_scope", scope);
    if (toEpochMs(existing.updated_at, 0) <= prevCompletedAt) {
      scopesToDelete.push(scope);
    }
  }
  ops.push(...buildDeleteInOps("board_column_scopes", "scope", scopesToDelete));

  pushUpsert(LEGACY_BOARD_IMPORTS_TABLE, ["entity_type", "entity_id"], importsToAdd);
  ops.push(...buildDeleteImportOps(importsToDelete));

  return { ops, importedCount: tasksToUpsert.length };
}

async function buildTicketResyncOps(
  data: ParsedLegacyBoard,
  taskTransport: LensStoreTransport,
  ticketTransport: LensStoreTransport,
): Promise<{ ops: LensWriteOp[]; importedCount: number }> {
  const [{ mark: prevMark }, { mark: prevTaskMark }, existingTables, existingTaskTables] = await Promise.all([
    readTakeoverMark(ticketTransport, TICKETS_SUBJECT, "tickets"),
    readTakeoverMark(taskTransport, TASKS_SUBJECT, "tasks"),
    readTablesConsistent(ticketTransport, TICKETS_SUBJECT, [
      "project_tickets",
      "ticket_links",
      "ticket_reviews",
      "project_tracks",
      "ticket_ref_counters",
      "deleted_ticket_refs",
      LEGACY_BOARD_IMPORTS_TABLE,
    ]),
    readTablesConsistent(taskTransport, TASKS_SUBJECT, [
      "tasks",
      "task_dependencies",
      "task_updates",
      "task_documents",
      LEGACY_BOARD_IMPORTS_TABLE,
    ]),
  ]);
  const prevCompletedAt = prevMark?.completedAt ?? 0;
  const prevTaskCompletedAt = prevTaskMark?.completedAt ?? 0;
  const taskImportedIds = buildImportSet(existingTaskTables[LEGACY_BOARD_IMPORTS_TABLE]);
  const existingTasksById = new Map<string, LensRow>();
  for (const row of existingTaskTables.tasks) {
    const id = nullableString(row.id);
    if (id) existingTasksById.set(id, row);
  }
  const incomingTasksById = new Map<string, LensRow>();
  for (const row of data.taskRows) {
    const id = nullableString(row.id);
    if (id) incomingTasksById.set(id, row);
  }
  const importedIds = buildImportSet(existingTables[LEGACY_BOARD_IMPORTS_TABLE]);
  const importsToAdd: LensRow[] = [];
  const importsToDelete: ImportEntry[] = [];
  const recordImport = (entityType: string, entityId: string) => {
    const key = importKey(entityType, entityId);
    if (!importedIds.has(key)) {
      importedIds.add(key);
      importsToAdd.push({ entity_type: entityType, entity_id: entityId });
    }
  };
  const removeImport = (entityType: string, entityId: string) => {
    const key = importKey(entityType, entityId);
    if (importedIds.has(key)) {
      importedIds.delete(key);
      importsToDelete.push({ entityType, entityId });
    }
  };

  const existingTickets = new Map<string, LensRow>();
  for (const row of existingTables.project_tickets) {
    const tid = nullableString(row.task_id);
    if (tid) existingTickets.set(tid, row);
  }
  const existingDeletedById = new Map<string, LensRow>();
  for (const row of existingTables.deleted_ticket_refs) {
    const tid = nullableString(row.task_id);
    if (tid) existingDeletedById.set(tid, row);
  }
  const legacyDeletedAtById = new Map<string, number>();
  for (const row of data.deletedRefRows) {
    const tid = nullableString(row.task_id);
    if (tid) legacyDeletedAtById.set(tid, toEpochMs(row.deleted_at, 0));
  }

  const localChildTaskIds = collectLocalChildTaskIds(
    existingTaskTables,
    taskImportedIds,
    existingTables,
    importedIds,
  );
  const incomingTicketIds = new Set<string>();
  const suppressedTicketIds = new Set<string>();
  const protectedTicketIds = new Set<string>();
  const detachedTicketIds = new Set<string>();
  const ticketsToUpsert: LensRow[] = [];

  for (const incoming of data.ticketRows) {
    const tid = String(incoming.task_id);
    incomingTicketIds.add(tid);
    const existing = existingTickets.get(tid);
    if (!existing && isSuppressedByNewStoreDeletion(incoming, existingDeletedById.get(tid))) {
      suppressedTicketIds.add(tid);
      continue;
    }
    const existingTask = existingTasksById.get(tid);
    const incomingTask = incomingTasksById.get(tid);
    const taskIsNewer = Boolean(existingTask && incomingTask && isExistingNewer(existingTask, incomingTask));
    if (existing && (isExistingNewer(existing, incoming) || taskIsNewer || localChildTaskIds.has(tid))) {
      protectedTicketIds.add(tid);
      detachedTicketIds.add(tid);
      removeImport("ticket", tid);
      continue;
    }
    ticketsToUpsert.push(incoming);
    recordImport("ticket", tid);
  }

  const deletedTicketIds: string[] = [];
  for (const [tid, existing] of existingTickets) {
    if (incomingTicketIds.has(tid)) continue;
    const existingTask = existingTasksById.get(tid);
    const incomingTask = incomingTasksById.get(tid);
    const taskProtected = Boolean(
      existingTask &&
        (incomingTask
          ? isExistingNewer(existingTask, incomingTask)
          : !shouldDeleteMissing(
              "task",
              tid,
              existingTask,
              taskImportedIds,
              prevTaskCompletedAt,
              legacyDeletedAtById.get(tid),
            )),
    );
    if (
      !taskProtected &&
      !localChildTaskIds.has(tid) &&
      shouldDeleteMissing("ticket", tid, existing, importedIds, prevCompletedAt, legacyDeletedAtById.get(tid))
    ) {
      deletedTicketIds.push(tid);
      removeImport("ticket", tid);
    } else {
      protectedTicketIds.add(tid);
      detachedTicketIds.add(tid);
      removeImport("ticket", tid);
    }
  }
  const deletedTicketIdSet = new Set(deletedTicketIds);

  const ops: LensWriteOp[] = [];
  const pushUpsert = (table: string, conflictColumns: string[], rows: LensRow[]) => {
    const op = buildUpsertOp(table, conflictColumns, rows);
    if (op) ops.push(op);
  };

  pushUpsert("project_tickets", ["task_id"], ticketsToUpsert);
  ops.push(...buildDeleteInOps("ticket_links", "source_task_id", deletedTicketIds));
  ops.push(...buildDeleteInOps("ticket_links", "target_task_id", deletedTicketIds));
  ops.push(...buildDeleteInOps("ticket_reviews", "task_id", deletedTicketIds));
  ops.push(...buildDeleteInOps("project_tickets", "task_id", deletedTicketIds));

  // Ticket links
  const legacyLinkIds = new Set<string>();
  const linksToUpsert: LensRow[] = [];
  for (const row of data.ticketLinkRows) {
    const id = String(row.id);
    const srcId = String(row.source_task_id);
    const tgtId = nullableString(row.target_task_id);
    legacyLinkIds.add(id);
    if (suppressedTicketIds.has(srcId) || (tgtId !== null && suppressedTicketIds.has(tgtId))) {
      continue;
    }
    if (protectedTicketIds.has(srcId)) continue;
    linksToUpsert.push(row);
    recordImport("ticket_link", id);
  }
  pushUpsert("ticket_links", ["id"], linksToUpsert);
  const linkIdsToDelete: string[] = [];
  for (const existing of existingTables.ticket_links) {
    const id = String(existing.id);
    const srcId = String(existing.source_task_id);
    const tgtId = nullableString(existing.target_task_id);
    if (
      deletedTicketIdSet.has(srcId) ||
      (tgtId !== null && deletedTicketIdSet.has(tgtId))
    ) {
      removeImport("ticket_link", id);
      continue;
    }
    if (protectedTicketIds.has(srcId)) {
      if (detachedTicketIds.has(srcId)) removeImport("ticket_link", id);
      continue;
    }
    if (legacyLinkIds.has(id)) {
      continue;
    }
    if (importedIds.has(importKey("ticket_link", id)) && toEpochMs(existing.created_at, 0) <= prevCompletedAt) {
      removeImport("ticket_link", id);
      linkIdsToDelete.push(id);
    }
  }
  ops.push(...buildDeleteInOps("ticket_links", "id", linkIdsToDelete));

  // Tracks
  const existingTracks = new Map<string, LensRow>();
  for (const row of existingTables.project_tracks) {
    const id = nullableString(row.id);
    if (id) existingTracks.set(id, row);
  }
  const legacyTrackIds = new Set<string>();
  const tracksToUpsert: LensRow[] = [];
  for (const row of data.trackRows) {
    const id = String(row.id);
    legacyTrackIds.add(id);
    const existing = existingTracks.get(id);
    if (existing && isExistingNewer(existing, row)) {
      removeImport("project_track", id);
      continue;
    }
    tracksToUpsert.push(row);
    recordImport("project_track", id);
  }
  pushUpsert("project_tracks", ["id"], tracksToUpsert);
  const trackIdsToDelete: string[] = [];
  for (const [id, existing] of existingTracks) {
    if (legacyTrackIds.has(id)) continue;
    if (shouldDeleteMissing("project_track", id, existing, importedIds, prevCompletedAt, undefined)) {
      removeImport("project_track", id);
      trackIdsToDelete.push(id);
    } else {
      removeImport("project_track", id);
    }
  }
  ops.push(...buildDeleteInOps("project_tracks", "id", trackIdsToDelete));

  // Counters (monotonic: never decrease a counter on resync)
  const existingCounters = new Map<string, number>();
  for (const row of existingTables.ticket_ref_counters) {
    existingCounters.set(String(row.name), toNullableInt(row.value) ?? 0);
  }
  const countersToUpsert: LensRow[] = [];
  for (const row of data.counterRows) {
    const name = String(row.name);
    const incomingVal = Math.max(0, toNullableInt(row.value) ?? 0);
    const existingVal = existingCounters.get(name) ?? 0;
    if (incomingVal > existingVal) {
      countersToUpsert.push({ name, value: incomingVal });
    }
  }
  pushUpsert("ticket_ref_counters", ["name"], countersToUpsert);

  // Deleted ticket refs (monotonic tombstones: merge, never drop existing)
  const deletedRefsToUpsert: LensRow[] = [];
  for (const row of data.deletedRefRows) {
    const tid = String(row.task_id);
    const existing = existingDeletedById.get(tid);
    const incomingRef = toNullableInt(row.ref_number);
    const existingRef = existing ? toNullableInt(existing.ref_number) : null;
    const incomingDeletedAt = toEpochMs(row.deleted_at, 0);
    const existingDeletedAt = existing ? toEpochMs(existing.deleted_at, 0) : 0;
    if (
      !existing ||
      (incomingRef !== null && incomingRef !== existingRef) ||
      incomingDeletedAt > existingDeletedAt
    ) {
      deletedRefsToUpsert.push({
        task_id: tid,
        ref_number: incomingRef ?? existingRef,
        deleted_at: Math.max(incomingDeletedAt, existingDeletedAt),
      });
    }
  }
  pushUpsert("deleted_ticket_refs", ["task_id"], deletedRefsToUpsert);

  pushUpsert(LEGACY_BOARD_IMPORTS_TABLE, ["entity_type", "entity_id"], importsToAdd);
  ops.push(...buildDeleteImportOps(importsToDelete));

  return { ops, importedCount: ticketsToUpsert.length };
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

export interface TakeoverLegacyTasksOptions {
  readonly dataHome?: string;
  readonly legacyDbPath?: string;
  readonly taskTransport: LensStoreTransport;
  readonly ticketTransport?: LensStoreTransport;
  readonly now?: () => number;
}

function buildInitialTaskOps(data: ParsedLegacyBoard): { ops: LensWriteOp[]; importedCount: number } {
  const ops = [
    buildUpsertOp("tasks", ["id"], data.taskRows),
    buildUpsertOp("task_dependencies", ["task_id", "depends_on_task_id"], data.dependencyRows),
    buildUpsertOp("task_updates", ["id"], data.taskUpdateRows),
    buildUpsertOp("task_stage_history", ["id"], data.stageHistoryRows),
    buildUpsertOp("task_documents", ["id"], data.documentRows),
    buildUpsertOp("board_columns", ["scope", "id"], data.columnRows),
    buildUpsertOp("board_column_scopes", ["scope"], data.columnScopeRows),
    buildUpsertOp(LEGACY_BOARD_IMPORTS_TABLE, ["entity_type", "entity_id"], collectTaskImportRows(data)),
  ].filter((op): op is LensWriteOp => op !== null);
  return { ops, importedCount: data.taskRows.length };
}

/**
 * First-boot read-only takeover of legacy Action Board task tables without
 * requiring the Project Management ticket store. If a previous tasks mark
 * already exists and `ticketTransport` is absent, resync is deferred until
 * full two-sided `takeoverLegacyBoard` runs so protected edits stay safe.
 */
export async function takeoverLegacyTasks(
  options: TakeoverLegacyTasksOptions,
): Promise<CoreTakeoverReport> {
  const { dataHome, legacyDbPath, taskTransport, ticketTransport, now } = options;
  const sourcePath = resolveLegacyDbPath(dataHome, legacyDbPath);
  if (!sourcePath) {
    return {
      kind: "tasks",
      status: "empty",
      fingerprint: "",
      importedCount: 0,
      unreadable: [],
      notice: null,
    };
  }
  const parsed = readLegacyBoard(sourcePath);
  if (!ticketTransport) {
    const { mark: existingMark } = await readTakeoverMark(taskTransport, TASKS_SUBJECT, "tasks");
    if (existingMark) {
      return {
        kind: "tasks",
        status: "unchanged",
        fingerprint: existingMark.fingerprint,
        importedCount: 0,
        unreadable: existingMark.unreadable,
        notice: null,
      };
    }
  }
  return runCoreTakeover<ParsedLegacyBoard | null>(
    taskTransport,
    dataHome ?? "",
    {
      kind: "tasks",
      subject: TASKS_SUBJECT,
      readLegacy(): LegacyReadResult<ParsedLegacyBoard | null> {
        return {
          found: true,
          fingerprint: parsed.taskFingerprint,
          data: parsed,
          unreadable: parsed.taskUnreadable,
        };
      },
      async toOps(data, ctx) {
        if (!data) return { ops: [], importedCount: 0 };
        if (ctx.isResync && ticketTransport) {
          return buildTaskResyncOps(data, taskTransport, ticketTransport);
        }
        return buildInitialTaskOps(data);
      },
    },
    { now },
  );
}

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
      async toOps(data, ctx) {
        if (!data) return { ops: [], importedCount: 0 };
        if (ctx.isResync) {
          return buildTaskResyncOps(data, taskTransport, ticketTransport);
        }
        return buildInitialTaskOps(data);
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
      async toOps(data, ctx) {
        if (!data) return { ops: [], importedCount: 0 };
        if (ctx.isResync) {
          return buildTicketResyncOps(data, taskTransport, ticketTransport);
        }
        const ops = [
          buildUpsertOp("project_tickets", ["task_id"], data.ticketRows),
          buildUpsertOp("ticket_links", ["id"], data.ticketLinkRows),
          buildUpsertOp("project_tracks", ["id"], data.trackRows),
          buildUpsertOp("ticket_ref_counters", ["name"], data.counterRows),
          buildUpsertOp("deleted_ticket_refs", ["task_id"], data.deletedRefRows),
          buildUpsertOp(LEGACY_BOARD_IMPORTS_TABLE, ["entity_type", "entity_id"], collectTicketImportRows(data)),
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
