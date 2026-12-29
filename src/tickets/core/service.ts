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
  nullableNumber,
  nullableString,
  rowNumber,
  type CreateTaskInput,
  type TaskTicketContribution,
  type UpdateTaskInput,
} from "@/tasks/core/schema";
import type { TaskService } from "@/tasks/core/service";
import {
  TICKETS_SUBJECT,
  type ProjectDecision,
  type ProjectTicket,
  type ProjectTrack,
  type TicketChangeEvent,
  type TicketKind,
  type TicketLink,
  type TicketReview,
  type TicketView,
} from "./schema";

export interface TicketService {
  start(): void;
  stop(): void;
  invalidate(): void;
  subscribe(listener: (event: TicketChangeEvent) => void): () => void;
  listTickets(options?: { projectId?: string; includeArchived?: boolean; includeIdeas?: boolean }): Promise<TicketView[]>;
  getTicket(idOrRef: string | number): Promise<TicketView | null>;
  countTickets(options?: { projectId?: string; includeArchived?: boolean }): Promise<number>;
  createTicket(input: CreateTaskInput & {
    kind?: TicketKind;
    refNumber?: number | null;
    trackId?: string | null;
    repo?: string | null;
    acceptanceCriteria?: string;
    reviewer?: string | null;
    originJson?: string | null;
    metadataJson?: string;
  }): Promise<TicketView>;
  promoteTaskToTicket(taskId: string, input?: {
    kind?: TicketKind;
    refNumber?: number | null;
    trackId?: string | null;
    repo?: string | null;
    acceptanceCriteria?: string;
    reviewer?: string | null;
    originJson?: string | null;
    metadataJson?: string;
  }): Promise<TicketView>;
  updateTicket(taskId: string, patch: UpdateTaskInput & {
    kind?: TicketKind;
    trackId?: string | null;
    repo?: string | null;
    acceptanceCriteria?: string;
    reviewer?: string | null;
    metadataJson?: string;
  }): Promise<TicketView>;
  addTicketLink(input: {
    id?: string;
    sourceTaskId: string;
    targetTaskId?: string | null;
    kind: string;
    toType?: string | null;
    toRef?: string | null;
    toVersion?: string | null;
    metadataJson?: string;
    createdBy: string;
  }): Promise<TicketLink>;
  removeTicketLink(id: string): Promise<boolean>;
  recordReview(input: {
    id?: string;
    taskId: string;
    round: number;
    reviewer: string;
    verdict: string;
    summary?: string;
  }): Promise<TicketReview>;
  listTracks(projectId?: string): Promise<ProjectTrack[]>;
  saveTrack(input: {
    id?: string;
    projectId: string;
    name: string;
    summary?: string;
    position?: number;
    state?: "active" | "archived";
  }): Promise<ProjectTrack>;
  listDecisions(projectId?: string): Promise<ProjectDecision[]>;
  saveDecision(input: {
    id?: string;
    projectId: string;
    title: string;
    status?: string;
    summary?: string;
    optionsJson?: string;
    rationale?: string;
    supersededBy?: string | null;
  }): Promise<ProjectDecision>;
}

const PAGE_LIMIT = 2000;
const READ_TRIES = 8;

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
      subject: TICKETS_SUBJECT,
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

interface TicketSnapshot {
  seq: number;
  revision: number;
  bootEpoch: string;
  ticketsByTaskId: Map<string, ProjectTicket>;
  taskIdByRef: Map<number, string>;
  linksByTask: Map<string, TicketLink[]>;
  reviewsByTask: Map<string, TicketReview[]>;
  tracks: ProjectTrack[];
  decisions: ProjectDecision[];
  counters: Map<string, number>;
  deletedRefs: Set<number>;
  deletedTaskIds: Set<string>;
}

function toProjectTicket(row: LensRow): ProjectTicket {
  return {
    taskId: String(row.task_id),
    refNumber: nullableNumber(row.ref_number),
    kind: String(row.kind ?? "issue") as TicketKind,
    trackId: nullableString(row.track_id),
    repo: nullableString(row.repo),
    acceptanceCriteria: String(row.acceptance_criteria ?? ""),
    reviewer: nullableString(row.reviewer),
    originJson: nullableString(row.origin_json),
    metadataJson: String(row.metadata_json ?? "{}"),
    createdAt: rowNumber(row, "created_at"),
    updatedAt: rowNumber(row, "updated_at"),
    revision: rowNumber(row, "revision", 1),
  };
}

function toLink(row: LensRow): TicketLink {
  return {
    id: String(row.id),
    sourceTaskId: String(row.source_task_id),
    targetTaskId: nullableString(row.target_task_id),
    kind: String(row.kind),
    toType: nullableString(row.to_type),
    toRef: nullableString(row.to_ref),
    toVersion: nullableString(row.to_version),
    state: String(row.state ?? "active"),
    metadataJson: String(row.metadata_json ?? "{}"),
    createdBy: String(row.created_by ?? "system"),
    createdAt: rowNumber(row, "created_at"),
  };
}

function toReview(row: LensRow): TicketReview {
  return {
    id: String(row.id),
    taskId: String(row.task_id),
    round: rowNumber(row, "round", 1),
    reviewer: String(row.reviewer),
    verdict: String(row.verdict),
    summary: String(row.summary ?? ""),
    createdAt: rowNumber(row, "created_at"),
    updatedAt: rowNumber(row, "updated_at"),
  };
}

function toTrack(row: LensRow): ProjectTrack {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    refNumber: nullableNumber(row.ref_number),
    name: String(row.name),
    summary: String(row.summary ?? ""),
    position: rowNumber(row, "position"),
    state: String(row.state) === "archived" ? "archived" : "active",
    createdAt: rowNumber(row, "created_at"),
    updatedAt: rowNumber(row, "updated_at"),
  };
}

function toDecision(row: LensRow): ProjectDecision {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    refNumber: nullableNumber(row.ref_number),
    title: String(row.title),
    status: String(row.status ?? "proposed"),
    summary: String(row.summary ?? ""),
    optionsJson: String(row.options_json ?? "[]"),
    rationale: String(row.rationale ?? ""),
    supersededBy: nullableString(row.superseded_by),
    createdAt: rowNumber(row, "created_at"),
    updatedAt: rowNumber(row, "updated_at"),
  };
}

function toContribution(ticket: ProjectTicket): TaskTicketContribution {
  return {
    taskId: ticket.taskId,
    refNumber: ticket.refNumber,
    kind: ticket.kind,
    trackId: ticket.trackId,
    repo: ticket.repo,
    acceptanceCriteria: ticket.acceptanceCriteria,
    reviewer: ticket.reviewer,
  };
}

export function createTicketService({
  transport,
  tasks,
  onError,
}: {
  transport: LensStoreTransport;
  tasks: TaskService;
  onError?: (error: unknown) => void;
}): TicketService {
  const listeners = new Set<(event: TicketChangeEvent) => void>();
  let snapshot: TicketSnapshot | null = null;
  let stopController: AbortController | null = null;

  function emit(event: TicketChangeEvent): void {
    for (const listener of listeners) {
      try {
        listener(event);
      } catch {
        // isolate subscriber errors
      }
    }
  }

  function attachContributor(): void {
    tasks.setTicketContributor((taskId) => {
      const ticket = snapshot?.ticketsByTaskId.get(taskId);
      return ticket ? toContribution(ticket) : null;
    });
  }

  async function loadSnapshot(force = false): Promise<TicketSnapshot> {
    if (snapshot && !force) return snapshot;
    for (let attempt = 0; attempt < READ_TRIES; attempt++) {
      const [tRes, lRes, rRes, trRes, cRes, dRes, decRes] = await Promise.all([
        readAll(transport, "project_tickets"),
        readAll(transport, "ticket_links"),
        readAll(transport, "ticket_reviews"),
        readAll(transport, "project_tracks"),
        readAll(transport, "ticket_ref_counters"),
        readAll(transport, "deleted_ticket_refs"),
        readAll(transport, "project_decisions"),
      ]);

      if (!tRes || !lRes || !rRes || !trRes || !cRes || !dRes || !decRes) {
        await giveWay(attempt);
        continue;
      }

      const { revision, bootEpoch } = tRes;
      if (
        lRes.revision !== revision ||
        lRes.bootEpoch !== bootEpoch ||
        rRes.revision !== revision ||
        rRes.bootEpoch !== bootEpoch ||
        trRes.revision !== revision ||
        trRes.bootEpoch !== bootEpoch ||
        cRes.revision !== revision ||
        cRes.bootEpoch !== bootEpoch ||
        dRes.revision !== revision ||
        dRes.bootEpoch !== bootEpoch ||
        decRes.revision !== revision ||
        decRes.bootEpoch !== bootEpoch
      ) {
        await giveWay(attempt);
        continue;
      }

      const ticketsByTaskId = new Map<string, ProjectTicket>();
      const taskIdByRef = new Map<number, string>();
      for (const row of tRes.rows) {
        const ticket = toProjectTicket(row);
        ticketsByTaskId.set(ticket.taskId, ticket);
        if (ticket.refNumber !== null && ticket.refNumber > 0) {
          taskIdByRef.set(ticket.refNumber, ticket.taskId);
        }
      }

      const linksByTask = new Map<string, TicketLink[]>();
      for (const row of lRes.rows) {
        const link = toLink(row);
        const src = linksByTask.get(link.sourceTaskId);
        if (src) src.push(link);
        else linksByTask.set(link.sourceTaskId, [link]);
      }

      const reviewsByTask = new Map<string, TicketReview[]>();
      for (const row of rRes.rows) {
        const rev = toReview(row);
        const list = reviewsByTask.get(rev.taskId);
        if (list) list.push(rev);
        else reviewsByTask.set(rev.taskId, [rev]);
      }

      const counters = new Map<string, number>();
      for (const row of cRes.rows) {
        counters.set(String(row.name), rowNumber(row, "value"));
      }

      const deletedRefs = new Set<number>();
      const deletedTaskIds = new Set<string>();
      for (const row of dRes.rows) {
        deletedTaskIds.add(String(row.task_id));
        const refNum = nullableNumber(row.ref_number);
        if (refNum !== null && refNum > 0) deletedRefs.add(refNum);
      }

      snapshot = {
        seq: Math.min(tRes.seq, lRes.seq, rRes.seq, trRes.seq, cRes.seq, dRes.seq, decRes.seq),
        revision,
        bootEpoch,
        ticketsByTaskId,
        taskIdByRef,
        linksByTask,
        reviewsByTask,
        tracks: trRes.rows.map(toTrack),
        decisions: decRes.rows.map(toDecision),
        counters,
        deletedRefs,
        deletedTaskIds,
      };
      attachContributor();
      return snapshot;
    }
    throw new LensStoreError("stale_revision", "Failed to read a consistent ticket snapshot");
  }

  function validateExplicitRefNumber(refNumber: number, snap: TicketSnapshot, taskId: string): void {
    if (!Number.isSafeInteger(refNumber) || refNumber <= 0) {
      throw new LensStoreError(
        "invalid_params",
        `Invalid ticket refNumber: ${String(refNumber)}. Must be a positive safe integer or null.`,
        { refNumber },
      );
    }
    const existingOwner = snap.taskIdByRef.get(refNumber);
    if (existingOwner !== undefined && existingOwner !== taskId) {
      throw new LensStoreError(
        "precondition_failed",
        `Ticket refNumber ${refNumber} is already in use by task ${existingOwner}`,
        { refNumber, ownerTaskId: existingOwner },
      );
    }
    if (snap.deletedRefs.has(refNumber)) {
      throw new LensStoreError(
        "precondition_failed",
        `Ticket refNumber ${refNumber} is reserved by a deleted ticket and cannot be reused`,
        { refNumber },
      );
    }
  }

  function allocateNextRef(snap: TicketSnapshot, counterName: "task" | "track" | "decision"): number {
    let next = (snap.counters.get(counterName) ?? 0) + 1;
    if (counterName === "task") {
      while (snap.taskIdByRef.has(next) || snap.deletedRefs.has(next)) {
        next++;
      }
    }
    return next;
  }

  async function commit<T>(
    operation: string,
    mutationId: string,
    build: (snap: TicketSnapshot) => { ops: LensWriteOp[]; result: T; taskId?: string },
  ): Promise<T> {
    let committed: { seq: number; result: T; taskId?: string } | null = null;
    for (let attempt = 0; attempt < WRITE_TRIES; attempt++) {
      const snap = await loadSnapshot(attempt > 0);
      const { ops, result, taskId } = build(snap);
      try {
        const res = await transport.batch({
          subject: TICKETS_SUBJECT,
          mutationId,
          expectedRevision: snap.revision,
          operation,
          operations: ops,
        });
        committed = { seq: res.seq, result, taskId };
        break;
      } catch (error) {
        if (error instanceof LensStoreError && error.kind === "stale_revision" && attempt + 1 < WRITE_TRIES) {
          snapshot = null;
          await giveWay(attempt);
          continue;
        }
        throw error;
      }
    }
    if (!committed) {
      throw new LensStoreError("stale_revision", "Ticket write retried too many times");
    }
    snapshot = null;
    try {
      await loadSnapshot(true);
    } catch (error) {
      onError?.(error);
    }
    emit({ seq: committed.seq, operation, taskId: committed.taskId });
    return committed.result;
  }

  async function followChanges(signal: AbortSignal): Promise<void> {
    let afterSeq = snapshot?.seq ?? 0;
    let expectedBootEpoch = snapshot?.bootEpoch || undefined;
    while (!signal.aborted) {
      try {
        const page = await transport.changes(
          { afterSeq, subject: TICKETS_SUBJECT, waitMs: 20_000, expectedBootEpoch },
          signal,
        );
        if (signal.aborted) return;
        expectedBootEpoch = page.bootEpoch;
        if (page.gap || page.events.length > 0) {
          afterSeq = page.latestSeq;
          snapshot = null;
          await loadSnapshot(true);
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

  attachContributor();

  async function promoteInternal(
    taskId: string,
    input: Parameters<TicketService["promoteTaskToTicket"]>[1] = {},
    options: { isCreator: boolean },
  ): Promise<TicketRecord> {
    const existingTask = await tasks.getTask(taskId);
    if (!existingTask) {
      throw new LensStoreError("precondition_failed", `Task ${taskId} not found`);
    }
    const alreadyPromoted = await service.getTicket(taskId);
    if (alreadyPromoted) {
      return alreadyPromoted;
    }
    // External promoters claim the backing task via a revision bump before
    // inserting into the tickets subject, so a concurrent createTicket rollback
    // guarding on its initial (revision, updatedAt) can never delete the task.
    const claimedTask = options.isCreator ? existingTask : await tasks.touchTask(taskId);
    const now = Date.now();
    const promoted = await commit("ticket.promote", `ticket:promote:${taskId}:${randomUUID()}`, (snap) => {
      if (snap.ticketsByTaskId.has(taskId)) {
        throw new LensStoreError("precondition_failed", `Ticket for task ${taskId} already exists`);
      }
      let refNumber: number | null;
      if (input.refNumber !== undefined) {
        if (input.refNumber !== null) {
          validateExplicitRefNumber(input.refNumber, snap, taskId);
        }
        refNumber = input.refNumber;
      } else {
        refNumber = allocateNextRef(snap, "task");
      }
      const row: LensRow = {
        task_id: taskId,
        ref_number: refNumber,
        kind: input.kind ?? (claimedTask.isIdea ? "idea" : "issue"),
        track_id: input.trackId ?? null,
        repo: input.repo ?? null,
        acceptance_criteria: input.acceptanceCriteria ?? "",
        reviewer: input.reviewer ?? null,
        origin_json: input.originJson ?? null,
        metadata_json: input.metadataJson ?? "{}",
        created_at: now,
        updated_at: now,
        revision: 1,
      };
      const ops: LensWriteOp[] = [
        {
          table: "project_tickets",
          op: "insert",
          row,
        },
      ];
      if (refNumber !== null && refNumber > (snap.counters.get("task") ?? 0)) {
        ops.push({
          table: "ticket_ref_counters",
          op: "upsert",
          conflictColumns: ["name"],
          row: { name: "task", value: refNumber },
        });
      }
      return { ops, result: toProjectTicket(row), taskId };
    });
    try {
      const refreshed = await service.getTicket(taskId);
      if (refreshed) return refreshed;
    } catch (error) {
      onError?.(error);
    }
    return {
      task: claimedTask,
      ticket: promoted,
      links: [],
      reviews: [],
    };
  }

  const service: TicketService = {
    start() {
      attachContributor();
      if (stopController) return;
      stopController = new AbortController();
      void loadSnapshot(true).then(() => {
        if (stopController && !stopController.signal.aborted) {
          void followChanges(stopController.signal);
        }
      }, (error) => onError?.(error));
    },
    stop() {
      stopController?.abort();
      stopController = null;
      tasks.setTicketContributor(null);
    },
    invalidate() {
      snapshot = null;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async listTickets(options = {}) {
      const snap = await loadSnapshot();
      const allTasks = await tasks.listTasks({
        projectId: options.projectId,
        includeArchived: options.includeArchived ?? false,
        includeIdeas: options.includeIdeas ?? true,
      });
      const out: TicketView[] = [];
      for (const task of allTasks) {
        const ticket = snap.ticketsByTaskId.get(task.id);
        if (!ticket) continue;
        out.push({
          task,
          ticket,
          links: snap.linksByTask.get(task.id) ?? [],
          reviews: snap.reviewsByTask.get(task.id) ?? [],
        });
      }
      return out;
    },
    async getTicket(idOrRef) {
      const snap = await loadSnapshot();
      let taskId: string | undefined;
      if (typeof idOrRef === "number") {
        taskId = snap.taskIdByRef.get(idOrRef);
      } else {
        const trimmed = idOrRef.trim();
        const match = /^T-([1-9][0-9]*)$/i.exec(trimmed);
        taskId = match ? snap.taskIdByRef.get(Number(match[1])) : trimmed;
      }
      if (!taskId) return null;
      const ticket = snap.ticketsByTaskId.get(taskId);
      if (!ticket) return null;
      const task = await tasks.getTask(taskId);
      if (!task) return null;
      return {
        task,
        ticket,
        links: snap.linksByTask.get(taskId) ?? [],
        reviews: snap.reviewsByTask.get(taskId) ?? [],
      };
    },
    async countTickets(options = {}) {
      const list = await service.listTickets({
        projectId: options.projectId,
        includeArchived: options.includeArchived ?? false,
        includeIdeas: false,
      });
      return list.length;
    },
    async createTicket(input) {
      if (input.refNumber !== undefined && input.refNumber !== null) {
        const snap = await loadSnapshot(true);
        validateExplicitRefNumber(input.refNumber, snap, "");
      }
      const task = await tasks.createTask(input);
      try {
        return await promoteInternal(task.id, {
          kind: input.kind ?? (input.isIdea ? "idea" : "issue"),
          refNumber: input.refNumber,
          trackId: input.trackId,
          repo: input.repo,
          acceptanceCriteria: input.acceptanceCriteria,
          reviewer: input.reviewer,
          originJson: input.originJson,
          metadataJson: input.metadataJson,
        }, { isCreator: true });
      } catch (error) {
        const alreadyExistsError =
          error instanceof LensStoreError &&
          error.kind === "precondition_failed" &&
          error.message === `Ticket for task ${task.id} already exists`;
        if (!alreadyExistsError) {
          try {
            const freshSnap = await loadSnapshot(true);
            if (!freshSnap.ticketsByTaskId.has(task.id)) {
              await tasks.deleteTask(task.id, {
                ifUnchanged: { revision: task.revision, updatedAt: task.updatedAt },
              });
            }
          } catch {
            // preserve the original ticket creation error
          }
        }
        throw error;
      }
    },
    async promoteTaskToTicket(taskId, input = {}) {
      return promoteInternal(taskId, input, { isCreator: false });
    },
    async updateTicket(taskId, patch) {
      const preSnap = await loadSnapshot(true);
      const preTicket = preSnap.ticketsByTaskId.get(taskId);
      if (!preTicket) {
        throw new LensStoreError("precondition_failed", `Ticket for task ${taskId} not found`);
      }

      const hasTaskFields =
        patch.title !== undefined ||
        patch.description !== undefined ||
        patch.projectId !== undefined ||
        patch.isIdea !== undefined ||
        patch.tags !== undefined ||
        patch.status !== undefined ||
        patch.priority !== undefined ||
        patch.assignee !== undefined ||
        patch.parentId !== undefined ||
        patch.position !== undefined ||
        patch.blockedReason !== undefined ||
        patch.blockedBy !== undefined ||
        patch.plannedStart !== undefined ||
        patch.plannedEnd !== undefined ||
        patch.estimateMinutes !== undefined ||
        patch.dueAt !== undefined ||
        patch.note !== undefined;
      const updatedTask = hasTaskFields ? await tasks.updateTask(taskId, patch) : null;

      const hasTicketFields =
        patch.kind !== undefined ||
        patch.trackId !== undefined ||
        patch.repo !== undefined ||
        patch.acceptanceCriteria !== undefined ||
        patch.reviewer !== undefined ||
        patch.metadataJson !== undefined;
      let updatedTicket: ProjectTicket = preTicket;
      if (hasTicketFields) {
        const now = Date.now();
        updatedTicket = await commit("ticket.update", `ticket:update:${taskId}:${randomUUID()}`, (snap) => {
          const existing = snap.ticketsByTaskId.get(taskId);
          if (!existing) {
            throw new LensStoreError("precondition_failed", `Ticket for task ${taskId} not found`);
          }
          const nextTicket: ProjectTicket = {
            ...existing,
            kind: patch.kind !== undefined ? patch.kind : existing.kind,
            trackId: patch.trackId !== undefined ? patch.trackId : existing.trackId,
            repo: patch.repo !== undefined ? patch.repo : existing.repo,
            acceptanceCriteria:
              patch.acceptanceCriteria !== undefined
                ? patch.acceptanceCriteria
                : existing.acceptanceCriteria,
            reviewer: patch.reviewer !== undefined ? patch.reviewer : existing.reviewer,
            metadataJson:
              patch.metadataJson !== undefined ? patch.metadataJson : existing.metadataJson,
            updatedAt: now,
            revision: existing.revision + 1,
          };
          return {
            ops: [
              {
                table: "project_tickets",
                op: "update",
                set: {
                  kind: nextTicket.kind,
                  track_id: nextTicket.trackId,
                  repo: nextTicket.repo,
                  acceptance_criteria: nextTicket.acceptanceCriteria,
                  reviewer: nextTicket.reviewer,
                  metadata_json: nextTicket.metadataJson,
                  updated_at: nextTicket.updatedAt,
                  revision: nextTicket.revision,
                },
                filter: [{ col: "task_id", op: "eq", value: taskId }],
                expectChanges: { min: 1, max: 1 },
              },
            ],
            result: nextTicket,
            taskId,
          };
        });
        if (!hasTaskFields) {
          await tasks.touchTask(taskId, now);
        }
      } else if (hasTaskFields) {
        const now = updatedTask?.updatedAt ?? Date.now();
        updatedTicket = await commit("ticket.touch", `ticket:touch:${taskId}:${randomUUID()}`, (snap) => {
          const existing = snap.ticketsByTaskId.get(taskId);
          if (!existing) {
            throw new LensStoreError("precondition_failed", `Ticket for task ${taskId} not found`);
          }
          const nextTicket: ProjectTicket = {
            ...existing,
            updatedAt: Math.max(now, existing.updatedAt),
            revision: existing.revision + 1,
          };
          return {
            ops: [
              {
                table: "project_tickets",
                op: "update",
                set: {
                  updated_at: nextTicket.updatedAt,
                  revision: nextTicket.revision,
                },
                filter: [{ col: "task_id", op: "eq", value: taskId }],
                expectChanges: { min: 1, max: 1 },
              },
            ],
            result: nextTicket,
            taskId,
          };
        });
      }
      try {
        const refreshed = await service.getTicket(taskId);
        if (refreshed) return refreshed;
      } catch (error) {
        onError?.(error);
      }
      return {
        task: updatedTask ?? (await tasks.getTask(taskId))!,
        ticket: updatedTicket,
        links: preSnap.linksByTask.get(taskId) ?? [],
        reviews: preSnap.reviewsByTask.get(taskId) ?? [],
      };
    },
    async addTicketLink(input) {
      const now = Date.now();
      const id = input.id?.trim() || `lnk_${randomUUID()}`;
      const row: LensRow = {
        id,
        source_task_id: input.sourceTaskId,
        target_task_id: input.targetTaskId ?? null,
        kind: input.kind,
        to_type: input.toType ?? null,
        to_ref: input.toRef ?? null,
        to_version: input.toVersion ?? null,
        state: "active",
        metadata_json: input.metadataJson ?? "{}",
        created_by: input.createdBy,
        created_at: now,
      };
      await commit("ticket.link.add", `ticket:link:${id}`, (snap) => {
        const ops: LensWriteOp[] = [{ table: "ticket_links", op: "insert", row }];
        const existingTicket = snap.ticketsByTaskId.get(input.sourceTaskId);
        if (existingTicket) {
          ops.push({
            table: "project_tickets",
            op: "update",
            set: {
              updated_at: Math.max(now, existingTicket.updatedAt),
              revision: existingTicket.revision + 1,
            },
            filter: [{ col: "task_id", op: "eq", value: input.sourceTaskId }],
            expectChanges: { min: 1, max: 1 },
          });
        }
        return { ops, result: undefined, taskId: input.sourceTaskId };
      });
      await tasks.touchTask(input.sourceTaskId, now).catch(() => {});
      return toLink(row);
    },
    async removeTicketLink(id) {
      const now = Date.now();
      const sourceTaskId = await commit("ticket.link.remove", `ticket:link:rm:${id}:${randomUUID()}`, (snap) => {
        let owner: string | null = null;
        for (const [taskId, links] of snap.linksByTask) {
          if (links.some((l) => l.id === id)) {
            owner = taskId;
            break;
          }
        }
        const ops: LensWriteOp[] = [
          { table: "ticket_links", op: "delete", filter: [{ col: "id", op: "eq", value: id }] },
        ];
        const existingTicket = owner ? snap.ticketsByTaskId.get(owner) : undefined;
        if (owner && existingTicket) {
          ops.push({
            table: "project_tickets",
            op: "update",
            set: {
              updated_at: Math.max(now, existingTicket.updatedAt),
              revision: existingTicket.revision + 1,
            },
            filter: [{ col: "task_id", op: "eq", value: owner }],
            expectChanges: { min: 1, max: 1 },
          });
        }
        return { ops, result: owner, ...(owner ? { taskId: owner } : {}) };
      });
      if (sourceTaskId) {
        await tasks.touchTask(sourceTaskId, now).catch(() => {});
      }
      return true;
    },
    async recordReview(input) {
      const now = Date.now();
      const id = input.id?.trim() || `rev_${randomUUID()}`;
      const row: LensRow = {
        id,
        task_id: input.taskId,
        round: input.round,
        reviewer: input.reviewer,
        verdict: input.verdict,
        summary: input.summary ?? "",
        created_at: now,
        updated_at: now,
      };
      await commit("ticket.review.record", `ticket:rev:${id}`, (snap) => {
        const ops: LensWriteOp[] = [
          { table: "ticket_reviews", op: "upsert", conflictColumns: ["id"], row },
        ];
        const existingTicket = snap.ticketsByTaskId.get(input.taskId);
        if (existingTicket) {
          ops.push({
            table: "project_tickets",
            op: "update",
            set: {
              updated_at: Math.max(now, existingTicket.updatedAt),
              revision: existingTicket.revision + 1,
            },
            filter: [{ col: "task_id", op: "eq", value: input.taskId }],
            expectChanges: { min: 1, max: 1 },
          });
        }
        return { ops, result: undefined, taskId: input.taskId };
      });
      await tasks.touchTask(input.taskId, now).catch(() => {});
      return toReview(row);
    },
    async listTracks(projectId) {
      const snap = await loadSnapshot();
      return projectId === undefined
        ? [...snap.tracks]
        : snap.tracks.filter((tr) => tr.projectId === projectId);
    },
    async saveTrack(input) {
      const now = Date.now();
      const id = input.id?.trim() || `trk_${randomUUID()}`;
      const saved = await commit("track.save", `track:save:${id}:${randomUUID()}`, (snap) => {
        const existing = snap.tracks.find((t) => t.id === id);
        const refNumber = existing?.refNumber ?? allocateNextRef(snap, "track");
        const row: LensRow = {
          id,
          project_id: input.projectId,
          ref_number: refNumber,
          name: input.name,
          summary: input.summary ?? "",
          position: input.position ?? 0,
          state: input.state ?? "active",
          created_at: existing?.createdAt ?? now,
          updated_at: now,
        };
        const ops: LensWriteOp[] = [
          { table: "project_tracks", op: "upsert", conflictColumns: ["id"], row },
        ];
        if (!existing && refNumber > (snap.counters.get("track") ?? 0)) {
          ops.push({
            table: "ticket_ref_counters",
            op: "upsert",
            conflictColumns: ["name"],
            row: { name: "track", value: refNumber },
          });
        }
        return { ops, result: toTrack(row) };
      });
      return saved;
    },
    async listDecisions(projectId) {
      const snap = await loadSnapshot();
      return projectId === undefined
        ? [...snap.decisions]
        : snap.decisions.filter((d) => d.projectId === projectId);
    },
    async saveDecision(input) {
      const now = Date.now();
      const id = input.id?.trim() || `dec_${randomUUID()}`;
      const saved = await commit("decision.save", `decision:save:${id}:${randomUUID()}`, (snap) => {
        const existing = snap.decisions.find((d) => d.id === id);
        const refNumber = existing?.refNumber ?? allocateNextRef(snap, "decision");
        const row: LensRow = {
          id,
          project_id: input.projectId,
          ref_number: refNumber,
          title: input.title,
          status: input.status ?? "proposed",
          summary: input.summary ?? "",
          options_json: input.optionsJson ?? "[]",
          rationale: input.rationale ?? "",
          superseded_by: input.supersededBy ?? null,
          created_at: existing?.createdAt ?? now,
          updated_at: now,
        };
        const ops: LensWriteOp[] = [
          { table: "project_decisions", op: "upsert", conflictColumns: ["id"], row },
        ];
        if (!existing && refNumber > (snap.counters.get("decision") ?? 0)) {
          ops.push({
            table: "ticket_ref_counters",
            op: "upsert",
            conflictColumns: ["name"],
            row: { name: "decision", value: refNumber },
          });
        }
        return { ops, result: toDecision(row) };
      });
      return saved;
    },
  };

  return service;
}
