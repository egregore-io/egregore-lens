// The Overview's Actionables, wired: the host's one actionables source fed
// with what the page already reads (the project's tickets, its open
// decisions, its ticket comment threads), the block at the very top of the
// Action Board widget, and where a row opens: a ticket in the right rail, a
// decision as its answer card in a pop-up over the page, a question at its
// comment (the ticket opened at that thread).
import { useEffect, useId, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { IconButton } from "@/ui/design/primitives";
import type { ProjectTaskCommentThread } from "@/ports/comments/CommentsPort";
import {
  openReferenceOverlay,
  openTicketAnywhere,
  projectActionables,
  useOpenTaskTabOptional,
  type Actionable,
  type PersistedActionItem,
  type TicketOpenTarget,
} from "@/ui/extensions/host";
import { ActionablesBlock } from "./ActionablesBlock";
import { DecisionAnswerCard } from "./DecisionAnswerCard";
import { useDecisionCardSender } from "./DecisionDiscussSlot";
import type { AdmittedDecision } from "./projectDecisions";
import type { ProjectOpenDecisions } from "./useProjectOpenDecisions";

export type OverviewActionables = Readonly<{ items: readonly Actionable[]; unknown: boolean }>;

/** The list's clock: how long each has waited, once a minute. */
function useMinuteClock(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const handle = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(handle);
  }, []);
  return now;
}

export function useOverviewActionables({ projectId, actions, actionsUnavailable, decisions, discussionThreads }: {
  projectId: string;
  actions: readonly PersistedActionItem[];
  actionsUnavailable: boolean;
  decisions: ProjectOpenDecisions;
  discussionThreads?: readonly ProjectTaskCommentThread[] | null;
}): OverviewActionables {
  const now = useMinuteClock();
  const view = decisions.view;
  const known = view.state === "current" || view.state === "stale" ? view.decisions : null;
  return useMemo(() => ({
    items: projectActionables({
      projectId,
      now,
      tickets: actionsUnavailable ? [] : actions,
      decisions: known ?? [],
      discussions: discussionThreads ?? [],
    }),
    // A source that could not be read: the count is at least this.
    unknown: actionsUnavailable || known === null || discussionThreads == null,
  }), [projectId, now, actions, actionsUnavailable, known, discussionThreads]);
}

export function OverviewActionablesBlock({ actionables, decisions, onOpenActionBoardTab }: {
  actionables: OverviewActionables;
  decisions: ProjectOpenDecisions;
  onOpenActionBoardTab(selectedId: string | null, threadId?: string): void;
}) {
  const openTaskTab = useOpenTaskTabOptional();
  const [decisionId, setDecisionId] = useState<string | null>(null);
  const open = (item: Actionable, from: Element | null, ticketTarget: TicketOpenTarget = "rail") => {
    const target = item.target;
    if (target.kind === "ticket") {
      // The board's own action, like the list, the board and the widget: the rail (reopened when
      // closed), swapping its ticket tab. No board to take it: the rail through the layout.
      if (openTicketAnywhere(target.taskId, ticketTarget, from) !== "fallback") return;
      if (ticketTarget === "popup" && target.ref && openReferenceOverlay({ kind: "ticket", alias: target.ref })) return;
      if (target.ref && openTaskTab) openTaskTab(target.ref);
      else onOpenActionBoardTab(target.taskId);
    } else if (target.kind === "decision") {
      setDecisionId(target.decisionId);
    } else if (target.kind === "discussion") {
      onOpenActionBoardTab(target.taskId, target.threadId);
    }
    // terminal: T-118, not built (nothing lists one yet).
  };
  const view = decisions.view;
  const decision = decisionId && (view.state === "current" || view.state === "stale")
    ? view.decisions.find((entry) => entry.id === decisionId) ?? null
    : null;
  return (
    <>
      <ActionablesBlock items={actionables.items} unknown={actionables.unknown} onOpen={open} />
      {decision && typeof document !== "undefined"
        ? createPortal(<DecisionPopup decision={decision} decisions={decisions} onClose={() => setDecisionId(null)} />, document.body)
        : null}
    </>
  );
}

/** A decision's answer card, alone over the page (the Actionables' "decide"). */
function DecisionPopup({ decision, decisions, onClose }: {
  decision: AdmittedDecision;
  decisions: ProjectOpenDecisions;
  onClose(): void;
}) {
  const baseId = useId();
  const sender = useDecisionCardSender(decision);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  const answer = decisions.answer;
  return (
    <div className="lens-actionables-popup-layer" onPointerDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="lens-actionables-popup" role="dialog" aria-modal="true" aria-label={`${decision.ref} ${decision.title}`}>
        <div className="lens-actionables-popup-close">
          <IconButton type="button" variant="ghost" size="icon" aria-label="Close" title="Close (Esc)" onClick={onClose}>
            <X className="lens-projects-button-icon" />
          </IconButton>
        </div>
        {answer ? (
          <DecisionAnswerCard decision={decision} baseId={baseId} answer={answer} sender={sender}
            onRecorded={() => onClose()} {...(decisions.remove ? { remove: decisions.remove } : {})} />
        ) : (
          <p className="lens-actionables-popup-note">{decision.ref} {decision.title}: this window cannot record an answer.</p>
        )}
      </div>
    </div>
  );
}
