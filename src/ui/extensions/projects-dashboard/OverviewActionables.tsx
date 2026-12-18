import { ProjectThemeScope } from "./ProjectThemeScope";
// The Overview's Actionables, wired: the host's one actionables source fed
// with what the page already reads (the project's tickets, its open
// decisions, its ticket comment threads), the block at the very top of the
// Action Board widget, and where a row opens: a ticket in the overlay, a
// decision as its answer card in the single centralized OverlayHost modal
// (T-639 Step 6: no local createPortal), a question at its comment (the ticket
// opened at that thread).
import { useEffect, useId, useMemo, useState, useSyncExternalStore } from "react";
import { DialogFrame } from "@/ui/design/patterns";
import type { ProjectTaskCommentThread } from "@/ports/comments/CommentsPort";
import {
  closeOverlayKind,
  getOverlay,
  InlineSubjectDiscussion,
  openOverlay,
  openReferenceOverlay,
  openTicketAnywhere,
  projectActionables,
  registerOverlay,
  useOpenTaskTabOptional,
  type Actionable,
  type OverlayRenderProps,
  type PersistedActionItem,
  type TicketOpenTarget,
} from "@/ui/extensions/host";
import { ActionablesBlock } from "./ActionablesBlock";
import { DecisionNoticeLine } from "./ProjectNeedsYouPanel";
import { DecisionAnswerCard } from "./DecisionAnswerCard";
import { useDecisionCardSender } from "./DecisionDiscussSlot";
import "./projects-dashboard.css";
import "./control-center-tabs.css";
import type { AdmittedDecision } from "./projectDecisions";
import type { ProjectOpenDecisions } from "./useProjectOpenDecisions";

export type OverviewActionables = Readonly<{ items: readonly Actionable[]; unknown: boolean }>;

type ActiveOverviewDecision = Readonly<{
  ownerId: string;
  decisionId: string;
  decision: AdmittedDecision;
  decisions: ProjectOpenDecisions;
  opener: HTMLElement | null;
}>;

let activeOverviewDecision: ActiveOverviewDecision | null = null;
let overviewDecisionVersion = 0;
const overviewDecisionListeners = new Set<() => void>();

function setActiveOverviewDecision(next: ActiveOverviewDecision | null): void {
  activeOverviewDecision = next;
  for (const listener of [...overviewDecisionListeners]) listener();
}

function subscribeOverviewDecision(listener: () => void): () => void {
  overviewDecisionListeners.add(listener);
  return () => void overviewDecisionListeners.delete(listener);
}

function readOverviewDecision(): ActiveOverviewDecision | null {
  return activeOverviewDecision;
}

/**
 * Centralized OverlayHost modal component for an Overview Actionables decision
 * answer card. Backdrop scrim (.lens-dialog-frame-overlay), Escape dismissal,
 * and trigger focus restoration are owned by OverlayHost + escapeCoordinator.
 */
export function OverviewDecisionModal({ close }: OverlayRenderProps<"overview-decision">) {
  const active = useSyncExternalStore(
    subscribeOverviewDecision,
    readOverviewDecision,
    readOverviewDecision,
  );
  if (!active) return null;
  return (
    <ProjectThemeScope projectId={active.decision.projectId}>
      <DecisionPopup
        decision={active.decision}
        decisions={active.decisions}
        opener={active.opener}
        onClose={() => close()}
      />
    </ProjectThemeScope>
  );
}

/** Register the Overview decision modal with the single centralized OverlayHost (idempotent). */
export function registerOverviewDecisionOverlay(): void {
  if (getOverlay("overview-decision") !== null) return;
  registerOverlay(
    "overview-decision",
    OverviewDecisionModal,
    { escape: true, backdrop: true },
    { bandClassName: "lens-dialog-frame-overlay", bandPlacement: "center" },
  );
}

registerOverviewDecisionOverlay();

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
  const ownerId = useId();
  const openTaskTab = useOpenTaskTabOptional();
  const view = decisions.view;

  // Keep the open Overview decision modal synced with live decisions state, and
  // close it if the decision disappears or this widget unmounts.
  useEffect(() => {
    const active = activeOverviewDecision;
    if (!active || active.ownerId !== ownerId) return;
    const latest =
      view.state === "current" || view.state === "stale"
        ? view.decisions.find((entry) => entry.id === active.decisionId) ?? null
        : null;
    if (!latest) {
      setActiveOverviewDecision(null);
      closeOverlayKind("overview-decision", { skipOnClose: true });
      return;
    }
    if (latest !== active.decision || decisions !== active.decisions) {
      setActiveOverviewDecision({ ...active, decision: latest, decisions });
    }
  }, [decisions, ownerId, view]);

  useEffect(() => {
    return () => {
      if (activeOverviewDecision?.ownerId === ownerId) {
        setActiveOverviewDecision(null);
        closeOverlayKind("overview-decision", { skipOnClose: true, restoreFocus: false });
      }
    };
  }, [ownerId]);

  const open = (item: Actionable, from: Element | null, ticketTarget: TicketOpenTarget = "popup") => {
    const target = item.target;
    if (target.kind === "ticket") {
      // Prefer a loaded ticket; otherwise resolve the reference through the overlay host.
      if (openTicketAnywhere(target.taskId, ticketTarget, from) !== "fallback") return;
      if (ticketTarget === "popup" && target.ref && openReferenceOverlay({ kind: "ticket", alias: target.ref })) return;
      if (target.ref && openTaskTab) openTaskTab(target.ref);
      else onOpenActionBoardTab(target.taskId);
    } else if (target.kind === "decision") {
      const decision =
        view.state === "current" || view.state === "stale"
          ? view.decisions.find((entry) => entry.id === target.decisionId) ?? null
          : null;
      if (!decision) return;
      const opener = from instanceof HTMLElement ? from : null;
      registerOverviewDecisionOverlay();
      overviewDecisionVersion += 1;
      const nextActive: ActiveOverviewDecision = {
        ownerId,
        decisionId: decision.id,
        decision,
        decisions,
        opener,
      };
      setActiveOverviewDecision(nextActive);
      openOverlay(
        { kind: "overview-decision", decisionId: decision.id, version: overviewDecisionVersion },
        {
          replace: true,
          returnFocusTo: opener,
          onClose: () => {
            if (activeOverviewDecision?.ownerId === ownerId) {
              setActiveOverviewDecision(null);
            }
          },
        },
      );
    } else if (target.kind === "discussion") {
      onOpenActionBoardTab(target.taskId, target.threadId);
    }
    // terminal: T-118, not built (nothing lists one yet).
  };

  return (
    <>
      <DecisionNoticeLine decisions={decisions} />
      <ActionablesBlock items={actionables.items} unknown={actionables.unknown} onOpen={open} />
    </>
  );
}

/** A decision's answer card, alone over the page (the Actionables' "decide"). */
function DecisionPopup({ decision, decisions, opener, onClose }: {
  opener: HTMLElement | null;
  decision: AdmittedDecision;
  decisions: ProjectOpenDecisions;
  onClose(): void;
}) {
  const baseId = useId();
  const sender = useDecisionCardSender(decision);
  const answer = decisions.answer;
  return (
    <DialogFrame overlay={false} placement="center" ariaLabel={`${decision.ref} ${decision.title}`} onClose={onClose}
      returnFocusTo={opener} panelClassName="lens-actionables-popup">
        {answer ? (
          <DecisionAnswerCard decision={decision} baseId={baseId} answer={answer} sender={sender}
            thread={<InlineSubjectDiscussion decisionAsker={decision.asker} alias={decision.ref} subject={{ kind: "decision", decisionId: decision.id, alias: decision.ref, projectId: decision.projectId }} />}
            onRecorded={(notice) => { decisions.setNotice(notice); onClose(); }} {...(decisions.remove ? { remove: decisions.remove } : {})} />
        ) : (
          <p className="lens-actionables-popup-note">{decision.ref} {decision.title}: this window cannot record an answer.</p>
        )}
    </DialogFrame>
  );
}
