import { useCallback, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { History, RotateCw, Star, TriangleAlert, Undo2 } from "lucide-react";
import { LoadingPlaceholder, StatusBadge } from "@/ui/design/patterns";
import { Button, Disclosure, Tooltip, TooltipProvider } from "@/ui/design/primitives";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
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
  type DecisionAnswer,
} from "./projectDecisions";
import type { ProjectOpenDecisions } from "./useProjectOpenDecisions";

/** Bob's honest-empty ruling: nothing can create a decision for the user yet. */
const EMPTY_REASON = "Decisions can't arrive yet: import and agent requests aren't built.";

/**
 * The Decisions tab's "Needs you" panel: the user's OPEN decisions as
 * compact cards in the dashboard's console-panel family (C35, C43 S7a),
 * each answered by clicking one of its options or writing an answer, and
 * below them the decisions already made, each of which can be reopened.
 */
/** The Discuss area of one open decision, supplied by the dashboard host; absent: none. */
export type DecisionDiscussRender = (decision: AdmittedDecision) => ReactNode;

export function ProjectNeedsYouPanel({
  decisions,
  discuss,
}: {
  decisions: ProjectOpenDecisions;
  discuss?: DecisionDiscussRender;
}) {
  const baseId = useId();
  const headingId = `${baseId}-heading`;
  const noneOpen = decisions.view.state === "current" && decisions.view.openTotal === 0;
  return (
    <TooltipProvider>
      {noneOpen ? (
        <EmptyNeedsYou />
      ) : (
        <HomeConsolePanel
          title="Needs you"
          meta="decisions · oldest first"
          headingId={headingId}
          adornment={<NeedsYouAdornment decisions={decisions} baseId={baseId} />}
        >
          <NeedsYouBody decisions={decisions} baseId={baseId} discuss={discuss} />
        </HomeConsolePanel>
      )}
      <DecidedPanel decisions={decisions} baseId={baseId} />
    </TooltipProvider>
  );
}

/** The decisions already made in this scope, newest first, each with Reopen. */
function DecidedPanel({ decisions, baseId }: { decisions: ProjectOpenDecisions; baseId: string }) {
  const { decided, reopen, retryDecided, view } = decisions;
  const headingId = `${baseId}-decided-heading`;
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
    <HomeConsolePanel
      title="Decided"
      meta="newest first"
      headingId={headingId}
      adornment={
        <StatusBadge role="img" aria-label={count.name}>
          {count.text}
        </StatusBadge>
      }
    >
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
    </HomeConsolePanel>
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
      title="Needs you"
      count={{ text: "0", name: "Nothing needs you" }}
      emptyMessage={`Nothing needs you. ${EMPTY_REASON}`}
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
export function NeedsYouAdornment({ decisions, baseId }: { decisions: ProjectOpenDecisions; baseId: string }) {
  const { view, retry } = decisions;
  const reasonId = `${baseId}-reason`;
  const count = needsYouCount(view);
  return (
    <>
      {count.text !== null ? (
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
}: {
  decisions: ProjectOpenDecisions;
  baseId: string;
  discuss?: DecisionDiscussRender;
}) {
  const { view, retry } = decisions;
  const reasonId = `${baseId}-reason`;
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
  if (view.openTotal === 0) return null;
  return (
    <>
      <ul
        className="lens-projects-home-rows lens-projects-decisions"
        aria-label="Open decisions, oldest first"
        data-stale={view.state === "stale" || undefined}
      >
        {view.decisions.map((decision) => (
          <li key={decision.id}>
            <DecisionCard decision={decision} baseId={baseId} answer={decisions.answer} discuss={discuss} />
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

function DecisionCard({
  decision,
  baseId,
  answer,
  discuss,
}: {
  decision: AdmittedDecision;
  baseId: string;
  answer: ProjectOpenDecisions["answer"];
  discuss?: DecisionDiscussRender;
}) {
  const refId = `${baseId}-${decision.id}-ref`;
  const titleId = `${baseId}-${decision.id}-title`;
  // One write at a time per card. The card is the row the user is looking at:
  // its id and revision go with the answer, and it stays here, open, until
  // the store's next read says otherwise.
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [written, setWritten] = useState("");
  const running = useRef(false);
  const send = useCallback(
    async (given: DecisionAnswer, mark: string) => {
      if (!answer || running.current) return;
      running.current = true;
      setBusy(mark);
      setProblem(null);
      const outcome = await answer(decision, given);
      running.current = false;
      setBusy(null);
      if (outcome.ok) setWritten("");
      else setProblem(outcome.message);
    },
    [answer, decision],
  );
  const onWritten = useCallback(
    (event: FormEvent) => {
      event.preventDefault();
      const text = written.trim();
      if (text) void send({ kind: "text", text }, "text");
    },
    [send, written],
  );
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
          {decision.options.map((option) =>
            answer ? (
              <li key={option.key}>
                <button
                  type="button"
                  className="lens-projects-stage-chip lens-projects-decision-choose"
                  data-stage={option.recommended ? "active" : undefined}
                  data-busy={busy === option.key || undefined}
                  disabled={busy !== null}
                  aria-label={`Answer ${decision.ref} with ${decisionOptionName(option)}`}
                  title={`Answer with ${decisionOptionName(option)}`}
                  onClick={() => void send({ kind: "option", key: option.key }, option.key)}
                >
                  {option.recommended ? (
                    <Star aria-hidden="true" className="lens-projects-decision-star" />
                  ) : null}
                  <span className="lens-projects-decision-key">{option.key}</span> {option.label}
                </button>
              </li>
            ) : (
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
            ),
          )}
        </ul>
      ) : null}
      {busy !== null ? (
        <p className="lens-projects-decision-problem" role="status">
          Recording your answer…
        </p>
      ) : problem ? (
        <p className="lens-projects-decision-problem" role="alert">
          {problem}
        </p>
      ) : null}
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
          {answer ? (
            <form className="lens-projects-decision-write" onSubmit={onWritten}>
              <input
                type="text"
                value={written}
                maxLength={2000}
                disabled={busy !== null}
                placeholder="Or answer in your own words"
                aria-label={`Answer ${decision.ref} in your own words`}
                onChange={(event) => setWritten(event.target.value)}
              />
              <Button type="submit" variant="ghost" size="xs" disabled={busy !== null || written.trim() === ""}>
                {busy === "text" ? "Answering…" : "Answer"}
              </Button>
            </form>
          ) : null}
        </div>
      </Disclosure>
      {discuss ? <div className="lens-projects-decision-discuss">{discuss(decision)}</div> : null}
    </article>
  );
}
