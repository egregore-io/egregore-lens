import { isOpaqueInternalId } from "@/lib/humanLabels";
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
import type { NeedsYouItem } from "@/runtime/types/projects";
import type { AdmittedDecision, DecisionAnswer, DecisionNotice } from "./projectDecisions";
import { decidedOnBoard, requestSubject, systemRequester, toMs } from "./needsYouRequest";
import type { NeedsYouQueue } from "./useNeedsYouQueue";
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
  /** `about`: the ticket this decision is about. */
  | { kind: "decision"; decision: AdmittedDecision; source: ProjectOpenDecisions; about?: PersistedActionItem }
  /** Something an agent asked for outside the board: a command, a sign-in, an answer in a chat. */
  | { kind: "request"; item: NeedsYouItem; queue: NeedsYouQueue }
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
      const about = decision.linkedTicketId ? ticketById.get(decision.linkedTicketId) : undefined;
      body = { kind: "decision", decision, source: decisions, about };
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

/** What agents asked for outside the board, as rows of the same list. What the board has as a decision stands there already. */
export function buildRequestNeeds(queue: NeedsYouQueue, projects: readonly ScopedProject[]): ProjectsHomeNeed[] {
  return queue.items.filter((item) => !decidedOnBoard(item)).map((item) => {
    const id = item.project_id ?? "";
    return {
      key: `${id}/request:${item.id}`,
      intent: captureBoardIntent(id, item.id),
      project: projects.find((project) => project.id === id) ?? { id, name: item.project_name ?? "", icon: null, color: null },
      since: toMs(item.created_at),
      title: requestSubject(item),
      ref: null,
      askedBy: systemRequester(item)
        ? null
        : (item.agent_name && !isOpaqueInternalId(item.agent_name) ? item.agent_name : null),
      askerId: item.agent_id || null,
      why: item.detail && item.detail !== item.reason ? item.detail : "",
      body: { kind: "request", item, queue },
    };
  });
}

/** Transient Undo receipts, shared by the global queue, project cards and the right rail.
 * A deferred write survives leaving the page. Its captured runtime, row and version still
 * have to match before dispatch. Nothing here is a second copy of Action Board state. */
const TICKET_UNDO_WINDOW_MS = 5_000;

type Receipt = {
  row: ProjectsHomeNeed; visit: number; label: string;
  /** Not stored yet. */
  saving?: boolean;
  undo?: Undo;
  /** Whether the one who asked was told. When not, the receipt stays until it is seen. */
  told?: DecisionNotice;
  /** Set when Undo refused because the ticket changed or its deadline passed. */
  changed?: string;
  retry?: () => void;
  retryLabel?: string;
  dismiss?: () => void;
};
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
  const receipt: Receipt = { row, visit: intent.visit, label, saving: true };
  publish([...receipts, receipt]);
  return receipt;
};
const report = (error: unknown, row: ProjectsHomeNeed) =>
  surfaceUserActionError(error, { area: "projects.home", action: "needs-you", message: row.title });

export function deferNeedWrite(row: ProjectsHomeNeed, label: string, write: () => Promise<unknown>) {
  const intent = row.intent;
  const initial = begin(row, label);
  if (!initial) return;
  const receipt: Receipt = {
    ...initial,
    saving: false,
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

/** `label`: what became of it, where that is known only afterwards. */
type NeedOutcome = { label?: string; undo?: Undo; told?: DecisionNotice };
export type NeedRecorded = { ok: true } | { ok: false; message: string; unconfirmed?: boolean };
/** Not a fault: what was asked for is refused with a reason the card says. */
export class NeedRefused extends Error {}
export class NeedUnconfirmed extends Error {}

/**
 * Gives one answer. While it is stored and for a moment after, a receipt
 * stands for the row; it says what was answered and takes it back where the
 * store can. `write` settles once the answer is stored.
 */
export async function recordNeed(
  row: ProjectsHomeNeed, label: string, write: () => Promise<Undo | NeedOutcome | undefined>,
): Promise<NeedRecorded> {
  const initial = begin(row, label);
  if (!initial) return { ok: false, message: "This was answered already, or it has changed. Nothing was sent." };
  let current: Receipt = initial;
  let timer: number | undefined;
  const show = (next?: Receipt) => {
    clearTimeout(timer);
    replace(current, next);
    if (next) current = next;
  };
  const settle = ({ label: outcome = label, undo, told }: NeedOutcome) => {
    const unheard = told?.notification;
    const trouble = !!unheard || !!told?.unsent;
    show({
      row, visit: initial.visit, label: outcome,
      ...(told && { told }),
      ...(undo && { undo: async (decisions?: ProjectOpenDecisions) => {
        if (!receipts.includes(current) || !boardIntentCurrent(row.intent)) return;
        show(initial);
        try {
          await undo(decisions);
          show();
        } catch (error) {
          const message = error instanceof Error ? error.message : "";
          if (error instanceof NeedRefused || /changed|stale|window ended/i.test(message)) {
            show({
              row, visit: initial.visit, label: outcome,
              changed: message || "This ticket changed. Open it to make changes.",
              dismiss: () => show(),
            });
          } else {
            report(error, row);
            show();
          }
        }
      } }),
      ...(trouble && { dismiss: () => show() }),
      ...(unheard && {
        retry: () => void unheard.retry().then((again) => settle({ label: outcome, undo, told: again })),
      }),
    });
    if (!trouble) timer = window.setTimeout(() => show(), TICKET_UNDO_WINDOW_MS);
  };
  try {
    const outcome = await write();
    settle(typeof outcome === "function" ? { undo: outcome } : outcome ?? {});
    return { ok: true };
  } catch (error) {
    show();
    if (error instanceof NeedUnconfirmed) return { ok: false, message: error.message, unconfirmed: true };
    if (!(error instanceof NeedRefused)) report(error, row);
    return { ok: false, message: error instanceof Error ? error.message : "It could not be saved." };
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

/** Writes the ticket change immediately and offers Undo against the saved revision. */
export function changeNeedTicket(row: ProjectsHomeNeed, ticket: PersistedActionItem, change: TicketChange) {
  const scope = ticket.egregoreProjectId;
  const intent = row.intent;
  let patch: Partial<PersistedActionItem>;
  let restorePatch: Partial<PersistedActionItem>;
  let note: string | undefined;
  let label: string;
  let undoLabel: string;
  if (change.kind === "return") {
    const active = firstActionColumnOfKind(scope, "active");
    if (!active) {
      report(new Error("This board has no active column."), row);
      return;
    }
    patch = { status: active.id, assignee: { type: "user", id: row.askedBy ?? "" } };
    restorePatch = { status: ticket.status, assignee: ticket.assignee };
    note = change.reason;
    label = "Sending back";
    undoLabel = "Sent back";
  } else if (change.kind === "approve-install") {
    patch = { metadata: installWindowReviewMetadata(ticket, "approved") };
    restorePatch = { metadata: ticket.metadata ?? {} };
    note = "Install window approved.";
    label = "Approving window";
    undoLabel = "Window approved";
  } else if (change.kind === "later") {
    const window = moveInstallWindow(ticket, change.time);
    patch = { ...window, metadata: installWindowReviewMetadata({ ...ticket, ...window }, "deferred") };
    restorePatch = {
      scheduledStart: ticket.scheduledStart ?? "",
      scheduledEnd: ticket.scheduledEnd ?? "",
      metadata: ticket.metadata ?? {},
    };
    note = "Install window moved to " + change.time.replace("T", " ");
    label = "Rescheduling";
    undoLabel = "Window rescheduled";
  } else {
    const done = doneColumnOf(scope);
    if (!done) {
      report(new Error(NO_DONE_COLUMN), row);
      return;
    }
    patch = { status: done };
    restorePatch = { status: ticket.status };
    label = actionItemKind(ticket) === "review" ? "Accepting" : "Marking done";
    undoLabel = actionItemKind(ticket) === "review" ? "Accepted" : "Marked done";
  }
  const body = row.body;
  const review = body.kind === "ticket" || body.kind === "install" ? body.review : undefined;
  if (!review) return;
  void recordNeed(row, label, async () => {
    const saved = await dispatchBoardGesture(intent, () => {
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
          ...(change.kind === "accept" ? { deferDiscussionCloseMs: TICKET_UNDO_WINDOW_MS } : {}),
        },
        intent.visit,
      );
    });
    const savedUpdatedAt = saved?.updatedAt;
    if (savedUpdatedAt === undefined) return { label: undoLabel };
    const deadlineAt = Date.now() + TICKET_UNDO_WINDOW_MS;
    return {
      label: undoLabel,
      undo: async () => {
        if (Date.now() > deadlineAt) {
          throw new NeedRefused("The Undo window ended. Open the ticket to make changes.");
        }
        await dispatchBoardGesture(intent, () => {
          if (ticketReview() !== review)
            throw new Error("Action Board changed. Open the current ticket and try again.");
          return review.save(
            ticket.id,
            restorePatch,
            {
              expectedProjectId: scope,
              expectedUpdatedAt: savedUpdatedAt,
              ...(change.kind === "accept" ? { requirePendingDiscussionClose: true } : {}),
            },
            intent.visit,
          );
        });
      },
    };
  });
}
