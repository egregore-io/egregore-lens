import { humanDisplayName } from "@/lib/humanLabels";
import type { LensRow } from "@/threads/storage/transport";

export const TASKS_SUBJECT = "tasks";
export const TASKS_SCHEMA_SUBJECT = "tasks.schema";
export const TASKS_SCHEMA_MUTATION_ID = "tasks.schema.v1";
export const LEGACY_BOARD_IMPORTS_TABLE = "legacy_board_imports";

export const taskTables = [
  {
    name: "tasks",
    columns: [
      { name: "id", type: "TEXT", notNull: true },
      { name: "title", type: "TEXT", notNull: true },
      { name: "description", type: "TEXT", notNull: true, default: "" },
      { name: "project_id", type: "TEXT" },
      { name: "is_idea", type: "INTEGER", notNull: true, default: 0 },
      { name: "tags_json", type: "TEXT", notNull: true, default: "[]" },
      { name: "status", type: "TEXT", notNull: true, default: "todo" },
      { name: "priority", type: "TEXT", notNull: true, default: "medium" },
      { name: "assignee_json", type: "TEXT" },
      { name: "parent_id", type: "TEXT" },
      { name: "position", type: "INTEGER", notNull: true, default: 0 },
      { name: "blocked_reason", type: "TEXT" },
      { name: "planned_start", type: "INTEGER" },
      { name: "planned_end", type: "INTEGER" },
      { name: "estimate_minutes", type: "INTEGER" },
      { name: "due_at", type: "INTEGER" },
      { name: "status_changed_at", type: "INTEGER", notNull: true },
      { name: "assigned_at", type: "INTEGER" },
      { name: "completed_at", type: "INTEGER" },
      { name: "archived_at", type: "INTEGER" },
      { name: "archived_by", type: "TEXT" },
      { name: "archive_reason", type: "TEXT" },
      { name: "created_at", type: "INTEGER", notNull: true },
      { name: "updated_at", type: "INTEGER", notNull: true },
      { name: "revision", type: "INTEGER", notNull: true, default: 1 },
    ],
    unique: [["id"]],
  },
  {
    name: "task_dependencies",
    columns: [
      { name: "task_id", type: "TEXT", notNull: true },
      { name: "depends_on_task_id", type: "TEXT", notNull: true },
      { name: "created_at", type: "INTEGER", notNull: true },
    ],
    unique: [["task_id", "depends_on_task_id"]],
  },
  {
    name: "task_updates",
    columns: [
      { name: "id", type: "TEXT", notNull: true },
      { name: "task_id", type: "TEXT", notNull: true },
      { name: "kind", type: "TEXT", notNull: true },
      { name: "body", type: "TEXT", notNull: true, default: "" },
      { name: "findings_json", type: "TEXT" },
      { name: "author", type: "TEXT", notNull: true },
      { name: "source", type: "TEXT", notNull: true, default: "ui" },
      { name: "auto", type: "INTEGER", notNull: true, default: 0 },
      { name: "bus_message_id", type: "TEXT" },
      { name: "created_at", type: "INTEGER", notNull: true },
    ],
    unique: [["id"]],
  },
  {
    name: "task_stage_history",
    columns: [
      { name: "id", type: "TEXT", notNull: true },
      { name: "task_id", type: "TEXT", notNull: true },
      { name: "from_status", type: "TEXT" },
      { name: "to_status", type: "TEXT", notNull: true },
      { name: "event_kind", type: "TEXT", notNull: true },
      { name: "actor", type: "TEXT", notNull: true },
      { name: "at", type: "INTEGER", notNull: true },
    ],
    unique: [["id"]],
  },
  {
    name: "task_documents",
    columns: [
      { name: "id", type: "TEXT", notNull: true },
      { name: "task_id", type: "TEXT", notNull: true },
      { name: "kind", type: "TEXT", notNull: true },
      { name: "target", type: "TEXT", notNull: true },
      { name: "label", type: "TEXT", notNull: true, default: "" },
      { name: "created_by", type: "TEXT", notNull: true },
      { name: "created_at", type: "INTEGER", notNull: true },
    ],
    unique: [["id"], ["task_id", "target"]],
  },
  {
    name: "board_columns",
    columns: [
      { name: "scope", type: "TEXT", notNull: true },
      { name: "id", type: "TEXT", notNull: true },
      { name: "name", type: "TEXT", notNull: true },
      { name: "kind", type: "TEXT", notNull: true },
      { name: "colour", type: "TEXT", notNull: true, default: "" },
      { name: "position", type: "INTEGER", notNull: true, default: 0 },
      { name: "counts_in_metrics", type: "INTEGER", notNull: true, default: 1 },
      { name: "created_at", type: "INTEGER", notNull: true },
      { name: "updated_at", type: "INTEGER", notNull: true },
    ],
    unique: [["scope", "id"]],
  },
  {
    name: "board_column_scopes",
    columns: [
      { name: "scope", type: "TEXT", notNull: true },
      { name: "fallback_id", type: "TEXT", notNull: true },
      { name: "updated_at", type: "INTEGER", notNull: true },
    ],
    unique: [["scope"]],
  },
  {
    name: LEGACY_BOARD_IMPORTS_TABLE,
    columns: [
      { name: "entity_type", type: "TEXT", notNull: true },
      { name: "entity_id", type: "TEXT", notNull: true },
    ],
    unique: [["entity_type", "entity_id"]],
  },
] as const;

export type TaskPriority = "low" | "medium" | "high" | "urgent";
export type TaskUpdateKind =
  | "started"
  | "sent_to_review"
  | "held"
  | "passed"
  | "shipped"
  | "blocked"
  | "note"
  | "status_change"
  | "assignee_change";
export type TaskUpdateSource = "ui" | "cli" | "bus" | "auto";
export type TaskStageEventKind =
  | "created"
  | "started"
  | "sent_to_review"
  | "closed"
  | "stuck"
  | "stage_changed";
export type BoardColumnKind =
  | "not_started"
  | "active"
  | "waiting"
  | "review"
  | "done"
  | "dropped";

export interface TaskAssignee {
  readonly id?: string | null;
  readonly name: string;
  readonly kind?: string | null;
}

export interface TaskTicketContribution {
  readonly taskId: string;
  readonly refNumber: number | null;
  readonly kind: string;
  readonly trackId: string | null;
  readonly repo: string | null;
  readonly acceptanceCriteria: string;
  readonly reviewer: string | null;
}

export interface Task {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly projectId: string | null;
  readonly isIdea: boolean;
  readonly tags: readonly string[];
  readonly status: string;
  readonly priority: TaskPriority;
  readonly assignee: TaskAssignee | null;
  readonly parentId: string | null;
  readonly position: number;
  readonly blockedReason: string | null;
  readonly blockedBy: readonly string[];
  readonly plannedStart: number | null;
  readonly plannedEnd: number | null;
  readonly estimateMinutes: number | null;
  readonly dueAt: number | null;
  readonly statusChangedAt: number;
  readonly assignedAt: number | null;
  readonly completedAt: number | null;
  readonly archivedAt: number | null;
  readonly archivedBy: string | null;
  readonly archiveReason: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly revision: number;
  readonly lastActor: string | null;
  readonly lastUpdateText: string | null;
  readonly hasTicket: boolean;
  readonly ticket: TaskTicketContribution | null;
}

export interface TaskUpdate {
  readonly id: string;
  readonly taskId: string;
  readonly kind: TaskUpdateKind;
  readonly body: string;
  readonly findingsJson: string | null;
  readonly author: string;
  readonly source: TaskUpdateSource;
  readonly auto: boolean;
  readonly busMessageId: string | null;
  readonly createdAt: number;
}

export interface TaskStageHistoryEntry {
  readonly id: string;
  readonly taskId: string;
  readonly fromStatus: string | null;
  readonly toStatus: string;
  readonly eventKind: TaskStageEventKind;
  readonly actor: string;
  readonly at: number;
}

export interface TaskDocument {
  readonly id: string;
  readonly taskId: string;
  readonly kind: "file" | "url";
  readonly target: string;
  readonly label: string;
  readonly createdBy: string;
  readonly createdAt: number;
}

export interface BoardColumn {
  readonly scope: string;
  readonly id: string;
  readonly name: string;
  readonly kind: BoardColumnKind;
  readonly colour: string;
  readonly position: number;
  readonly countsInMetrics: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface CreateTaskInput {
  readonly id?: string;
  readonly title: string;
  readonly description?: string;
  readonly projectId?: string | null;
  readonly isIdea?: boolean;
  readonly tags?: readonly string[];
  readonly status?: string;
  readonly priority?: TaskPriority;
  readonly assignee?: TaskAssignee | null;
  readonly parentId?: string | null;
  readonly position?: number;
  readonly blockedReason?: string | null;
  readonly blockedBy?: readonly string[];
  readonly plannedStart?: number | null;
  readonly plannedEnd?: number | null;
  readonly estimateMinutes?: number | null;
  readonly dueAt?: number | null;
  readonly actor?: string;
  readonly mutationId?: string;
}

export interface UpdateTaskInput {
  readonly title?: string;
  readonly description?: string;
  readonly projectId?: string | null;
  readonly isIdea?: boolean;
  readonly tags?: readonly string[];
  readonly status?: string;
  readonly priority?: TaskPriority;
  readonly assignee?: TaskAssignee | null;
  readonly parentId?: string | null;
  readonly position?: number;
  readonly blockedReason?: string | null;
  readonly blockedBy?: readonly string[];
  readonly plannedStart?: number | null;
  readonly plannedEnd?: number | null;
  readonly estimateMinutes?: number | null;
  readonly dueAt?: number | null;
  readonly actor?: string;
  readonly note?: string;
  readonly mutationId?: string;
}

export interface TaskListOptions {
  readonly projectId?: string | null;
  readonly includeArchived?: boolean;
  readonly includeIdeas?: boolean;
  readonly status?: string;
  readonly tag?: string;
}

export interface TaskChangeEvent {
  readonly seq: number;
  readonly operation: string;
  readonly taskId?: string;
}

export function classifyStageEvent(toStatus: string, isCreate = false): TaskStageEventKind {
  if (isCreate) return "created";
  const norm = toStatus.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (norm === "in_progress" || norm === "active" || norm === "doing") return "started";
  if (norm === "in_review" || norm === "review") return "sent_to_review";
  if (norm === "done" || norm === "closed" || norm === "dropped" || norm === "cancelled") {
    return "closed";
  }
  if (norm === "blocked" || norm === "stuck" || norm === "waiting" || norm === "needs_oversight") {
    return "stuck";
  }
  return "stage_changed";
}

export function parseTagsJson(raw: unknown): string[] {
  if (typeof raw !== "string" || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const entry of parsed) {
      const clean = String(entry ?? "").trim();
      if (clean && !seen.has(clean)) {
        seen.add(clean);
        out.push(clean);
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function parseAssigneeJson(raw: unknown): TaskAssignee | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    const rawName = String(obj.name ?? obj.label ?? "").trim();
    const idText = typeof obj.id === "string" ? obj.id : null;
    const name = rawName ? humanDisplayName(rawName, "Column", idText) : "";
    if (!name) return null;
    return {
      id: typeof obj.id === "string" ? obj.id : null,
      name,
      kind: typeof obj.kind === "string" ? obj.kind : null,
    };
  } catch {
    return null;
  }
}

export function nullableString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function nullableNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function rowNumber(row: LensRow, key: string, fallback = 0): number {
  const value = row[key];
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}
