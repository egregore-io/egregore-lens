import { randomUUID } from "node:crypto";
import {
  LensStoreError,
  WRITE_TRIES,
  giveWay,
  type LensRow,
  type LensStoreTransport,
  type LensWriteOp,
} from "@/threads/storage/transport";
import {
  TASKS_SUBJECT,
  classifyStageEvent,
  nullableNumber,
  nullableString,
  parseAssigneeJson,
  parseTagsJson,
  rowNumber,
  type BoardColumn,
  type BoardColumnKind,
  type CreateTaskInput,
  type Task,
  type TaskChangeEvent,
  type TaskDocument,
  type TaskListOptions,
  type TaskPriority,
  type TaskStageHistoryEntry,
  type TaskTicketContribution,
  type TaskUpdate,
  type TaskUpdateKind,
  type TaskUpdateSource,
  type UpdateTaskInput,
} from "./schema";

export type TicketContributor = (taskId: string) => TaskTicketContribution | null;

export interface TaskService {
  start(): void;
  stop(): void;
  invalidate(): void;
  setTicketContributor(contributor: TicketContributor | null): void;
  subscribe(listener: (event: TaskChangeEvent) => void): () => void;
  listTasks(options?: TaskListOptions): Promise<Task[]>;
  getTask(id: string): Promise<Task | null>;
  countTasks(options?: { projectId?: string | null; includeArchived?: boolean }): Promise<number>;
  createTask(input: CreateTaskInput): Promise<Task>;
  updateTask(id: string, patch: UpdateTaskInput): Promise<Task>;
  moveTask(id: string, status: string, options?: { position?: number; actor?: string; blockedReason?: string | null }): Promise<Task>;
  archiveTask(id: string, options?: { by?: string; reason?: string | null }): Promise<Task>;
  touchTask(id: string, at?: number): Promise<Task>;
  deleteTask(id: string, options?: { ifUnchanged?: { revision: number; updatedAt: number } }): Promise<boolean>;
  addTaskUpdate(input: {
    id?: string;
    taskId: string;
    kind: TaskUpdateKind;
    body?: string;
    findingsJson?: string | null;
    author: string;
    source?: TaskUpdateSource;
    auto?: boolean;
    busMessageId?: string | null;
  }): Promise<TaskUpdate>;
  listTaskUpdates(taskId: string): Promise<TaskUpdate[]>;
  addTaskDocument(input: {
    id?: string;
    taskId: string;
    kind: "file" | "url";
    target: string;
    label?: string;
    createdBy: string;
  }): Promise<TaskDocument>;
  removeTaskDocument(id: string): Promise<boolean>;
  listTaskDocuments(taskId: string): Promise<TaskDocument[]>;
  setTaskDependencies(taskId: string, dependsOnTaskIds: readonly string[]): Promise<string[]>;
  listStageHistory(options?: {
    taskId?: string;
    actor?: string;
    since?: number;
    until?: number;
  }): Promise<TaskStageHistoryEntry[]>;
  listColumns(scope?: string): Promise<BoardColumn[]>;
  saveColumn(input: {
    scope: string;
    id: string;
    name: string;
    kind: BoardColumnKind;
    colour?: string;
    position?: number;
    countsInMetrics?: boolean;
  }): Promise<BoardColumn>;
  reorderColumns(scope: string, orderedIds: readonly string[]): Promise<BoardColumn[]>;
  deleteColumn(scope: string, id: string): Promise<boolean>;
}

const PAGE_LIMIT = 2000;
const READ_TRIES = 8;
const TERMINAL_STATUSES = new Set(["done", "closed", "dropped", "cancelled"]);

interface ReadAllResult {
  rows: LensRow[];
  seq: number;
  revision: number;
  bootEpoch: string;
}

async function readAll(transport: LensStoreTransport, table: string): Promise<ReadAllResult | null> {
  const rows: LensRow[] = [];
  let seq = 0;
  let revision: number | null = null;
  let bootEpoch: string | null = null;
  for (;;) {
    const page = await transport.read({
      subject: TASKS_SUBJECT,
      table,
      limit: PAGE_LIMIT,
      offset: rows.length,
      orderBy: [{ col: "insertion_order", dir: "asc" }],
    });
    if (revision === null) {
      revision = page.revision;
      bootEpoch = page.bootEpoch;
      seq = page.seq;
    } else if (page.revision !== revision || page.bootEpoch !== bootEpoch) {
      return null;
    } else {
      seq = Math.min(seq, page.seq);
    }
    rows.push(...page.rows);
    if (!page.truncated || page.rows.length === 0) {
      return { rows, seq, revision, bootEpoch: bootEpoch ?? "" };
    }
  }
}

interface Snapshot {
  seq: number;
  revision: number;
  bootEpoch: string;
  tasks: Map<string, LensRow>;
  dependencies: Map<string, string[]>;
  updatesByTask: Map<string, TaskUpdate[]>;
  stageHistory: TaskStageHistoryEntry[];
  documentsByTask: Map<string, TaskDocument[]>;
  columns: BoardColumn[];
}

function toTaskUpdate(row: LensRow): TaskUpdate {
  return {
    id: String(row.id),
    taskId: String(row.task_id),
    kind: String(row.kind) as TaskUpdateKind,
    body: String(row.body ?? ""),
    findingsJson: nullableString(row.findings_json),
    author: String(row.author ?? "system"),
    source: String(row.source ?? "ui") as TaskUpdateSource,
    auto: Boolean(row.auto),
    busMessageId: nullableString(row.bus_message_id),
    createdAt: rowNumber(row, "created_at"),
  };
}

function toStageHistory(row: LensRow): TaskStageHistoryEntry {
  return {
    id: String(row.id),
    taskId: String(row.task_id),
    fromStatus: nullableString(row.from_status),
    toStatus: String(row.to_status),
    eventKind: String(row.event_kind) as TaskStageHistoryEntry["eventKind"],
    actor: String(row.actor ?? "system"),
    at: rowNumber(row, "at"),
  };
}

function toDocument(row: LensRow): TaskDocument {
  return {
    id: String(row.id),
    taskId: String(row.task_id),
    kind: String(row.kind) === "url" ? "url" : "file",
    target: String(row.target),
    label: String(row.label ?? ""),
    createdBy: String(row.created_by ?? "system"),
    createdAt: rowNumber(row, "created_at"),
  };
}

function toColumn(row: LensRow): BoardColumn {
  return {
    scope: String(row.scope),
    id: String(row.id),
    name: String(row.name),
    kind: String(row.kind) as BoardColumnKind,
    colour: String(row.colour ?? ""),
    position: rowNumber(row, "position"),
    countsInMetrics: row.counts_in_metrics === undefined || row.counts_in_metrics === null ? true : Boolean(row.counts_in_metrics),
    createdAt: rowNumber(row, "created_at"),
    updatedAt: rowNumber(row, "updated_at"),
  };
}

export function createTaskService({
  transport,
  onError,
}: {
  transport: LensStoreTransport;
  onError?: (error: unknown) => void;
}): TaskService {
  const listeners = new Set<(event: TaskChangeEvent) => void>();
  let snapshot: Snapshot | null = null;
  let ticketContributor: TicketContributor | null = null;
  let stopController: AbortController | null = null;

  function emit(event: TaskChangeEvent): void {
    for (const listener of listeners) {
      try {
        listener(event);
      } catch {
        // isolate subscriber errors
      }
    }
  }

  function hydrateTask(snap: Snapshot, row: LensRow): Task {
    const id = String(row.id);
    const updates = snap.updatesByTask.get(id) ?? [];
    const latest = updates.length > 0 ? updates[updates.length - 1] : null;
    const contributed = ticketContributor ? ticketContributor(id) : null;
    return {
      id,
      title: String(row.title ?? ""),
      description: String(row.description ?? ""),
      projectId: nullableString(row.project_id),
      isIdea: Boolean(row.is_idea),
      tags: parseTagsJson(row.tags_json),
      status: String(row.status ?? "todo"),
      priority: String(row.priority ?? "medium") as TaskPriority,
      assignee: parseAssigneeJson(row.assignee_json),
      parentId: nullableString(row.parent_id),
      position: rowNumber(row, "position"),
      blockedReason: nullableString(row.blocked_reason),
      blockedBy: snap.dependencies.get(id) ?? [],
      plannedStart: nullableNumber(row.planned_start),
      plannedEnd: nullableNumber(row.planned_end),
      estimateMinutes: nullableNumber(row.estimate_minutes),
      dueAt: nullableNumber(row.due_at),
      statusChangedAt: rowNumber(row, "status_changed_at", rowNumber(row, "created_at")),
      assignedAt: nullableNumber(row.assigned_at),
      completedAt: nullableNumber(row.completed_at),
      archivedAt: nullableNumber(row.archived_at),
      archivedBy: nullableString(row.archived_by),
      archiveReason: nullableString(row.archive_reason),
      createdAt: rowNumber(row, "created_at"),
      updatedAt: rowNumber(row, "updated_at"),
      revision: rowNumber(row, "revision", 1),
      lastActor: latest ? latest.author : null,
      lastUpdateText: latest ? latest.body : null,
      hasTicket: contributed !== null,
      ticket: contributed,
    };
  }

  async function loadSnapshot(force = false): Promise<Snapshot> {
    if (snapshot && !force) return snapshot;
    for (let attempt = 0; attempt < READ_TRIES; attempt++) {
      const [taskRes, depRes, updRes, histRes, docRes, colRes] = await Promise.all([
        readAll(transport, "tasks"),
        readAll(transport, "task_dependencies"),
        readAll(transport, "task_updates"),
        readAll(transport, "task_stage_history"),
        readAll(transport, "task_documents"),
        readAll(transport, "board_columns"),
      ]);

      if (!taskRes || !depRes || !updRes || !histRes || !docRes || !colRes) {
        await giveWay(attempt);
        continue;
      }

      const { revision, bootEpoch } = taskRes;
      if (
        depRes.revision !== revision ||
        depRes.bootEpoch !== bootEpoch ||
        updRes.revision !== revision ||
        updRes.bootEpoch !== bootEpoch ||
        histRes.revision !== revision ||
        histRes.bootEpoch !== bootEpoch ||
        docRes.revision !== revision ||
        docRes.bootEpoch !== bootEpoch ||
        colRes.revision !== revision ||
        colRes.bootEpoch !== bootEpoch
      ) {
        await giveWay(attempt);
        continue;
      }

      const tasks = new Map<string, LensRow>();
      for (const row of taskRes.rows) {
        tasks.set(String(row.id), row);
      }

      const dependencies = new Map<string, string[]>();
      for (const row of depRes.rows) {
        const tid = String(row.task_id);
        const dep = String(row.depends_on_task_id);
        const list = dependencies.get(tid);
        if (list) list.push(dep);
        else dependencies.set(tid, [dep]);
      }

      const updatesByTask = new Map<string, TaskUpdate[]>();
      for (const row of updRes.rows) {
        const u = toTaskUpdate(row);
        const list = updatesByTask.get(u.taskId);
        if (list) list.push(u);
        else updatesByTask.set(u.taskId, [u]);
      }
      for (const list of updatesByTask.values()) {
        list.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
      }

      const stageHistory = histRes.rows.map(toStageHistory);
      stageHistory.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));

      const documentsByTask = new Map<string, TaskDocument[]>();
      for (const row of docRes.rows) {
        const d = toDocument(row);
        const list = documentsByTask.get(d.taskId);
        if (list) list.push(d);
        else documentsByTask.set(d.taskId, [d]);
      }

      const columns = colRes.rows.map(toColumn);
      columns.sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));

      snapshot = {
        seq: Math.min(taskRes.seq, depRes.seq, updRes.seq, histRes.seq, docRes.seq, colRes.seq),
        revision,
        bootEpoch,
        tasks,
        dependencies,
        updatesByTask,
        stageHistory,
        documentsByTask,
        columns,
      };
      return snapshot;
    }
    throw new LensStoreError("stale_revision", "Failed to read a consistent task snapshot");
  }

  async function commit<T>(
    operation: string,
    mutationId: string,
    build: (snap: Snapshot) => { ops: LensWriteOp[]; result: T; taskId?: string },
  ): Promise<T> {
    for (let attempt = 0; attempt < WRITE_TRIES; attempt++) {
      const snap = await loadSnapshot(attempt > 0);
      const { ops, result, taskId } = build(snap);
      try {
        const res = await transport.batch({
          subject: TASKS_SUBJECT,
          mutationId,
          expectedRevision: snap.revision,
          operation,
          operations: ops,
        });
        snapshot = null;
        emit({ seq: res.seq, operation, taskId });
        return result;
      } catch (error) {
        if (error instanceof LensStoreError && error.kind === "stale_revision" && attempt + 1 < WRITE_TRIES) {
          snapshot = null;
          await giveWay(attempt);
          continue;
        }
        throw error;
      }
    }
    throw new LensStoreError("stale_revision", "Task write retried too many times");
  }

  async function followChanges(signal: AbortSignal): Promise<void> {
    let afterSeq = snapshot?.seq ?? 0;
    let expectedBootEpoch = snapshot?.bootEpoch || undefined;
    while (!signal.aborted) {
      try {
        const page = await transport.changes(
          { afterSeq, subject: TASKS_SUBJECT, waitMs: 20_000, expectedBootEpoch },
          signal,
        );
        if (signal.aborted) return;
        expectedBootEpoch = page.bootEpoch;
        if (page.gap || page.events.length > 0) {
          afterSeq = page.latestSeq;
          snapshot = null;
          const last = page.events[page.events.length - 1];
          emit({ seq: page.latestSeq, operation: last?.operation ?? "changes" });
        } else {
          afterSeq = page.nextSeq;
        }
      } catch (error) {
        if (signal.aborted) return;
        onError?.(error);
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
  }

  const service: TaskService = {
    start() {
      if (stopController) return;
      stopController = new AbortController();
      void followChanges(stopController.signal);
    },
    stop() {
      stopController?.abort();
      stopController = null;
    },
    invalidate() {
      snapshot = null;
    },
    setTicketContributor(contributor) {
      ticketContributor = contributor;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async listTasks(options = {}) {
      const snap = await loadSnapshot();
      const out: Task[] = [];
      for (const row of snap.tasks.values()) {
        const task = hydrateTask(snap, row);
        if (!options.includeArchived && task.archivedAt !== null) continue;
        if (options.includeIdeas === false && task.isIdea) continue;
        if (options.projectId !== undefined && task.projectId !== options.projectId) continue;
        if (options.status !== undefined && task.status !== options.status) continue;
        if (options.tag !== undefined && !task.tags.includes(options.tag)) continue;
        out.push(task);
      }
      out.sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || a.id.localeCompare(b.id));
      return out;
    },
    async getTask(id) {
      const snap = await loadSnapshot();
      const row = snap.tasks.get(id);
      return row ? hydrateTask(snap, row) : null;
    },
    async countTasks(options = {}) {
      const list = await service.listTasks({
        projectId: options.projectId,
        includeArchived: options.includeArchived ?? false,
        includeIdeas: false,
      });
      return list.length;
    },
    async createTask(input) {
      const now = Date.now();
      const id = input.id?.trim() || `tsk_${randomUUID()}`;
      const status = input.status?.trim() || "todo";
      const actor = input.actor?.trim() || "operator";
      const tags = Array.from(new Set((input.tags ?? []).map((t) => t.trim()).filter(Boolean)));
      const assigneeJson = input.assignee ? JSON.stringify(input.assignee) : null;
      const assignedAt = input.assignee ? now : null;
      const completedAt = TERMINAL_STATUSES.has(status.toLowerCase()) ? now : null;
      const deps = Array.from(new Set((input.blockedBy ?? []).filter((d) => d && d !== id)));

      const row: LensRow = {
        id,
        title: input.title.trim(),
        description: input.description ?? "",
        project_id: input.projectId ?? null,
        is_idea: input.isIdea ? 1 : 0,
        tags_json: JSON.stringify(tags),
        status,
        priority: input.priority ?? "medium",
        assignee_json: assigneeJson,
        parent_id: input.parentId ?? null,
        position: input.position ?? 0,
        blocked_reason: input.blockedReason ?? null,
        planned_start: input.plannedStart ?? null,
        planned_end: input.plannedEnd ?? null,
        estimate_minutes: input.estimateMinutes ?? null,
        due_at: input.dueAt ?? null,
        status_changed_at: now,
        assigned_at: assignedAt,
        completed_at: completedAt,
        archived_at: null,
        archived_by: null,
        archive_reason: null,
        created_at: now,
        updated_at: now,
        revision: 1,
      };

      const histRow: LensRow = {
        id: `sh_${randomUUID()}`,
        task_id: id,
        from_status: null,
        to_status: status,
        event_kind: classifyStageEvent(status, true),
        actor,
        at: now,
      };

      await commit("task.create", input.mutationId ?? `task:create:${id}`, () => {
        const ops: LensWriteOp[] = [
          { table: "tasks", op: "insert", row },
          { table: "task_stage_history", op: "insert", row: histRow },
        ];
        if (deps.length > 0) {
          ops.push({
            table: "task_dependencies",
            op: "insert",
            rows: deps.map((depId) => ({ task_id: id, depends_on_task_id: depId, created_at: now })),
          });
        }
        return { ops, result: undefined, taskId: id };
      });
      return (await service.getTask(id))!;
    },
    async updateTask(id, patch) {
      const now = Date.now();
      const actor = patch.actor?.trim() || "operator";
      await commit("task.update", patch.mutationId ?? `task:update:${id}:${randomUUID()}`, (snap) => {
        const existing = snap.tasks.get(id);
        if (!existing) {
          throw new LensStoreError("precondition_failed", `Task ${id} not found`);
        }
        const prevStatus = String(existing.status ?? "todo");
        const nextStatus = patch.status !== undefined ? patch.status.trim() : prevStatus;
        const statusChanged = nextStatus !== prevStatus;
        const prevAssigneeJson = existing.assignee_json ?? null;
        const nextAssigneeJson =
          patch.assignee !== undefined
            ? patch.assignee
              ? JSON.stringify(patch.assignee)
              : null
            : prevAssigneeJson;
        const assigneeChanged = nextAssigneeJson !== prevAssigneeJson;

        const nextSet: LensRow = {
          title: patch.title !== undefined ? patch.title.trim() : existing.title,
          description: patch.description !== undefined ? patch.description : existing.description,
          project_id: patch.projectId !== undefined ? patch.projectId : existing.project_id,
          is_idea: patch.isIdea !== undefined ? (patch.isIdea ? 1 : 0) : existing.is_idea,
          tags_json:
            patch.tags !== undefined
              ? JSON.stringify(Array.from(new Set(patch.tags.map((t) => t.trim()).filter(Boolean))))
              : existing.tags_json,
          status: nextStatus,
          priority: patch.priority !== undefined ? patch.priority : existing.priority,
          assignee_json: nextAssigneeJson,
          parent_id: patch.parentId !== undefined ? patch.parentId : existing.parent_id,
          position: patch.position !== undefined ? patch.position : existing.position,
          blocked_reason:
            patch.blockedReason !== undefined ? patch.blockedReason : existing.blocked_reason,
          planned_start: patch.plannedStart !== undefined ? patch.plannedStart : existing.planned_start,
          planned_end: patch.plannedEnd !== undefined ? patch.plannedEnd : existing.planned_end,
          estimate_minutes:
            patch.estimateMinutes !== undefined ? patch.estimateMinutes : existing.estimate_minutes,
          due_at: patch.dueAt !== undefined ? patch.dueAt : existing.due_at,
          status_changed_at: statusChanged ? now : existing.status_changed_at,
          assigned_at: assigneeChanged && nextAssigneeJson ? now : existing.assigned_at,
          completed_at: statusChanged
            ? TERMINAL_STATUSES.has(nextStatus.toLowerCase())
              ? now
              : null
            : existing.completed_at,
          updated_at: now,
          revision: rowNumber(existing, "revision", 1) + 1,
        };

        const ops: LensWriteOp[] = [
          {
            table: "tasks",
            op: "update",
            set: nextSet,
            filter: [{ col: "id", op: "eq", value: id }],
            expectChanges: { min: 1, max: 1 },
          },
        ];

        if (statusChanged) {
          ops.push({
            table: "task_stage_history",
            op: "insert",
            row: {
              id: `sh_${randomUUID()}`,
              task_id: id,
              from_status: prevStatus,
              to_status: nextStatus,
              event_kind: classifyStageEvent(nextStatus, false),
              actor,
              at: now,
            },
          });
          ops.push({
            table: "task_updates",
            op: "insert",
            row: {
              id: `upd_${randomUUID()}`,
              task_id: id,
              kind: "status_change",
              body: `${prevStatus} -> ${nextStatus}`,
              findings_json: null,
              author: actor,
              source: "auto",
              auto: 1,
              bus_message_id: null,
              created_at: now,
            },
          });
        }
        if (assigneeChanged) {
          ops.push({
            table: "task_updates",
            op: "insert",
            row: {
              id: `upd_${randomUUID()}`,
              task_id: id,
              kind: "assignee_change",
              body: patch.assignee ? `Assigned to ${patch.assignee.name}` : "Unassigned",
              findings_json: null,
              author: actor,
              source: "auto",
              auto: 1,
              bus_message_id: null,
              created_at: now,
            },
          });
        }
        if (patch.note && patch.note.trim()) {
          ops.push({
            table: "task_updates",
            op: "insert",
            row: {
              id: `upd_${randomUUID()}`,
              task_id: id,
              kind: "note",
              body: patch.note.trim(),
              findings_json: null,
              author: actor,
              source: "ui",
              auto: 0,
              bus_message_id: null,
              created_at: now + 1,
            },
          });
        }
        if (patch.blockedBy !== undefined) {
          const deps = Array.from(new Set(patch.blockedBy.filter((d) => d && d !== id)));
          ops.push({
            table: "task_dependencies",
            op: "delete",
            filter: [{ col: "task_id", op: "eq", value: id }],
          });
          if (deps.length > 0) {
            ops.push({
              table: "task_dependencies",
              op: "insert",
              rows: deps.map((depId) => ({ task_id: id, depends_on_task_id: depId, created_at: now })),
            });
          }
        }
        return { ops, result: undefined, taskId: id };
      });
      return (await service.getTask(id))!;
    },
    async moveTask(id, status, options = {}) {
      return service.updateTask(id, {
        status,
        position: options.position,
        actor: options.actor,
        blockedReason: options.blockedReason,
      });
    },
    async archiveTask(id, options = {}) {
      const now = Date.now();
      await commit("task.archive", `task:archive:${id}:${randomUUID()}`, (snap) => {
        const existing = snap.tasks.get(id);
        if (!existing) throw new LensStoreError("precondition_failed", `Task ${id} not found`);
        return {
          ops: [
            {
              table: "tasks",
              op: "update",
              set: {
                archived_at: now,
                archived_by: options.by ?? "operator",
                archive_reason: options.reason ?? null,
                updated_at: now,
                revision: rowNumber(existing, "revision", 1) + 1,
              },
              filter: [{ col: "id", op: "eq", value: id }],
              expectChanges: { min: 1, max: 1 },
            },
          ],
          result: undefined,
          taskId: id,
        };
      });
      return (await service.getTask(id))!;
    },
    async touchTask(id, at) {
      const now = at ?? Date.now();
      await commit("task.touch", `task:touch:${id}:${randomUUID()}`, (snap) => {
        const existing = snap.tasks.get(id);
        if (!existing) throw new LensStoreError("precondition_failed", `Task ${id} not found`);
        const nextUpdatedAt = Math.max(now, rowNumber(existing, "updated_at", 0));
        return {
          ops: [
            {
              table: "tasks",
              op: "update",
              set: {
                updated_at: nextUpdatedAt,
                revision: rowNumber(existing, "revision", 1) + 1,
              },
              filter: [{ col: "id", op: "eq", value: id }],
              expectChanges: { min: 1, max: 1 },
            },
          ],
          result: undefined,
          taskId: id,
        };
      });
      return (await service.getTask(id))!;
    },
    async deleteTask(id, options) {
      const existing = await service.getTask(id);
      if (!existing) return false;
      const expected = options?.ifUnchanged;
      if (expected && (existing.revision !== expected.revision || existing.updatedAt !== expected.updatedAt)) {
        return false;
      }
      class RollbackSkippedError extends Error {}
      try {
        return await commit("task.delete", `task:delete:${id}:${randomUUID()}`, (snap) => {
          const current = snap.tasks.get(id);
          if (!current) {
            throw new RollbackSkippedError();
          }
          if (
            expected &&
            (rowNumber(current, "revision", 1) !== expected.revision ||
              rowNumber(current, "updated_at") !== expected.updatedAt)
          ) {
            throw new RollbackSkippedError();
          }
          const taskFilter: LensWriteOp = expected
            ? {
                table: "tasks",
                op: "delete",
                filter: [
                  { col: "id", op: "eq", value: id },
                  { col: "revision", op: "eq", value: expected.revision },
                  { col: "updated_at", op: "eq", value: expected.updatedAt },
                ],
                expectChanges: { min: 1, max: 1 },
              }
            : { table: "tasks", op: "delete", filter: [{ col: "id", op: "eq", value: id }] };
          return {
            ops: [
              { table: "task_dependencies", op: "delete", filter: [{ col: "task_id", op: "eq", value: id }] },
              { table: "task_dependencies", op: "delete", filter: [{ col: "depends_on_task_id", op: "eq", value: id }] },
              { table: "task_updates", op: "delete", filter: [{ col: "task_id", op: "eq", value: id }] },
              { table: "task_stage_history", op: "delete", filter: [{ col: "task_id", op: "eq", value: id }] },
              { table: "task_documents", op: "delete", filter: [{ col: "task_id", op: "eq", value: id }] },
              taskFilter,
            ],
            result: true,
            taskId: id,
          };
        });
      } catch (error) {
        if (error instanceof RollbackSkippedError) return false;
        throw error;
      }
    },
    async addTaskUpdate(input) {
      const now = Date.now();
      const id = input.id?.trim() || `upd_${randomUUID()}`;
      const row: LensRow = {
        id,
        task_id: input.taskId,
        kind: input.kind,
        body: input.body ?? "",
        findings_json: input.findingsJson ?? null,
        author: input.author,
        source: input.source ?? "ui",
        auto: input.auto ? 1 : 0,
        bus_message_id: input.busMessageId ?? null,
        created_at: now,
      };
      await commit("task.update.add", `task:upd:${id}`, (snap) => {
        if (!snap.tasks.has(input.taskId)) {
          throw new LensStoreError("precondition_failed", `Task ${input.taskId} not found`);
        }
        return {
          ops: [
            { table: "task_updates", op: "insert", row },
            {
              table: "tasks",
              op: "update",
              set: { updated_at: now },
              filter: [{ col: "id", op: "eq", value: input.taskId }],
            },
          ],
          result: undefined,
          taskId: input.taskId,
        };
      });
      return toTaskUpdate(row);
    },
    async listTaskUpdates(taskId) {
      const snap = await loadSnapshot();
      return [...(snap.updatesByTask.get(taskId) ?? [])];
    },
    async addTaskDocument(input) {
      const now = Date.now();
      const id = input.id?.trim() || `doc_${randomUUID()}`;
      const row: LensRow = {
        id,
        task_id: input.taskId,
        kind: input.kind,
        target: input.target,
        label: input.label ?? "",
        created_by: input.createdBy,
        created_at: now,
      };
      await commit("task.document.add", `task:doc:${id}`, (snap) => {
        if (!snap.tasks.has(input.taskId)) {
          throw new LensStoreError("precondition_failed", `Task ${input.taskId} not found`);
        }
        return {
          ops: [
            { table: "task_documents", op: "upsert", conflictColumns: ["task_id", "target"], row },
            {
              table: "tasks",
              op: "update",
              set: {
                updated_at: Math.max(now, rowNumber(snap.tasks.get(input.taskId)!, "updated_at", 0)),
                revision: rowNumber(snap.tasks.get(input.taskId)!, "revision", 1) + 1,
              },
              filter: [{ col: "id", op: "eq", value: input.taskId }],
              expectChanges: { min: 1, max: 1 },
            },
          ],
          result: undefined,
          taskId: input.taskId,
        };
      });
      return toDocument(row);
    },
    async removeTaskDocument(id) {
      const now = Date.now();
      return commit("task.document.remove", `task:doc:rm:${id}:${randomUUID()}`, (snap) => {
        let ownerTaskId: string | null = null;
        for (const [taskId, docs] of snap.documentsByTask) {
          if (docs.some((d) => d.id === id)) {
            ownerTaskId = taskId;
            break;
          }
        }
        const ops: LensWriteOp[] = [
          { table: "task_documents", op: "delete", filter: [{ col: "id", op: "eq", value: id }] },
        ];
        const ownerRow = ownerTaskId ? snap.tasks.get(ownerTaskId) : undefined;
        if (ownerTaskId && ownerRow) {
          ops.push({
            table: "tasks",
            op: "update",
            set: {
              updated_at: Math.max(now, rowNumber(ownerRow, "updated_at", 0)),
              revision: rowNumber(ownerRow, "revision", 1) + 1,
            },
            filter: [{ col: "id", op: "eq", value: ownerTaskId }],
            expectChanges: { min: 1, max: 1 },
          });
        }
        return { ops, result: true, ...(ownerTaskId ? { taskId: ownerTaskId } : {}) };
      });
    },
    async listTaskDocuments(taskId) {
      const snap = await loadSnapshot();
      return [...(snap.documentsByTask.get(taskId) ?? [])];
    },
    async setTaskDependencies(taskId, dependsOnTaskIds) {
      const now = Date.now();
      const deps = Array.from(new Set(dependsOnTaskIds.filter((d) => d && d !== taskId)));
      await commit("task.dependencies.set", `task:deps:${taskId}:${randomUUID()}`, (snap) => {
        const existingTask = snap.tasks.get(taskId);
        if (!existingTask) {
          throw new LensStoreError("precondition_failed", `Task ${taskId} not found`);
        }
        const ops: LensWriteOp[] = [
          { table: "task_dependencies", op: "delete", filter: [{ col: "task_id", op: "eq", value: taskId }] },
        ];
        if (deps.length > 0) {
          ops.push({
            table: "task_dependencies",
            op: "insert",
            rows: deps.map((depId) => ({ task_id: taskId, depends_on_task_id: depId, created_at: now })),
          });
        }
        ops.push({
          table: "tasks",
          op: "update",
          set: {
            updated_at: Math.max(now, rowNumber(existingTask, "updated_at", 0)),
            revision: rowNumber(existingTask, "revision", 1) + 1,
          },
          filter: [{ col: "id", op: "eq", value: taskId }],
          expectChanges: { min: 1, max: 1 },
        });
        return { ops, result: undefined, taskId };
      });
      return deps;
    },
    async listStageHistory(options = {}) {
      const snap = await loadSnapshot();
      return snap.stageHistory.filter((entry) => {
        if (options.taskId !== undefined && entry.taskId !== options.taskId) return false;
        if (options.actor !== undefined && entry.actor !== options.actor) return false;
        if (options.since !== undefined && entry.at < options.since) return false;
        if (options.until !== undefined && entry.at > options.until) return false;
        return true;
      });
    },
    async listColumns(scope) {
      const snap = await loadSnapshot();
      if (scope === undefined) return [...snap.columns];
      return snap.columns.filter((c) => c.scope === scope);
    },
    async saveColumn(input) {
      const now = Date.now();
      const row: LensRow = {
        scope: input.scope,
        id: input.id,
        name: input.name,
        kind: input.kind,
        colour: input.colour ?? "",
        position: input.position ?? 0,
        counts_in_metrics: input.countsInMetrics === false ? 0 : 1,
        created_at: now,
        updated_at: now,
      };
      await commit("column.save", `col:save:${input.scope}:${input.id}:${randomUUID()}`, () => ({
        ops: [{ table: "board_columns", op: "upsert", conflictColumns: ["scope", "id"], row }],
        result: undefined,
      }));
      return toColumn(row);
    },
    async reorderColumns(scope, orderedIds) {
      if (orderedIds.length === 0) return service.listColumns(scope);
      const now = Date.now();
      await commit("column.reorder", `col:reorder:${scope}:${randomUUID()}`, () => ({
        ops: orderedIds.map((colId, idx) => ({
          table: "board_columns",
          op: "update" as const,
          set: { position: idx, updated_at: now },
          filter: [
            { col: "scope", op: "eq" as const, value: scope },
            { col: "id", op: "eq" as const, value: colId },
          ],
        })),
        result: undefined,
      }));
      return service.listColumns(scope);
    },
    async deleteColumn(scope, id) {
      return commit("column.delete", `col:delete:${scope}:${id}:${randomUUID()}`, () => ({
        ops: [
          {
            table: "board_columns",
            op: "delete",
            filter: [
              { col: "scope", op: "eq", value: scope },
              { col: "id", op: "eq", value: id },
            ],
          },
        ],
        result: true,
      }));
    },
  };

  return service;
}
