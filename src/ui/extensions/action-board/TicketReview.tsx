import { FileChip, MarkdownPathLink, PersonChip, ReferenceText } from "@/ui/extensions/host";
import type { BoardReviewRound } from "@/runtime/types/projects";
import type { ActionItem, ActionItemActiveReview } from "./actionBoardModel";
import { useActionItemUpdates } from "./actionBoardStore";
import { useReviewRounds } from "./ticketHistory";
import "./ticketHistory.css";

type Review = ActionItemActiveReview & Partial<Pick<BoardReviewRound, "body" | "state">>;

function ReviewRound({ round, projectId }: { round: Review; projectId: string }) {
  const verdict = round.verdict === "PASS" || round.verdict === "HOLD" ? round.verdict : undefined;
  const state = verdict === "PASS" ? "Passed" : verdict === "HOLD" ? "HOLD" :
    round.state === "superseded" ? "Superseded" : "Awaiting review";
  return <article className="lens-ticket-event">
    <h3 data-verdict={verdict}>{state} · Round {round.round}</h3>
    <div className="lens-ticket-event-meta">
      {round.reviewerId ? <>Reviewed by <PersonChip name={round.reviewerId} projectId={projectId} /></> :
        "No reviewer linked"}
      {round.pin && <code title={round.pin}>{round.pin}</code>}
    </div>
    {round.body && <div><ReferenceText text={round.body} /></div>}
    {(round.receipt || round.repro) && <div className="lens-ticket-event-meta">
      {round.receipt && (/^https?:\/\//i.test(round.receipt)
        ? <MarkdownPathLink href={round.receipt}>Review receipt</MarkdownPathLink>
        : <FileChip path={round.receipt} written={round.receipt} documentKind="review" verdict={verdict}
            reviewer={round.reviewerId ?? undefined} round={round.round} />)}
      {round.repro && (/^https?:\/\//i.test(round.repro)
        ? <MarkdownPathLink href={round.repro}>Repro</MarkdownPathLink>
        : <FileChip path={round.repro} written={round.repro} documentKind="repro" />)}
    </div>}
  </article>;
}

export function TicketReview({ item }: { item: ActionItem }) {
  const history = useReviewRounds(item.id);
  const updates = useActionItemUpdates(item.id);
  // The board link is authoritative. Never infer a reviewer or a round from a
  // manual progress update's author, the assignee, or a filename.
  const rounds: Review[] = [...history.rows].sort((a, b) => b.round - a.round);
  if (!rounds.length && item.activeReview) rounds.push(item.activeReview);
  const [current, ...earlier] = rounds;
  const legacy = updates.updates.filter(event => event.itemId === item.id &&
    ["passed", "held", "sent_to_review"].includes(event.kind)).sort((a, b) => b.createdAt - a.createdAt);
  return <section className="lens-ticket-history" aria-label="Review rounds">
    {history.error && <p role="alert">{history.error} <button type="button" onClick={history.refresh}>Retry</button></p>}
    {updates.error && <p role="alert">Could not load review updates. <button type="button" onClick={updates.refresh}>Retry</button></p>}
    {!current && !legacy.length && !history.error && !updates.error && <p role="status">
      {history.loading || updates.loading ? "Loading reviews…" : "No reviews yet."}
    </p>}
    {current && <ReviewRound round={current} projectId={item.egregoreProjectId} />}
    {earlier.length > 0 && <details>
      <summary>Earlier rounds · {earlier.length}</summary>
      {earlier.map(round => <ReviewRound key={round.roundRef} round={round} projectId={item.egregoreProjectId} />)}
    </details>}
    {!!legacy.length && <details open={!current}>
      <summary>Review updates · {legacy.length}</summary>
      {legacy.map(event => <article className="lens-ticket-event" key={event.id}>
        <strong data-verdict={event.kind === "held" ? "HOLD" : event.kind === "passed" ? "PASS" : undefined}>
          {event.kind === "held" ? "HOLD" : event.kind === "passed" ? "Passed" : "Sent to review"}
        </strong>
        <div><ReferenceText text={event.body} /></div>
        {event.findings.length > 0 && <ul>{event.findings.map((finding, i) =>
          <li key={i}><ReferenceText text={finding} /></li>)}</ul>}
      </article>)}
    </details>}
  </section>;
}
