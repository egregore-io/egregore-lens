// Operator-only ticket close (Done / Abandon) and reopen workflow shared by
// the ticket card, the board row menu, and the ticket peek.
//
// Invariants:
// - Status + optional closing note write atomically through the caller's
//   sanctioned `performUpdate` seam (`updateActionBoardItem`) with
//   `expectedProjectId` + `expectedUpdatedAt` (stale/moved tickets fail closed).
// - That a ticket was closed or reopened is told to its owner by the Action Board
//   itself (`board/hooks.py`), as a notification. Nothing here writes in the person's name.
// - Only a closing note the person typed is sent as their message. It runs ONLY after the
//   ticket write succeeds, targets strictly the ticket's own linked agent on this project (exact `targetId`
//   first, then unique linked label; never guesses among namesakes and never
//   falls back to PM/other agents), and uses a deterministic C35-valid
//   idempotency key (`^[A-Za-z0-9._:-]{1,128}$`) reused on retry.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLensRuntimeOptional, type PersistedActionItem } from "@/runtime";
import type { CommentDelivery, CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import {
  BoardGestureRefused,
  NO_DONE_COLUMN,
  boardIntentCurrent,
  builtInColumns,
  captureBoardIntent,
  columnsFor,
  columnsState,
  isDone,
  isDropped,
  useActionColumnScopes,
  useActionColumnsRevision,
  type ActionColumnsResult,
  type BoardIntent,
} from "@/stores/actionColumns";
import { isPersonAssignee } from "@/stores/actionables/actionables";
import { isOpaqueAgentId } from "@/lib/humanLabels";
import { useProjectCommentDelivery } from "./commentDelivery";
import { said, wordOf } from "@/lib/boardWord";

export type TicketCloseOutcome = "done" | "abandoned";
/** What the person can answer: close it, one way or the other, or send it back to work. */
export type TicketAnswer = TicketCloseOutcome | "back";

export const MAX_TICKET_CLOSE_NOTE_CHARS = 500;

export const NO_DROPPED_COLUMN =
  "This board has no cancelled/abandoned column (or its columns are not read yet): nothing was changed.";
export const NO_ACTIVE_COLUMN =
  "This board has no column for work in progress to send this ticket back to: nothing was changed.";
export const COLUMNS_UNAVAILABLE =
  "This board's columns could not be read: nothing was changed.";
export const NO_OPEN_COLUMN =
  "This board has no open column to reopen this ticket into: nothing was changed.";

export type TicketCloseSubject = Pick<
  PersistedActionItem,
  "id" | "ref" | "title" | "status" | "assignee" | "egregoreProjectId" | "updatedAt" | "completedAt"
>;

export type TicketOwnerResolution =
  | { status: "none" }
  | { status: "person"; owner: string; displayName?: string }
  | { status: "loading"; owner: string; displayName?: string }
  | { status: "ready"; owner: string; displayName?: string; target: CommentDeliveryTarget }
  | { status: "ambiguous"; owner: string; displayName?: string; reason: string }
  | { status: "unavailable"; owner: string; displayName?: string; reason: string };

export type TicketNotificationNotice = {
  tone: "warning" | "info";
  message: string;
  retry?: {
    target: CommentDeliveryTarget;
    text: string;
    key: string;
  };
};

export type TicketLifecycleResult =
  | { ok: true; notice: TicketNotificationNotice | null }
  | { ok: false };

export type TicketUpdateFn = (
  id: string,
  patch: Partial<PersistedActionItem>,
  options: { expectedProjectId?: string; expectedUpdatedAt?: number; updateNote?: string },
  intent?: BoardIntent,
) => Promise<PersistedActionItem>;

function targetIdentity(target: CommentDeliveryTarget): string {
  return JSON.stringify([target.linkId, target.recipient]);
}

function cleanErrorText(error: unknown, fallback: string): string {
  const raw = error instanceof Error && error.message ? error.message : String(error || "");
  const cleaned = raw
    .replace(/^Error invoking remote method '[^']*':\s*/, "")
    .replace(/^(?:Runtime|Value)?Error:\s*/, "")
    .replace(/^[a-z_]+\.[a-z_]+:\s*/, "")
    .trim();
  return cleaned || fallback;
}

/** Collapse newlines/tabs and strip control chars so backend `_clean_single_line` accepts it. */
export function sanitizeTicketCloseNote(raw: string): string | undefined {
  const normalized = raw
    .replace(/[\r\n\t]+/g, " ")
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f]/g, "")
    .replace(/\s{2,}/g, " ")
    .trim();
  return normalized.length > 0 ? normalized : undefined;
}

/** Deterministic C35/Nexus-valid idempotency key (`^[A-Za-z0-9._:-]{1,128}$`). */
export function ticketLifecycleIdempotencyKey(
  ticketId: string,
  updatedAt: number,
  outcome?: TicketAnswer,
): string {
  const safeId = ticketId.replace(/[^A-Za-z0-9._:-]/g, "_").slice(0, 64) || "ticket";
  const suffix = outcome ? `:${outcome}` : "";
  const stamp = Number.isFinite(updatedAt) ? Math.trunc(updatedAt) : 0;
  return `lens-ticket-close:${safeId}${suffix}:${stamp}`.slice(0, 128);
}

function ownerLabelForDisplay(owner: string, delivery: CommentDelivery | null): string {
  const exact = delivery?.targets.find((target) => target.recipient.targetId === owner);
  if (exact?.label) return exact.label;
  const roster = delivery?.rosterTargets?.find((target) => target.recipient.targetId === owner);
  if (roster?.label) return roster.label;
  return isOpaqueAgentId(owner) ? "the assigned agent" : owner;
}

/** Resolve the ticket's assigned owner agent strictly within this project's linked agents. */
export function resolveTicketOwnerTarget(
  assigneeId: string | null | undefined,
  delivery: CommentDelivery | null,
): TicketOwnerResolution {
  const raw = typeof assigneeId === "string" ? assigneeId : "";
  const owner = raw.trim();
  if (!owner) return { status: "none" };
  if (isPersonAssignee(owner)) return { status: "person", owner, displayName: "You" };
  const displayName = ownerLabelForDisplay(owner, delivery);
  const subject = displayName === "the assigned agent" ? "The assigned agent" : displayName;
  if (!delivery) {
    return {
      status: "unavailable",
      owner,
      displayName,
      reason: `${subject} could not be notified (agent delivery is unavailable in this window).`,
    };
  }
  if (delivery.loading) return { status: "loading", owner, displayName };

  const exact = delivery.targets.filter((target) => target.recipient.targetId === raw);
  if (exact.length === 1) return { status: "ready", owner, displayName: exact[0].label, target: exact[0] };
  if (exact.length > 1) {
    return {
      status: "ambiguous",
      owner,
      displayName,
      reason: `Multiple project links match ${displayName}; skipping notification.`,
    };
  }

  // (Operator): owners are exact ids only, never matched by name.
  return {
    status: "unavailable",
    owner,
    displayName,
    reason: delivery.unavailableReason
      ? `${subject} could not be notified: ${delivery.unavailableReason}`
      : `${subject} is not linked to this project.`,
  };
}

/** The person's own closing words, under the ticket they are about. */
export function formatTicketCloseNote(ticket: Pick<TicketCloseSubject, "ref" | "title">, note: string): string {
  return `${ticket.ref || ticket.title || "Untitled action"}: ${note}`;
}

const ANSWERS = {
  done: { kind: "done", missing: NO_DONE_COLUMN, verb: "closed as Done", failed: "Could not close this ticket." },
  abandoned: { kind: "dropped", missing: NO_DROPPED_COLUMN, verb: "abandoned", failed: "Could not close this ticket." },
  back: { kind: "active", missing: NO_ACTIVE_COLUMN, verb: "sent back", failed: "Could not send this ticket back." },
} as const;

export function resolveTicketCloseDestination(
  columns: ActionColumnsResult,
  outcome: TicketAnswer,
): string | null {
  const wantKind = ANSWERS[outcome].kind;
  return columns.columns.find((column) => column.kind === wantKind)?.id ?? null;
}

export function resolveTicketReopenDestination(columns: ActionColumnsResult): { id: string; name: string } | null {
  const fallback = columns.columns.find((column) => column.id === columns.fallback_id);
  if (fallback && fallback.kind !== "done" && fallback.kind !== "dropped") {
    return { id: fallback.id, name: fallback.name };
  }
  const openColumn = columns.columns.find((column) => column.kind !== "done" && column.kind !== "dropped");
  return openColumn ? { id: openColumn.id, name: openColumn.name } : null;
}

export function isTicketClosed(ticket: Pick<TicketCloseSubject, "status" | "egregoreProjectId">): boolean {
  return isDone(ticket) || isDropped(ticket);
}

export function useTicketCloseAction({
  ticket,
  delivery: providedDelivery,
  performUpdate,
  onCommitted,
}: {
  ticket: TicketCloseSubject | null;
  /** Optional pre-resolved project delivery (avoids duplicating project fetches when caller already has it). */
  delivery?: CommentDelivery | null;
  /** Sanctioned persistence adapter (e.g. ActionBoard's intent-fenced store writer). Fails closed when omitted. */
  performUpdate?: TicketUpdateFn;
  /** Invoked synchronously after the backend commits the status change. */
  onCommitted?: (saved: PersistedActionItem) => void;
}) {
  const runtime = useLensRuntimeOptional();
  const scope = ticket?.egregoreProjectId || "";
  useActionColumnScopes(ticket ? [scope] : []);
  useActionColumnsRevision();

  const ownDelivery = useProjectCommentDelivery({
    projectId: providedDelivery === undefined ? (ticket?.egregoreProjectId || null) : null,
    assigneeId: providedDelivery === undefined ? (ticket?.assignee?.id ?? null) : null,
  });
  const delivery = providedDelivery !== undefined ? providedDelivery : ownDelivery;

  const owner = useMemo(
    () => resolveTicketOwnerTarget(ticket?.assignee?.id ?? null, delivery),
    [delivery, ticket?.assignee?.id],
  );

  const [busy, setBusy] = useState(false);
  const [retryingNotify, setRetryingNotify] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [denial, setDenial] = useState<{id: string; updatedAt: number} | null>(null);
  const doneBlocked = !!ticket && denial?.id === ticket.id && denial.updatedAt === ticket.updatedAt;
  const [notice, setNotice] = useState<TicketNotificationNotice | null>(null);
  const inFlight = useRef(false);

  const liveRef = useRef({ ticket, delivery, owner, runtime, performUpdate, onCommitted });
  liveRef.current = { ticket, delivery, owner, runtime, performUpdate, onCommitted };

  // Clear stale errors/notices when switching to a different ticket.
  const ticketId = ticket?.id ?? null;
  useEffect(() => {
    setDenial(null);
    setError(null);
    setNotice(null);
  }, [ticketId]);

  const loadScopeColumns = useCallback(async (targetScope: string): Promise<ActionColumnsResult> => {
    const state = columnsState(targetScope);
    if (state === "loaded") return columnsFor(targetScope);
    if (state === "unavailable") throw new BoardGestureRefused(COLUMNS_UNAVAILABLE, false);
    const listColumns = liveRef.current.runtime?.actionItems?.listColumns;
    if (typeof listColumns === "function") {
      try {
        return await listColumns(targetScope);
      } catch {
        throw new BoardGestureRefused(COLUMNS_UNAVAILABLE, false);
      }
    }
    return builtInColumns(targetScope);
  }, []);

  const notifyTarget = useCallback(
    async (
      target: CommentDeliveryTarget,
      text: string,
      key: string,
      actionVerb: string,
    ): Promise<TicketNotificationNotice | null> => {
      const currentDelivery = liveRef.current.delivery;
      const expectedId = targetIdentity(target);
      const stillLinked = currentDelivery?.targets.some((candidate) => targetIdentity(candidate) === expectedId);
      if (!currentDelivery || !stillLinked) {
        return {
          tone: "warning",
          message: `${said(liveRef.current.ticket?.egregoreProjectId, "Ticket")} ${actionVerb}, but ${target.label} is no longer linked to this project.`,
        };
      }
      const outcome = await currentDelivery.send(target, { text, key });
      if (outcome.status === "accepted") return null;
      return {
        tone: "warning",
        message: `${said(liveRef.current.ticket?.egregoreProjectId, "Ticket")} ${actionVerb}, but ${target.label} could not be notified: ${cleanErrorText(outcome.reason, "delivery failed")}`,
        retry: { target, text, key },
      };
    },
    [],
  );

  const runUpdate = useCallback(
    async (
      id: string,
      patch: Partial<PersistedActionItem>,
      options: { expectedProjectId?: string; expectedUpdatedAt?: number; updateNote?: string },
      intent: BoardIntent,
    ): Promise<PersistedActionItem> => {
      if (!boardIntentCurrent(intent)) {
        throw new BoardGestureRefused("Lens moved on before this was sent: nothing was changed.", true);
      }
      const custom = liveRef.current.performUpdate;
      if (!custom) throw new Error("Action items are not available in this window.");
      return custom(id, patch, options, intent);
    },
    [],
  );

  const closeTicket = useCallback(
    async (outcome: TicketAnswer, rawNote = ""): Promise<TicketLifecycleResult> => {
      const current = liveRef.current.ticket;
      if (!current || inFlight.current) return { ok: false };
      const note = sanitizeTicketCloseNote(rawNote);
      if (note && note.length > MAX_TICKET_CLOSE_NOTE_CHARS) {
        setError(`The note must be ${MAX_TICKET_CLOSE_NOTE_CHARS} characters or fewer.`);
        return { ok: false };
      }

      const targetScope = current.egregoreProjectId || "";
      const startIntent = captureBoardIntent(targetScope, current.id);
      const capturedOwner = liveRef.current.owner;
      const stillShowing = () =>
        boardIntentCurrent(startIntent) && liveRef.current.ticket?.id === current.id;
      inFlight.current = true;
      setBusy(true);
      setError(null);
      setNotice(null);

      try {
        const columns = await loadScopeColumns(targetScope);
        if (!boardIntentCurrent(startIntent)) {
          throw new BoardGestureRefused("Lens moved on before this was sent: nothing was changed.", true);
        }
        const destination = resolveTicketCloseDestination(columns, outcome);
        if (!destination) {
          throw new BoardGestureRefused(ANSWERS[outcome].missing, false);
        }
        const now = Date.now();
        const saved = await runUpdate(
          current.id,
          {
            status: destination,
            completedAt: outcome === "done" ? (current.completedAt ?? now) : null,
            updatedAt: now,
          },
          {
            expectedProjectId: targetScope,
            expectedUpdatedAt: current.updatedAt,
            ...(note ? { updateNote: note } : {}),
          },
          startIntent,
        );
        if (!boardIntentCurrent(startIntent)) return { ok: true, notice: null };
        liveRef.current.onCommitted?.(saved);

        const actionVerb = ANSWERS[outcome].verb;
        const resolvedOwner =
          capturedOwner.status === "loading" && liveRef.current.ticket?.id === current.id
            ? liveRef.current.owner
            : capturedOwner;
        let resultNotice: TicketNotificationNotice | null = null;
        if (!note) {
          resultNotice = null;
        } else if (resolvedOwner.status === "ready") {
          const text = formatTicketCloseNote(saved, note);
          const key = ticketLifecycleIdempotencyKey(saved.id, saved.updatedAt, outcome);
          resultNotice = await notifyTarget(resolvedOwner.target, text, key, actionVerb);
        } else if (resolvedOwner.status === "loading") {
          const who = resolvedOwner.displayName ?? (isOpaqueAgentId(resolvedOwner.owner) ? "the assigned agent" : resolvedOwner.owner);
          resultNotice = {
            tone: "info",
            message: `${said(targetScope, "Ticket")} ${actionVerb}. Owner link for ${who} was still loading; your note was not sent, it is in the ${wordOf(targetScope)}.`,
          };
        } else if (resolvedOwner.status === "ambiguous" || resolvedOwner.status === "unavailable") {
          resultNotice = {
            tone: "info",
            message: `${said(targetScope, "Ticket")} ${actionVerb}. ${resolvedOwner.reason}`,
          };
        }
        if (resultNotice && stillShowing()) setNotice(resultNotice);
        return { ok: true, notice: resultNotice };
      } catch (err) {
        if (!(err instanceof BoardGestureRefused && err.silent) && stillShowing()) {
          if (outcome === "done" && err instanceof Error && "code" in err &&
              (err.code === "NOT_READY" || err.code === "CLOSE_POLICY_REFUSED" || err.code === "PM_ONLY")) {
            setDenial({id: current.id, updatedAt: current.updatedAt});
          }
          setError(said(targetScope, cleanErrorText(err, ANSWERS[outcome].failed)));
        }
        return { ok: false };
      } finally {
        inFlight.current = false;
        setBusy(false);
      }
    },
    [loadScopeColumns, notifyTarget, runUpdate],
  );

  const reopenTicket = useCallback(async (): Promise<TicketLifecycleResult> => {
    const current = liveRef.current.ticket;
    if (!current || inFlight.current) return { ok: false };
    const targetScope = current.egregoreProjectId || "";
    const startIntent = captureBoardIntent(targetScope, current.id);
    const stillShowing = () =>
      boardIntentCurrent(startIntent) && liveRef.current.ticket?.id === current.id;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    setNotice(null);

    try {
      const columns = await loadScopeColumns(targetScope);
      if (!boardIntentCurrent(startIntent)) {
        throw new BoardGestureRefused("Lens moved on before this was sent: nothing was changed.", true);
      }
      const destination = resolveTicketReopenDestination(columns);
      if (!destination) {
        throw new BoardGestureRefused(NO_OPEN_COLUMN, false);
      }
      const now = Date.now();
      const saved = await runUpdate(
        current.id,
        {
          status: destination.id,
          completedAt: null,
          updatedAt: now,
        },
        {
          expectedProjectId: targetScope,
          expectedUpdatedAt: current.updatedAt,
        },
        startIntent,
      );
      if (!boardIntentCurrent(startIntent)) return { ok: true, notice: null };
      liveRef.current.onCommitted?.(saved);

      return { ok: true, notice: null };
    } catch (err) {
      if (!(err instanceof BoardGestureRefused && err.silent) && stillShowing()) {
        setError(said(targetScope, cleanErrorText(err, "Could not reopen this ticket.")));
      }
      return { ok: false };
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }, [loadScopeColumns, runUpdate]);

  const retryNotify = useCallback(async (): Promise<boolean> => {
    const retry = notice?.retry;
    if (!retry || retryingNotify) return false;
    setRetryingNotify(true);
    try {
      const next = await notifyTarget(retry.target, retry.text, retry.key, "updated");
      setNotice(next);
      return next === null;
    } finally {
      setRetryingNotify(false);
    }
  }, [notice, notifyTarget, retryingNotify]);

  const clearFeedback = useCallback(() => {
    setDenial(null);
    setError(null);
    setNotice(null);
  }, []);

  const closed = ticket ? isTicketClosed(ticket) : false;
  const available = Boolean(performUpdate);

  return {
    available,
    doneBlocked,
    closed,
    busy,
    retryingNotify,
    owner,
    error,
    notice,
    closeTicket,
    reopenTicket,
    retryNotify,
    clearFeedback,
  };
}
