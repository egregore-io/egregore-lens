import { useMemo, useSyncExternalStore } from "react";
import {
  actionItemKind,
  boardIntentCurrent,
  captureBoardIntent,
  currentActionItemsVisit,
  dispatchBoardGesture,
  installWindowReviewMetadata,
  doneColumnOf,
  firstActionColumnOfKind,
  NO_DONE_COLUMN,
  surfaceUserActionError,
  listRegisteredProjectIntegrations,
  type ProjectIntegrationContribution,
  type Actionable,
  type BoardIntent,
  type PersistedActionItem,
  type ProjectMeta,
} from "@/ui/extensions/host";
import type { AdmittedDecision, DecisionAnswer } from "./projectDecisions";
import type { ProjectOpenDecisions } from "./useProjectOpenDecisions";

import { officialProjectIntegration } from "./projectDependencyState";
import type { ProjectsHomeArchivePrompt } from "./ProjectsHomeCardsModel";

type ScopedProject = Pick<ProjectMeta, "id" | "name" | "icon" | "color">;

type Undo = (current?: ProjectOpenDecisions) => Promise<void>;
const ticketReview = () => {
  const board = officialProjectIntegration(listRegisteredProjectIntegrations(), "action-board")?.integration;
  if (board?.contract !== "lens.project-action-board" || board.version !== 1) return undefined;
  return board.ticketReview;
};
type Review = ProjectIntegrationContribution["ticketReview"];
type NeedBody =
  | { kind: "ticket" | "install"; ticket: PersistedActionItem; review: Review }
  | { kind: "decision"; decision: AdmittedDecision; source: ProjectOpenDecisions }
  | { kind: "discussion"; threadId: string; ticket: PersistedActionItem }
  | { kind: "archive"; prompt: ProjectsHomeArchivePrompt };

export type ProjectsHomeNeed = {
  key: string;
  intent: BoardIntent;
  project: ScopedProject;
  since: number;
  title: string;
  ref: string | null;
  askedBy: string | null;
  askerId?: string | null;
  why: string;
  body: NeedBody;
};

export function buildProjectsHomeNeeds({
  project,
  items,
  tickets,
  decisions,
  archive,
}: {
  project: ScopedProject;
  items: readonly Actionable[];
  tickets: readonly PersistedActionItem[];
  decisions: ProjectOpenDecisions;
  archive?: ProjectsHomeArchivePrompt | null;
}): ProjectsHomeNeed[] {
  const view = decisions.view;
  const choices = view.state === "current" || view.state === "stale" ? view.decisions : [];
  const review = ticketReview();
  const ticketById = new Map(tickets.map((ticket) => [ticket.id, ticket]));
  const decisionById = new Map(choices.map((decision) => [decision.id, decision]));
  const rows: ProjectsHomeNeed[] = [];
  for (const item of items) {
    const target = item.target;
    let body: NeedBody;
    if (target.kind === "decision") {
      const decision = decisionById.get(target.decisionId);
      if (!decision) continue;
      body = { kind: "decision", decision, source: decisions };
    } else if (target.kind === "ticket") {
      const ticket = ticketById.get(target.taskId);
      if (!ticket) continue;
      body = { kind: item.action === "install" ? "install" : "ticket", ticket, review };
    } else if (target.kind === "discussion") {
      const ticket = ticketById.get(target.taskId);
      if (!ticket) continue;
      body = { kind: "discussion", threadId: target.threadId, ticket };
    } else {
      continue;
    }
    const ticket = body.kind === "ticket" || body.kind === "install" ? body.ticket : null;
    const intent = captureBoardIntent(project.id, ticket?.id ?? item.key, ticket !== null);
    rows.push({ ...item, key: project.id + "/" + item.key, intent, project, body });
  }
  if (archive)
    rows.push({
      key: project.id + "/archive",
      intent: captureBoardIntent(project.id, project.id),
      project,
      since: archive.lastActivityAt,
      title: `Archive ${project.name}?`,
      ref: null,
      askedBy: null,
      why: `Quiet for ${archive.quietDays} days`,
      body: { kind: "archive", prompt: archive },
    });
  return rows;
}

/** Transient Undo receipts, shared by the global queue, project cards and the right rail.
 * A deferred write survives leaving the page. Its captured runtime, row and version still
 * have to match before dispatch. Nothing here is a second copy of Action Board state. */
type Receipt = { row: ProjectsHomeNeed; visit: number; label: string; undo?: Undo };
let receipts: readonly Receipt[] = [];
const listeners = new Set<() => void>();
export const readNeedReceipts = () => receipts;
export const subscribeNeedReceipts = (notify: () => void) => {
  listeners.add(notify);
  return () => {
    listeners.delete(notify);
  };
};

export function useNeedReceipts() {
  const all = useSyncExternalStore(subscribeNeedReceipts, readNeedReceipts, readNeedReceipts);
  const visit = currentActionItemsVisit();
  return useMemo(() => all.filter((receipt) => receipt.visit === visit), [all, visit]);
}

export function usePendingProjectsHomeKeys(): ReadonlySet<string> {
  const receipts = useNeedReceipts();
  return useMemo(() => new Set(receipts.map((receipt) => receipt.row.key)), [receipts]);
}

const publish = (next: readonly Receipt[]) => {
  receipts = next;
  for (const notify of listeners) notify();
};
const replace = (previous: Receipt, next?: Receipt) => {
  if (!receipts.includes(previous)) return;
  publish(receipts.flatMap((entry) => (entry !== previous ? [entry] : next ? [next] : [])));
};
const begin = (row: ProjectsHomeNeed, label: string) => {
  const intent = row.intent;
  if (!boardIntentCurrent(intent)) return null;
  if (receipts.some((entry) => entry.row.key === row.key && entry.visit === intent.visit)) return null;
  const receipt = { row, visit: intent.visit, label };
  publish([...receipts, receipt]);
  return receipt;
};
const report = (error: unknown, row: ProjectsHomeNeed) =>
  surfaceUserActionError(error, { area: "projects.home", action: "needs-you", message: row.title });

export function deferNeedWrite(row: ProjectsHomeNeed, label: string, write: () => Promise<unknown>) {
  const intent = row.intent;
  const initial = begin(row, label);
  if (!initial) return;
  const receipt = {
    ...initial,
    undo: async () => {
      clearTimeout(timer);
      replace(receipt);
    },
  };
  const timer = window.setTimeout(async () => {
    replace(receipt, initial);
    try {
      if (boardIntentCurrent(intent)) await write();
    } catch (error) {
      if (boardIntentCurrent(intent)) report(error, row);
    } finally {
      replace(initial);
    }
  }, 5000);
  replace(initial, receipt);
}

export async function recordNeed(row: ProjectsHomeNeed, label: string, write: () => Promise<Undo | undefined>) {
  const initial = begin(row, label);
  if (!initial) return;
  try {
    const undo = await write();
    if (!undo) {
      replace(initial);
      return;
    }
    const receipt = {
      ...initial,
      undo: async (current?: ProjectOpenDecisions) => {
        if (!receipts.includes(receipt) || !boardIntentCurrent(row.intent)) return;
        clearTimeout(timer);
        replace(receipt, initial);
        try {
          await undo(current);
        } catch (error) {
          report(error, row);
        } finally {
          replace(initial);
        }
      },
    };
    const timer = window.setTimeout(() => replace(receipt), 5000);
    replace(initial, receipt);
  } catch (error) {
    replace(initial);
    report(error, row);
  }
}

export function canUndoDecision(original: ProjectOpenDecisions, current: ProjectOpenDecisions) {
  const binding = original.undoScope ?? original.reopen;
  return !!binding && binding === (current.undoScope ?? current.reopen) && !!current.reopen;
}

export async function recordDecision(
  body: Extract<NeedBody, { kind: "decision" }>,
  answer: DecisionAnswer,
  onceRecorded?: () => Promise<void>,
): Promise<Undo | undefined> {
  if (!body.source.answer) throw new Error("This window cannot record an answer.");
  const result = await body.source.answer(body.decision, answer, ...(onceRecorded ? [onceRecorded] as const : []));
  if (!result.ok) throw new Error(result.message);
  const revision = result.revision;
  if (!body.source.reopen || revision === undefined) return;
  return async (current = body.source) => {
    if (!current.reopen || !canUndoDecision(body.source, current))
      throw new Error("Decisions changed in this window. Nothing was recorded.");
    const result = await current.reopen({ id: body.decision.id, ref: body.decision.ref, revision });
    if (!result.ok) throw new Error(result.message);
  };
}

function moveInstallWindow(ticket: PersistedActionItem, scheduledStart: string) {
  const priorEnd = Date.parse(ticket.scheduledEnd);
  const duration = priorEnd - Date.parse(ticket.scheduledStart);
  const start = Date.parse(scheduledStart);
  let scheduledEnd = "";
  if (Number.isFinite(duration) && duration >= 0) {
    const end = new Date(start + duration);
    // The board's datetime-local fields store wall time. Keep the original
    // duration even if the new window crosses a daylight-saving boundary.
    const local = new Date(end.getTime() - end.getTimezoneOffset() * 60_000);
    scheduledEnd = local.toISOString().slice(0, 19).replace(/:00$/, "");
  } else if (priorEnd >= start) {
    scheduledEnd = ticket.scheduledEnd;
  }
  return { scheduledStart, scheduledEnd };
}

type TicketChange =
  { kind: "accept" | "approve-install" } | { kind: "return"; reason: string } | { kind: "later"; time: string };

/** Changing a ticket to Done closes its discussions. Hold the command for the Undo
 * interval rather than trying to reopen those discussions after a completed write. */
export function changeNeedTicket(row: ProjectsHomeNeed, ticket: PersistedActionItem, change: TicketChange) {
  const scope = ticket.egregoreProjectId;
  const intent = row.intent;
  let patch: Partial<PersistedActionItem>;
  let note: string | undefined;
  let label: string;
  if (change.kind === "return") {
    const active = firstActionColumnOfKind(scope, "active");
    if (!active) {
      report(new Error("This board has no active column."), row);
      return;
    }
    patch = { status: active.id, assignee: { type: "user", id: row.askedBy ?? "" } };
    note = change.reason;
    label = "Sending back";
  } else if (change.kind === "approve-install") {
    patch = { metadata: installWindowReviewMetadata(ticket, "approved") };
    note = "Install window approved.";
    label = "Approving window";
  } else if (change.kind === "later") {
    const window = moveInstallWindow(ticket, change.time);
    patch = { ...window, metadata: installWindowReviewMetadata({ ...ticket, ...window }, "deferred") };
    note = "Install window moved to " + change.time.replace("T", " ");
    label = "Rescheduling";
  } else {
    const done = doneColumnOf(scope);
    if (!done) {
      report(new Error(NO_DONE_COLUMN), row);
      return;
    }
    patch = { status: done };
    label = actionItemKind(ticket) === "review" ? "Accepting" : "Marking done";
  }
  const body = row.body;
  const review = body.kind === "ticket" || body.kind === "install" ? body.review : undefined;
  if (!review) return;
  deferNeedWrite(row, label, () =>
    dispatchBoardGesture(intent, () => {
      if (ticketReview() !== review)
        throw new Error("Action Board changed. Open the current ticket and try again.");
      if (change.kind === "accept" && doneColumnOf(scope) !== patch.status)
        throw new Error("The board's Done column changed. Open the current ticket and try again.");
      if (change.kind === "return" && firstActionColumnOfKind(scope, "active")?.id !== patch.status)
        throw new Error("The board's active column changed. Open the current ticket and try again.");
      return review.save(
        ticket.id,
        patch,
        {
          expectedProjectId: scope,
          expectedUpdatedAt: ticket.updatedAt,
          ...(note ? { updateNote: note } : {}),
        },
        intent.visit,
      );
    }),
  );
}
