import { DecisionNotificationMark } from "./DecisionNotificationMark";
import { useCallback, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { History, RotateCw, Star, TriangleAlert, Undo2 } from "lucide-react";
import { LoadingPlaceholder, StatusBadge } from "@/ui/design/patterns";
import { Button, Disclosure, Tooltip, TooltipProvider } from "@/ui/design/primitives";
import { NeedsYouGroupHeading, WaitingAgentGroup, type ProjectDetail } from "@/ui/extensions/host";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import { DecisionAnswerCard } from "./DecisionAnswerCard";
import { OverviewWidgetFrame } from "./OverviewWidgetFrame";
import { HomeConsolePanel } from "./projectsConsolePanel";
import {
  clockTime,
  decisionOptionName,
  fullTime,
  isoTime,
  needsYouCount,
  needsYouMore,
  type AdmittedDecision,
  type DecidedDecision,
  type DecisionNotice,
  type UseDecisionNoteSender,
} from "./projectDecisions";
import { useProjectOpenDecisions, type ProjectOpenDecisions } from "./useProjectOpenDecisions";
import { renderDecisionDiscuss, useDecisionCardSender } from "./DecisionDiscussSlot";
import { useProjectWaitingRequests, type ProjectDetailWitness } from "./projectWaitingRequests";

/** Bravo's honest-empty ruling: nothing can create a decision for the user yet. */
const EMPTY_REASON = "Decisions can't arrive yet: import and agent requests aren't built.";

/**
 * The Decisions tab's "Needs you" panel: the user's OPEN decisions as
 * compact cards in the dashboard's console-panel family (C35, C43 S7a),
 * each answered by clicking one of its options or writing an answer, and
 * below them the decisions already made, each of which can be reopened.
 */
/** The Discuss area of one open decision, supplied by the dashboard host; absent: none. */
export type DecisionDiscussRender = (decision: AdmittedDecision) => ReactNode;

/** No host sender: an answer is recorded and nobody is told. */
const useNoNoteSender: UseDecisionNoteSender = () => null;

export function ProjectNeedsYouPanel({
  decisions,
  projectId,
  detail,
  detailWitness,
  discuss,
  useNoteSender,
}: {
  decisions: ProjectOpenDecisions;
  projectId?: string;
  detail?: ProjectDetail | null;
  detailWitness?: ProjectDetailWitness;
  discuss?: DecisionDiscussRender;
  useNoteSender?: UseDecisionNoteSender;
}) {
  const baseId = useId();
  const headingId = `${baseId}-heading`;
  const requests = useProjectWaitingRequests(projectId, detail, detailWitness);
  const waiting = requests.length > 0;
  const view = decisions.view;
  const count = view.state === "current" || view.state === "stale" ? view.openTotal : 0;
  const noneOpen = view.state === "current" && count === 0;
  const total = count + requests.length;
  const partial = view.state !== "current";
  return (
    <TooltipProvider>
      {noneOpen && !waiting ? (
        <>
          <DecisionNoticeLine decisions={decisions} />
          <EmptyNeedsYou />
        </>
      ) : (
        <HomeConsolePanel
          title={waiting ? "Needs you" : "Open decisions"}
          meta={waiting ? undefined : "decisions · oldest first"}
          headingId={headingId}
          adornment={<>
            {waiting && <StatusBadge role="img" aria-label={`${partial ? "At least " : ""}${total} need you`}>
              {total}{partial && "+"}
            </StatusBadge>}
            <NeedsYouAdornment decisions={decisions} baseId={baseId} showCount={!waiting} />
          </>}
        >
          <WaitingAgentGroup requests={requests} />
          {waiting && count > 0 && <NeedsYouGroupHeading kind="decisions" count={count} />}
          <NeedsYouBody decisions={decisions} baseId={baseId} discuss={discuss} useNoteSender={useNoteSender} />
        </HomeConsolePanel>
      )}
      <DecidedPanel decisions={decisions} baseId={baseId} />
    </TooltipProvider>
  );
}

/**
 * The last recorded answer or removal in this scope, with Undo for a removal.
 * It is drawn above the open decisions AND above the empty state, so
 * answering or removing the last open decision still says what happened.
 */
export function DecisionNoticeLine({ decisions }: { decisions: ProjectOpenDecisions }) {
  const { notice, setNotice, reopen } = decisions;
  const [undoing, setUndoing] = useState(false);
  const running = useRef(false);
  const undo = notice?.undo;
  const onUndo = useCallback(async () => {
    if (!undo || !reopen || running.current) return;
    running.current = true;
    setUndoing(true);
    try {
      const outcome = await reopen(undo);
      setNotice(
        outcome.ok
          ? { tone: "done", text: `${undo.ref} is back on the board.` }
          : { tone: "error", text: `${undo.ref} was not put back: ${outcome.message}`, undo },
      );
    } finally {
      running.current = false;
      setUndoing(false);
    }
  }, [reopen, setNotice, undo]);
  if (!notice) return null;
  return (
    <p
      className="lens-decision-status lens-decision-notice"
      data-tone={notice.tone}
      role={notice.tone === "error" ? "alert" : "status"}
    >
      {notice.text}
      {notice.notification && <DecisionNotificationMark notification={notice.notification} onRetried={setNotice} />}
      {undo && reopen ? (
        <>
          {" "}
          <Button
            variant="ghost"
            size="xs"
            disabled={undoing}
            onClick={() => void onUndo()}
            aria-label={`Undo removing ${undo.ref}`}
          >
            {undoing ? "Putting back…" : "Undo"}
          </Button>
        </>
      ) : null}
    </p>
  );
}

/** The decisions already made in this scope, newest first, each with Reopen. */
function DecidedPanel({ decisions, baseId }: { decisions: ProjectOpenDecisions; baseId: string }) {
  const { decided, reopen, retryDecided, view } = decisions;
  const headingId = `${baseId}-decided-heading`;
  // Folded by default: what is already decided is reference, not work.
  const [open, setOpen] = useState(false);
  if (decided.state === "unavailable") return null;
  // One problem at a time: while the open list itself cannot be shown, its
  // own message and Retry (which re-reads both lists) stand alone.
  if (view.state !== "current" && view.state !== "stale") return null;
  if (decided.state === "current" && decided.total === 0) return null;
  const count =
    decided.state === "current" || decided.state === "stale"
      ? { text: String(decided.total), name: `${decided.total} decided` }
      : { text: "?", name: "Decided decisions unknown" };
  return (
    <div className="lens-projects-decided">
      <HomeConsolePanel
        title="Decided"
        meta={open ? "newest first" : "folded"}
        headingId={headingId}
        adornment={
          <>
            <StatusBadge role="img" aria-label={count.name}>
              {count.text}
            </StatusBadge>
            <Button
              variant="ghost"
              size="xs"
              aria-expanded={open}
              aria-controls={`${baseId}-decided-body`}
              onClick={() => setOpen((value) => !value)}
            >
              {open ? "Hide" : "Show"}
            </Button>
          </>
        }
      >
        <div id={`${baseId}-decided-body`} hidden={!open}>
          {open ? <DecidedBody decided={decided} reopen={reopen} retryDecided={retryDecided} baseId={baseId} /> : null}
        </div>
      </HomeConsolePanel>
    </div>
  );
}

/** The decided list itself, drawn only while the section is unfolded. */
function DecidedBody({
  decided,
  reopen,
  retryDecided,
  baseId,
}: {
  decided: Exclude<ProjectOpenDecisions["decided"], { state: "unavailable" }>;
  reopen: ProjectOpenDecisions["reopen"];
  retryDecided: ProjectOpenDecisions["retryDecided"];
  baseId: string;
}) {
  return (
    <>
      {decided.state === "loading" ? (
        <LoadingPlaceholder
          className="lens-projects-home-empty lens-projects-decisions-note"
          label="Loading decided decisions…"
        />
      ) : decided.state === "failed" ? (
        <div className="lens-projects-home-empty lens-projects-decisions-note" role="alert">
          <TriangleAlert aria-hidden="true" className="lens-projects-button-icon" />
          <span>Couldn't read the decided list. {decided.error}</span>
          {retryDecided ? (
            <Button variant="ghost" size="xs" onClick={retryDecided} aria-label="Retry reading the decided list">
              <RotateCw aria-hidden="true" className="lens-projects-button-icon" />
              Retry
            </Button>
          ) : null}
        </div>
      ) : (
        <>
          {decided.state === "stale" ? (
            <p className="lens-projects-decision-problem" role="alert">
              Not current: {decided.error}{" "}
              {retryDecided ? (
                <Button variant="ghost" size="xs" onClick={retryDecided} aria-label="Retry reading the decided list">
                  Retry
                </Button>
              ) : null}
            </p>
          ) : null}
          <ul className="lens-projects-home-rows lens-projects-decisions" aria-label="Decided, newest first">
            {decided.decisions.map((decision) => (
              <li key={decision.id}>
                <DecidedCard decision={decision} baseId={baseId} reopen={reopen} />
              </li>
            ))}
          </ul>
          {decided.total > decided.decisions.length ? (
            <p className="lens-projects-decisions-more">
              +{decided.total - decided.decisions.length} more decided are not shown here.
            </p>
          ) : null}
        </>
      )}
    </>
  );
}

function DecidedCard({
  decision,
  baseId,
  reopen,
}: {
  decision: DecidedDecision;
  baseId: string;
  reopen: ProjectOpenDecisions["reopen"];
}) {
  const refId = `${baseId}-${decision.id}-dref`;
  const titleId = `${baseId}-${decision.id}-dtitle`;
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const running = useRef(false);
  const onReopen = useCallback(async () => {
    if (!reopen || running.current) return;
    running.current = true;
    setBusy(true);
    setProblem(null);
    const outcome = await reopen(decision);
    running.current = false;
    setBusy(false);
    if (!outcome.ok) setProblem(outcome.message);
  }, [decision, reopen]);
  return (
    <article className="lens-projects-decision" data-decided="true" aria-labelledby={`${refId} ${titleId}`}>
      <span id={refId} className="lens-projects-decision-ref">
        {decision.ref}
      </span>
      <h3 id={titleId} className="lens-projects-decision-title" title={decision.title}>
        {decision.title}
      </h3>
      <time
        className="lens-projects-decision-age"
        dateTime={isoTime(decision.decidedAt)}
        title={`Decided ${fullTime(decision.decidedAt)}`}
      >
        {formatRelativeTime(decision.decidedAt)}
      </time>
      <p className="lens-projects-decision-answer" title={decision.answer}>
        <span className="lens-projects-decision-answer-label">Answer</span> {decision.answer}
        {decision.note ? <span className="lens-projects-decision-answer-note"> · {decision.note}</span> : null}
      </p>
      {reopen ? (
        <div className="lens-projects-decision-actions">
          <Button variant="ghost" size="xs" disabled={busy} onClick={onReopen} aria-label={`Reopen ${decision.ref}`}>
            <Undo2 aria-hidden="true" className="lens-projects-button-icon" />
            {busy ? "Reopening…" : "Reopen"}
          </Button>
        </div>
      ) : null}
      {problem ? (
        <p className="lens-projects-decision-problem" role="alert">
          {problem}
        </p>
      ) : null}
    </article>
  );
}

export function EmptyNeedsYou({ controls }: { controls?: ReactNode }) {
  return (
    <OverviewWidgetFrame
      widgetId="needs-you"
      title="Open decisions"
      count={{ text: "0", name: "No open decisions" }}
      emptyMessage={`No open decisions. ${EMPTY_REASON}`}
      controls={controls}
    />
  );
}

/**
 * Beside the "Needs you" heading: the open count and, when the last re-read
 * failed, the "not current" retry. Shared by the Decisions tab's panel and
 * the Overview's rail widget (one `baseId` per mounted heading and body).
 * Render inside a TooltipProvider.
 */
export function NeedsYouAdornment({ decisions, baseId, showCount = true }: {
  decisions: ProjectOpenDecisions;
  baseId: string;
  showCount?: boolean;
}) {
  const { view, retry } = decisions;
  const reasonId = `${baseId}-reason`;
  const count = needsYouCount(view);
  return (
    <>
      {showCount && count.text !== null ? (
        <StatusBadge role="img" aria-label={count.name}>
          {count.text}
        </StatusBadge>
      ) : null}
      {view.state === "stale" ? (
        <>
          <Tooltip label={`Not current, last read ${clockTime(view.readAt)}: ${view.error ?? ""}`}>
            <Button
              variant="ghost"
              size="icon-xs"
              className="lens-projects-decisions-stale"
              aria-label={`Not current, last read ${clockTime(view.readAt)}. Retry`}
              aria-describedby={reasonId}
              disabled={!retry}
              onClick={() => retry?.()}
            >
              <History aria-hidden="true" className="lens-projects-button-icon" />
            </Button>
          </Tooltip>
          <span id={reasonId} hidden>
            {view.error}
          </span>
        </>
      ) : null}
    </>
  );
}

/**
 * The open decisions themselves (or the unavailable, loading, failed or
 * quiet state), oldest first. Shared like {@link NeedsYouAdornment}.
 */
export function NeedsYouBody({
  decisions,
  baseId,
  discuss,
  useNoteSender,
}: {
  decisions: ProjectOpenDecisions;
  baseId: string;
  discuss?: DecisionDiscussRender;
  useNoteSender?: UseDecisionNoteSender;
}) {
  const { view, retry } = decisions;
  const reasonId = `${baseId}-reason`;
  const recorded = <DecisionNoticeLine decisions={decisions} />;
  if (view.state === "unavailable") {
    return (
      <div className="lens-projects-home-empty lens-projects-decisions-note" role="alert">
        <TriangleAlert aria-hidden="true" className="lens-projects-button-icon" />
        <span>Decisions are not available in this window.</span>
      </div>
    );
  }
  if (view.state === "loading") {
    return (
      <LoadingPlaceholder
        className="lens-projects-home-empty lens-projects-decisions-note"
        label="Loading decisions…"
      />
    );
  }
  if (view.state === "failed") {
    return (
      <div className="lens-projects-home-empty lens-projects-decisions-note" role="alert">
        <TriangleAlert aria-hidden="true" className="lens-projects-button-icon" />
        <span>Couldn't read decisions.</span>
        {retry ? (
          <Tooltip label={view.error}>
            <Button variant="ghost" size="xs" aria-describedby={reasonId} onClick={retry}>
              <RotateCw aria-hidden="true" className="lens-projects-button-icon" />
              Retry
            </Button>
          </Tooltip>
        ) : null}
        <span id={reasonId} hidden>
          {view.error}
        </span>
      </div>
    );
  }
  if (view.openTotal === 0) return recorded;
  return (
    <>
      {recorded}
      <ul
        className="lens-projects-home-rows lens-projects-decisions"
        aria-label="Open decisions, oldest first"
        data-stale={view.state === "stale" || undefined}
      >
        {view.decisions.map((decision) => (
          <li key={decision.id}>
            {decisions.answer ? (
              <ActionableDecision
                decision={decision}
                baseId={baseId}
                answer={decisions.answer}
                discuss={discuss}
                useNoteSender={useNoteSender ?? useNoNoteSender}
                onRecorded={decisions.setNotice}
                remove={decisions.remove}
              />
            ) : (
              <DecisionCard decision={decision} baseId={baseId} discuss={discuss} />
            )}
          </li>
        ))}
      </ul>
      <MoreLine count={needsYouMore(view)} />
    </>
  );
}

function MoreLine({ count }: { count: number }) {
  if (count <= 0) return null;
  // Plain text: the full Decisions list (its destination) is not built yet.
  return (
    <p className="lens-projects-decisions-more" title="The full Decisions list is not built yet.">
      +{count} more
      <span className="lens-projects-visually-hidden">
        {" "}
        open decisions are not shown here; the full Decisions list is not built yet.
      </span>
    </p>
  );
}

/** An open decision in a window that can write: the original board's card. */
function ActionableDecision({
  decision,
  baseId,
  answer,
  discuss,
  useNoteSender,
  onRecorded,
  remove,
}: {
  decision: AdmittedDecision;
  baseId: string;
  answer: NonNullable<ProjectOpenDecisions["answer"]>;
  discuss?: DecisionDiscussRender;
  useNoteSender: UseDecisionNoteSender;
  onRecorded: (notice: DecisionNotice) => void;
  remove: ProjectOpenDecisions["remove"];
}) {
  // The host's hook: the same function for the life of the panel.
  const sender = useNoteSender(decision);
  return (
    <DecisionAnswerCard
      decision={decision}
      baseId={baseId}
      answer={answer}
      sender={sender}
      thread={discuss ? discuss(decision) : undefined}
      onRecorded={onRecorded}
      remove={remove ?? undefined}
    />
  );
}

function DecisionCard({
  decision,
  baseId,
  discuss,
}: {
  decision: AdmittedDecision;
  baseId: string;
  discuss?: DecisionDiscussRender;
}) {
  const refId = `${baseId}-${decision.id}-ref`;
  const titleId = `${baseId}-${decision.id}-title`;
  const optionsMeta =
    decision.options.length === 0
      ? "no options"
      : `${decision.options.length} ${decision.options.length === 1 ? "option" : "options"}`;
  return (
    <article className="lens-projects-decision" aria-labelledby={`${refId} ${titleId}`}>
      <span id={refId} className="lens-projects-decision-ref">
        {decision.ref}
      </span>
      <h3 id={titleId} className="lens-projects-decision-title" title={decision.title}>
        {decision.title}
      </h3>
      <time
        className="lens-projects-decision-age"
        dateTime={isoTime(decision.createdAt)}
        title={fullTime(decision.createdAt)}
      >
        {formatRelativeTime(decision.createdAt)}
      </time>
      {decision.options.length > 0 ? (
        <ul className="lens-projects-decision-options" aria-label={`Options for ${decision.ref}`}>
          {decision.options.map((option) => (
            <li
              key={option.key}
              className="lens-projects-stage-chip"
              data-stage={option.recommended ? "active" : undefined}
              aria-label={decisionOptionName(option)}
              title={decisionOptionName(option)}
            >
              {option.recommended ? (
                <Star aria-hidden="true" className="lens-projects-decision-star" />
              ) : null}
              <span className="lens-projects-decision-key">{option.key}</span> {option.label}
            </li>
          ))}
        </ul>
      ) : null}
      {/* Grid area "actions" (row 2, column 3) stays empty: S3 writes go there. */}
      <Disclosure
        className="lens-projects-decision-details"
        label="Details"
        meta={optionsMeta}
        defaultOpen={false}
      >
        <div
          className="lens-projects-decision-detail-body"
          role="region"
          aria-label={`Details of ${decision.ref}`}
          tabIndex={0}
        >
          <p className="lens-projects-decision-asked">
            Asked by {decision.askedBy.label} ·{" "}
            <time dateTime={isoTime(decision.createdAt)}>{fullTime(decision.createdAt)}</time>
          </p>
          {decision.context ? <p className="lens-projects-decision-context">{decision.context}</p> : null}
          {decision.options.length > 0 ? (
            <ul className="lens-projects-decision-option-details">
              {decision.options.map((option) => (
                <li key={option.key}>
                  <strong>
                    {option.recommended ? (
                      <Star aria-hidden="true" className="lens-projects-decision-star" />
                    ) : null}
                    ({option.key}) {option.label}
                    {option.recommended ? " · recommended" : ""}
                  </strong>
                  {option.description ? (
                    <p className="lens-projects-decision-context">{option.description}</p>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : null}
          {decision.recommendation ? (
            <p className="lens-projects-decision-context">Why: {decision.recommendation}</p>
          ) : null}
        </div>
      </Disclosure>
      {discuss ? <div className="lens-projects-decision-discuss">{discuss(decision)}</div> : null}
    </article>
  );
}

/**
 * A decision opened from a reference (D-n in a chat, a channel, a lane): its
 * board card in the reference overlay, answerable there while it is open and
 * this window can write; read-only otherwise. Null until the project's open
 * decisions are read, or when the decision is not open (the overlay then
 * shows its recorded answer).
 */
export function DecisionOverlayCard({ decisionRef, projectId }: { decisionRef: string; projectId: string | null }) {
  const baseId = useId();
  const scope = useMemo(() => (projectId ? { kind: "project" as const, projectId } : null), [projectId]);
  const open = useProjectOpenDecisions(scope);
  const [notice, setNotice] = useState<DecisionNotice | null>(null);
  const view = open.view;
  const decision = view.state === "current" || view.state === "stale"
    ? view.decisions.find((candidate) => candidate.ref === decisionRef) ?? null
    : null;
  if (!decision) {
    return notice ? <p className="lens-projects-decision-notice" role="status">{notice.text}</p> : null;
  }
  return open.answer ? (
    <ActionableDecision
      decision={decision}
      baseId={baseId}
      answer={open.answer}
      discuss={renderDecisionDiscuss}
      useNoteSender={useDecisionCardSender}
      onRecorded={setNotice}
      remove={open.remove}
    />
  ) : (
    <DecisionCard decision={decision} baseId={baseId} discuss={renderDecisionDiscuss} />
  );
}
