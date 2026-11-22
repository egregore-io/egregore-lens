import { useId } from "react";
import { CircleCheck, History, Info, RotateCw, Star, TriangleAlert } from "lucide-react";
import { LoadingPlaceholder, StatusBadge } from "@/ui/design/patterns";
import { Button, Disclosure, Tooltip, TooltipProvider } from "@/ui/design/primitives";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import { HomeConsolePanel } from "./projectsConsolePanel";
import {
  clockTime,
  decisionOptionName,
  fullTime,
  isoTime,
  needsYouCount,
  needsYouMore,
  type AdmittedDecision,
} from "./projectDecisions";
import type { ProjectOpenDecisions } from "./useProjectOpenDecisions";

/** Bravo's honest-empty ruling: nothing can create a decision for the user yet. */
const EMPTY_REASON = "Decisions can't arrive yet: import and agent requests aren't built.";

/**
 * The Decisions tab's "Needs you" panel: the user's OPEN decisions as
 * compact cards in the dashboard's console-panel family (C35, C43 S7a).
 * Read-only: it has no write affordance. The actions area of each card
 * (row 2, column 3) is reserved for Approve and Change (S3) and is empty.
 */
export function ProjectNeedsYouPanel({ decisions }: { decisions: ProjectOpenDecisions }) {
  const baseId = useId();
  const headingId = `${baseId}-heading`;
  return (
    <TooltipProvider>
      <HomeConsolePanel
        title="Needs you"
        meta="decisions · oldest first"
        headingId={headingId}
        adornment={<NeedsYouAdornment decisions={decisions} baseId={baseId} />}
      >
        <NeedsYouBody decisions={decisions} baseId={baseId} />
      </HomeConsolePanel>
    </TooltipProvider>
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
export function NeedsYouBody({ decisions, baseId }: { decisions: ProjectOpenDecisions; baseId: string }) {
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
  if (view.decisions.length === 0 && view.openTotal === 0) {
    return (
      <p className="lens-projects-home-empty lens-projects-decisions-quiet">
        <CircleCheck aria-hidden="true" className="lens-projects-button-icon" />
        <span>Nothing needs you</span>
        <Tooltip label={EMPTY_REASON}>
          <Button variant="ghost" size="icon-xs" aria-label={EMPTY_REASON}>
            <Info aria-hidden="true" className="lens-projects-button-icon" />
          </Button>
        </Tooltip>
      </p>
    );
  }
  return (
    <>
      <ul
        className="lens-projects-home-rows lens-projects-decisions"
        aria-label="Open decisions, oldest first"
        data-stale={view.state === "stale" || undefined}
      >
        {view.decisions.map((decision) => (
          <li key={decision.id}>
            <DecisionCard decision={decision} baseId={baseId} />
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

function DecisionCard({ decision, baseId }: { decision: AdmittedDecision; baseId: string }) {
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
    </article>
  );
}
