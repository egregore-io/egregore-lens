import type { ActionDecision, PersistedActionItem } from "@/runtime/types/projects";
import { inWords } from "@/threads/commentMessage";
import { LensStoreError } from "@/threads/storage/transport";
import { boardThreadOwner, boardThreadSubject, type BoardThreadSource } from "../actionColumns/threadLifecycle";

export type OwnerBoard = Omit<BoardThreadSource["actionItems"], "getDecision"> & {
  getDecision(id: string): Promise<Pick<ActionDecision, "id" | "ref" | "project_id" | "state" | "revision"> & { title?: string }>;
  get(id: string): Promise<Pick<PersistedActionItem, "id" | "ref" | "egregoreProjectId" | "status" | "updatedAt"> & { title?: string }>;
};

async function ticket(board: OwnerBoard, id: string) {
  try {
    return await board.get(id);
  } catch (error) {
    if (error instanceof Error && /\bUnknown board item\b/.test(error.message)) {
      throw new LensStoreError("not_found", "Ticket not found");
    }
    throw error;
  }
}

async function decision(board: OwnerBoard, id: string) {
  try {
    return await board.getDecision(id);
  } catch (error) {
    if (error instanceof Error && /\baction decision not found\b/.test(error.message)) {
      throw new LensStoreError("not_found", "Decision not found");
    }
    throw error;
  }
}

/** The project and visible reference of a ticket or decision now. */
export async function boardPlace(board: OwnerBoard, kind: "task" | "decision", id: string) {
  if (kind === "decision") {
    const { project_id, ref } = await decision(board, id);
    return { projectId: project_id, subjectRef: ref };
  }
  const { egregoreProjectId, ref } = await ticket(board, id);
  return { projectId: egregoreProjectId || null, subjectRef: ref ?? null };
}

/** `T-7 "Ship the report", In Progress`: a ticket or decision as an agent is told of it, as it stands now. */
async function describeOnBoard(board: OwnerBoard, kind: "task" | "decision", id: string) {
  const named = (ref: string | null | undefined, title: string | undefined, state: string) =>
    `${ref} ${title ? `"${inWords(title)}", ` : ""}${state}`;
  if (kind === "decision") {
    const { ref, title, state } = await decision(board, id);
    return { on: named(ref, title, state) };
  }
  const { ref, title, status, egregoreProjectId } = await ticket(board, id);
  const { columns } = await board.listColumns(egregoreProjectId);
  const column = columns.find(one => one.id === status) as { name?: string } | undefined;
  return { on: named(ref, title, column?.name?.trim() || status), more: "lens projects ticket show " + ref };
}

/**
 * Who owns the discussions on a ticket or decision, read from the Board. Only
 * this one is asked for: a mounted discussion asks again every few seconds.
 */
export async function boardOwner(board: OwnerBoard, generation: () => number | null, kind: "task" | "decision", id: string) {
  const source: BoardThreadSource = {
    generation,
    actionItems: {
      ...board, list: async () => ({ items: [await ticket(board, id)] }),
      getDecision: decisionId => decision(board, decisionId),
    },
  };
  const scope = { subject: boardThreadSubject(kind, id), kind, key: id, ...await boardPlace(board, kind, id) } as const;
  const owner = await boardThreadOwner(source, scope);
  return {
    describe: () => describeOnBoard(board, kind, id), subject: owner.subject, kind: owner.kind, key: owner.key, projectId: owner.projectId, subjectRef: owner.subjectRef,
    closedReason: owner.closedReason, subjectClosed: owner.subjectClosed,
    // A new title or a move between two open columns leaves the discussion's
    // rules as they were. Only the project, the alias and open or done count.
    async assertCurrent() {
      const latest = await boardThreadOwner(source, scope);
      if (latest.closedReason !== owner.closedReason) {
        throw new LensStoreError("conflict", "Its ticket or decision was closed or reopened meanwhile");
      }
    },
  };
}
