import { useCallback, useEffect, useRef, useState } from "react";
import { Check, Send } from "lucide-react";
import { Identicon, Spinner } from "@/ui/design/primitives";
import { reviewSendReportLines } from "./sendReviewNote";
import type { ReviewSendReport, ReviewSendRoute } from "./reviewTypes";
import "@/ui/features/comments/comment-threads.css";
import "./ReviewLayer.css";

export type ReviewSendPhase =
  | { kind: "ready" }
  | { kind: "sending"; count: number; routes: ReviewSendRoute[] }
  /** The last send's answer per recipient, kept until the next send (or the confirmation fades). */
  | { kind: "sent"; count: number; report: ReviewSendReport | null };

export interface ReviewSendIslandProps {
  peerWarning?: string;
  /** Every waiting comment on this page, routed or not. A note can have several. */
  waiting: number;
  routes: readonly ReviewSendRoute[];
  /** Note numbers by id, for the hover list and chip titles. */
  numberOf: (id: string) => number;
  /** Why Send cannot run (an old version, no owner, delivery down…). */
  disabledReason?: string;
  /** Another review action (a save) is running. */
  busy?: boolean;
  phase: ReviewSendPhase;
  onSend: () => void;
}

/**
 * The Send island's state, shared by every review surface (ReviewLayer, PDF): the sending phase
 * and the last send's report. no camera and no Retry; a send shows what
 * Nexus answered for each recipient.
 */
export function useReviewSendIsland() {
  const [phase, setPhase] = useState<ReviewSendPhase>({ kind: "ready" });
  const timer = useRef<number | undefined>(undefined);
  // Sender r1.1 #3 / r1.2: the send that owns the island now. The island belongs to the file under
  // review, identified by its path. `begin` hands out a ticket, and only the latest ticket may
  // complete the island. `reset` (a different path) retires every earlier ticket, so an old
  // file's send never touches the new file's island.
  const owner = useRef(0);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  /** Starts a send and returns its ticket for `done` / `fail`. */
  const begin = (count: number, routes: ReviewSendRoute[]): number => {
    window.clearTimeout(timer.current);
    setPhase({ kind: "sending", count, routes });
    return ++owner.current;
  };
  const fail = (ticket: number) => {
    if (ticket === owner.current) setPhase({ kind: "ready" });
  };
  const done = (ticket: number, count: number, report: ReviewSendReport | null = null) => {
    if (ticket !== owner.current) return;
    setPhase({ kind: "sent", count, report });
    // A clean send's confirmation fades; anything not sent stays said until the next send.
    const clean = !report || (!report.failed.length && !report.notices.length);
    if (clean) timer.current = window.setTimeout(() => setPhase({ kind: "ready" }), 2500);
  };
  /** A different file (another path): its own island, and no earlier send may complete it. */
  const reset = useCallback(() => {
    owner.current += 1;
    window.clearTimeout(timer.current);
    setPhase({ kind: "ready" });
  }, []);
  return { phase, begin, fail, done, reset };
}

function chip(route: ReviewSendRoute, count?: number, numberOf?: (id: string) => number) {
  const numbers = numberOf ? [...new Set(route.noteIds)].map(numberOf).sort((a, b) => a - b) : [];
  const title = numberOf
    ? `${route.label}: ${numbers.length === 1 ? "note" : "notes"} ${numbers.join(", ")}`
    : route.label;
  return (
    <span className="lens-comments-mention-chip" key={route.key} title={title}>
      <Identicon seed={route.seed} className="lens-comments-avatar" />
      <span className="review-send-label">@{route.label}</span>
      {count !== undefined ? <span className="review-send-n">{count}</span> : null}
    </span>
  );
}

/** Per recipient, what Nexus answered: "Sent to @a @b", "Not sent to @c: <error>". */
function SendReport({ report }: { report: ReviewSendReport }) {
  const { sent, problems } = reviewSendReportLines(report);
  if (!sent && !problems.length) return null;
  return (
    <div className="review-send-result" data-tone={problems.length ? "error" : undefined}>
      {sent ? (
        <span className="review-send-done" role="status">
          <Check size={13} aria-hidden="true" />
          {sent}
        </span>
      ) : null}
      {problems.map((line) => (
        <span className="review-send-problem" role="alert" key={line}>{line}</span>
      ))}
    </div>
  );
}

/**
 * slice 1: the ONE Send control on a review page (Mockups, Files HTML, PDF). It holds the
 * primary action and the recipient mention chips, and shows only while notes wait (or to say
 * what the last send did).
 */
export function ReviewSendIsland({
  waiting: waitingNow,
  routes: routesNow,
  peerWarning,
  numberOf,
  disabledReason,
  busy = false,
  phase,
  onSend,
}: ReviewSendIslandProps) {
  const report = phase.kind === "sent" ? phase.report : null;
  // The report shows once nothing waits; a note saved meanwhile brings Send straight back with it.
  if (phase.kind === "sent" && !waitingNow) {
    return (
      <div className="mockups-island review-send-island" role="group" aria-label="Send waiting notes" data-state="sent">
        {report ? <SendReport report={report} /> : (
          <span className="review-send-done" role="status">
            <Check size={13} aria-hidden="true" />
            Sent {phase.count}
          </span>
        )}
      </div>
    );
  }
  const sending = phase.kind === "sending";
  // While sending, the island shows what it is sending, even once the notes read as sent.
  const waiting = phase.kind === "sending" ? phase.count : waitingNow;
  const routes = phase.kind === "sending" ? phase.routes : routesNow;
  if (!waiting) return null;
  const names = routes.map((route) => route.label).join(", ");
  const verb = sending ? "Sending" : "Send";
  const label = names ? `${verb} ${waiting} to ${names}` : `${verb} ${waiting}`;
  const blocked = Boolean(disabledReason) || sending || busy;
  const hasProblems = Boolean(report && reviewSendReportLines(report).problems.length > 0);
  return (
    <div
      className="mockups-island review-send-island"
      role="group"
      aria-label="Send waiting notes"
      data-state={sending ? "sending" : "ready"}
      data-has-problems={hasProblems ? "true" : undefined}
    >
      {!sending && peerWarning && <span role="status">{peerWarning}</span>}
      {report ? <SendReport report={report} /> : null}
      <button
        type="button"
        className="review-action is-primary"
        aria-label={label}
        title={disabledReason || label}
        disabled={blocked}
        onClick={onSend}
      >
        {sending ? <Spinner className="review-send-spin" /> : <Send aria-hidden="true" />}
        {verb} {waiting}
      </button>
      {disabledReason && !sending ? (
        <span className="review-send-why">{disabledReason}</span>
      ) : (
        <>
          <span className="review-send-to">to</span>
          {routes.map((route) => chip(route, route.noteIds.length, numberOf))}
        </>
      )}
      {routes.length > 0 && !disabledReason && !hasProblems ? (
        <div className="review-send-pop" aria-hidden="true">
          {routes.map((route) => (
            <div className="review-send-pop-row" key={route.key}>
              {chip(route)}
              <span className="review-send-pop-notes">
                {[...new Set(route.noteIds)].map((id) => (
                  <span className="review-number" key={id} title={`Note ${numberOf(id)}`}>
                    {numberOf(id)}
                  </span>
                ))}
              </span>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
