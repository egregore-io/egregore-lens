import type { ActionColumn, ActionDecision, PersistedActionItem } from "@/runtime/types/projects";
import { subjectFilter } from "@/threads/subjects";
import type { Scope } from "@/threads/storage/discussion";
import { prepareTerminalClose, terminalState } from "@/threads/storage/lifecycle";
import { LensStoreError, type LensStoreTransport } from "@/threads/storage/transport";

// The installed runtime supplies actionItems and () => lensRuntimeVisitFor(runtime).
// Only these Board projections participate in discussion ownership.
type Ticket = Pick<PersistedActionItem, "id" | "ref" | "egregoreProjectId" | "status" | "updatedAt">;
type Column = Pick<ActionColumn, "id" | "project_scope" | "kind">;
type Decision = Pick<ActionDecision, "id" | "ref" | "project_id" | "state" | "revision">;
export type BoardThreadSource = {
  generation(): number | null;
  actionItems: {
    list(): Promise<{ items: Ticket[] }>;
    listColumns(project: string): Promise<{ project_scope: string; columns: Column[] }>;
    getDecision?(id: string): Promise<Decision>;
    listDecisions(input: { project_id?: string; cursor?: string; limit: number }): Promise<{
      decisions: Decision[]; has_more: boolean; next_cursor: string | null;
    }>;
  };
};

function requireOwner(valid: unknown): asserts valid {
  if (!valid) throw new LensStoreError("conflict", "Discussion owner is missing or has changed");
}

async function evidence(source: BoardThreadSource, scope: Scope, checkVisit: () => void) {
  checkVisit();
  const board = source.actionItems;
  const { kind, key, projectId, subjectRef } = scope;
  if (kind === "task") {
    const { items } = await board.list();
    checkVisit();
    const matches = items.filter(item => item.id === key);
    const [ticket] = matches;
    requireOwner(matches.length === 1 && ticket.egregoreProjectId === (projectId ?? "")
      && (ticket.ref ?? null) === subjectRef && Number.isSafeInteger(ticket.updatedAt));
    const { status, updatedAt, egregoreProjectId } = ticket;
    // The Board already serves legacy aliases through the project fallback.
    // Resolve that served ID against fresh columns. knownItemKind's provisional
    // built-ins are suitable for rendering, not for authorizing a close.
    const { project_scope, columns } = await board.listColumns(egregoreProjectId);
    checkVisit();
    const matching = columns.filter(column => column.id === status);
    requireOwner(project_scope === egregoreProjectId && matching.length === 1 && matching[0].project_scope === project_scope);
    return { state: matching[0].kind, ownerRevision: updatedAt, column: status };
  }
  requireOwner(kind === "decision");
  const current = (decision: Decision) => {
    requireOwner(decision.id === key && decision.project_id === projectId && decision.ref === subjectRef
      && Number.isSafeInteger(decision.revision));
    return { state: decision.state, ownerRevision: decision.revision, column: null };
  };
  if (board.getDecision) {
    const decision = await board.getDecision(key);
    checkVisit();
    return current(decision);
  }
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const page = await board.listDecisions({
      ...(projectId === null ? {} : { project_id: projectId }), ...(cursor ? { cursor } : {}), limit: 100,
    });
    checkVisit();
    const matches = page.decisions.filter(item => item.id === key);
    if (matches.length) {
      requireOwner(matches.length === 1);
      return current(matches[0]);
    }
    const next = page.next_cursor;
    requireOwner(page.has_more && next && !cursors.has(next));
    cursors.add(next);
    cursor = next;
  }
}

/** Board IDs are stable across moves and renames. Project and visible
 * reference are current ownership evidence, never part of the revision key. */
export function boardThreadSubject(kind: "task" | "decision", key: string) {
  requireOwner(kind === "task" || kind === "decision");
  const [, canonical] = subjectFilter(kind === "task" ? { kind, taskId: key } : { kind, decisionId: key });
  requireOwner(canonical === key);
  return JSON.stringify(["lens.action-board", kind, 1, key]);
}

/** Resolve a pre-authorized subject and recheck its owner just before dispatch. */
export async function boardThreadOwner(source: BoardThreadSource, scope: Scope) {
  const visit = source.generation();
  const checkVisit = () => requireOwner(visit !== null && source.generation() === visit);
  const captured = { ...scope };
  requireOwner(captured.kind === "task" || captured.kind === "decision");
  requireOwner(captured.subject === boardThreadSubject(captured.kind, captured.key));
  const first = await evidence(source, captured, checkVisit);
  checkVisit();
  return {
    ...captured, ...terminalState(captured, first.state), state: first.state, ownerRevision: first.ownerRevision,
    async assertCurrent() {
      const latest = await evidence(source, captured, checkVisit);
      checkVisit();
      requireOwner(latest.state === first.state && latest.ownerRevision === first.ownerRevision && latest.column === first.column);
    },
  };
}

/** Only the writer's committed transition supplies this intent. Replaying a
 * listing of terminal decisions could close new, valid follow-up discussions. */
export async function prepareBoardTransition(
  store: Pick<LensStoreTransport, "read" | "batch">, source: BoardThreadSource, scope: Scope,
  { state, ownerRevision, mutationId, nowMs }: { state: string; ownerRevision: number; mutationId: string; nowMs: number },
) {
  const owner = await boardThreadOwner(source, scope);
  requireOwner(owner.state === state && owner.ownerRevision === ownerRevision);
  const close = await prepareTerminalClose(store, owner, state, { mutationId, nowMs });
  let dispatched: Promise<string[]> | undefined;
  return () => dispatched ??= close().catch(error => {
    dispatched = undefined;
    throw error;
  });
}
