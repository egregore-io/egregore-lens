// Discuss on an Action Board decision (C40 "Decision host"): the task card's
// Discuss for a decision. A control names the decision's open comment
// threads and opens the shared discussion panel (start a thread, read,
// reply, send to an agent) below it. Everything goes through the comments
// port; the host supplies where comments can be sent.
import "./comment-threads.css";
import { useEffect, useId, useMemo, useState } from "react";
import { ChevronDown, CircleCheck, MessageCircle } from "lucide-react";
import { Button } from "@/ui/design/primitives";
import type {
  CommentSubjectInput,
  CommentsPort,
  DecisionDiscussionSummary,
} from "@/ports/comments/CommentsPort";
import type { CommentDelivery } from "@/ports/comments/CommentDeliveryPort";
import { useRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";
import { CommentThreads } from "./CommentThreads";
import { WaitingDiscussions } from "./WaitingDiscussions";
import { CommentAuthorAvatar } from "./CommentThreadParts";

export type DecisionDiscussionProps = {
  /** The decision's stable id: what its threads are about. */
  decisionId: string;
  /** Its `D-<n>` alias, for the control's and the panel's names. */
  decisionRef: string;
  /**
   * The project the host shows the decision in. Starting a thread is
   * refused, with nothing written or sent, when the stored decision is in
   * another project. `null`: a view of every project (no expectation).
   */
  projectId: string | null;
  /**
   * Where its comments can be sent: the host's
   * `useProjectCommentDelivery({ projectId })`, as for a task. Absent or
   * `null`: comments are saved here only.
   */
  delivery?: CommentDelivery | null;
  /**
   * Render nothing until the decision has a comment thread: for a host that
   * already has its own way to start the discussion (the Needs you card's
   * Discuss), so there is never a second box and a second Send. A failed
   * read is not "none": the control is shown.
   */
  onlyWhenDiscussed?: boolean;
  /** A page embeds one disclosure and the compact thread with its own reply row. */
  embedded?: boolean;
};

/** What the control knows of the decision's threads. `unknown` is a failed read, never "none". */
type SummaryRead =
  | { phase: "reading" }
  | { phase: "unknown" }
  | { phase: "ready"; summary: DecisionDiscussionSummary | null };

const READING: SummaryRead = { phase: "reading" };
const UNKNOWN: SummaryRead = { phase: "unknown" };

/** Changes that never alter the count or the last speaker. */
const QUIET_CHANGES = new Set(["receipt", "addressed", "recipient_added", "recipient_removed"]);

/**
 * The decision's summary for this port and decision only: a read for an
 * earlier decision, or one superseded by a newer read, is dropped.
 */
function useDecisionSummary(port: CommentsPort | null, decisionId: string): SummaryRead {
  const owner = useMemo(() => ({ port, decisionId }), [port, decisionId]);
  const [result, setResult] = useState<{ owner: typeof owner; read: SummaryRead }>();
  useEffect(() => {
    const { port: current, decisionId: id } = owner;
    if (!current?.listDecisionSummaries) return;
    let active = true;
    let latest = 0;
    const refresh = async () => {
      const sequence = ++latest;
      let read: SummaryRead;
      try {
        const rows = await current.listDecisionSummaries!([id]);
        read = { phase: "ready", summary: rows.find((row) => row.decisionId === id) ?? null };
      } catch {
        read = UNKNOWN;
      }
      if (active && sequence === latest) setResult({ owner, read });
    };
    let unsubscribe: (() => void) | undefined;
    try {
      unsubscribe = current.subscribe(({ subjectKind, subjectKey, change }) => {
        if (!active || (subjectKind && subjectKind !== "decision") || (subjectKey && subjectKey !== id)) return;
        if (change && QUIET_CHANGES.has(change)) return;
        void refresh();
      }, { kind: "decision", decisionId: id });
    } catch {
      // A disconnected event stream can still have a readable snapshot.
    }
    void refresh();
    return () => {
      active = false;
      try {
        unsubscribe?.();
      } catch {
        // A failing unsubscribe never affects the host.
      }
    };
  }, [owner]);
  if (!port?.listDecisionSummaries) return UNKNOWN;
  return result?.owner === owner ? result.read : READING;
}

function threadsText(read: SummaryRead): string {
  if (read.phase === "reading") return "reading comment threads";
  if (read.phase === "unknown") return "comment threads could not be read";
  const { summary } = read;
  if (!summary) return "no comment threads";
  if (!summary.openThreads) return "no open comment threads";
  return `${summary.openThreads} open comment ${summary.openThreads === 1 ? "thread" : "threads"}`;
}

/**
 * The Discuss control of one decision and, once opened, its comment threads.
 * The thread panel stays mounted while the host shows the same decision, so
 * a closed panel keeps its drafts; another decision starts closed.
 */
export function DecisionDiscussion({
  decisionId,
  decisionRef,
  projectId,
  delivery = null,
  onlyWhenDiscussed = false,
  embedded = false,
}: DecisionDiscussionProps) {
  const port = useRuntimeCommentsPort();
  const read = useDecisionSummary(port, decisionId);
  const [shown, setShown] = useState<{ decisionId: string; open: boolean } | null>(null);
  const mounted = shown?.decisionId === decisionId;
  const open = Boolean(mounted && shown?.open);
  const panelId = useId();
  const subject = useMemo<CommentSubjectInput>(
    () => ({ kind: "decision", decisionId, alias: decisionRef, projectId }),
    [decisionId, decisionRef, projectId],
  );
  const summary = read.phase === "ready" ? read.summary : null;
  const latest = summary && summary.openThreads > 0 ? summary.latest : null;
  if (onlyWhenDiscussed && (read.phase === "reading" || (read.phase === "ready" && !summary))) return null;
  return (
    <div className="lens-comments-decision" data-open={open || undefined}>
      <Button
        variant="ghost"
        size="xs"
        className="lens-comments-decision-toggle"
        aria-expanded={open}
        aria-controls={mounted ? panelId : undefined}
        aria-label={embedded && summary
          ? `Discussion for ${decisionRef}, ${summary.count} ${summary.count === 1 ? "comment" : "comments"}`
          : `Discuss ${decisionRef}, ${threadsText(read)}`}
        aria-busy={read.phase === "reading" || undefined}
        title={latest?.preview}
        onClick={() => setShown({ decisionId, open: !open })}
      >
        <MessageCircle aria-hidden="true" className="lens-comments-mark-icon" />
        {embedded ? "Discussion" : "Discuss"}
        {embedded && summary?.count ? (
          <span className="lens-comments-decision-count">{summary.count}</span>
        ) : read.phase === "unknown" ? (
          <span className="lens-comments-decision-count" data-state="unknown" aria-hidden="true">?</span>
        ) : summary && summary.openThreads > 0 ? (
          <span className="lens-comments-decision-count" aria-hidden="true">{summary.openThreads}</span>
        ) : summary ? (
          <CircleCheck aria-hidden="true" className="lens-comments-mark-icon" data-state="closed" />
        ) : null}
        {latest ? <CommentAuthorAvatar author={latest.author} /> : null}
        {embedded && <ChevronDown aria-hidden="true" className="lens-comments-mark-icon" />}
      </Button>
      <WaitingDiscussions decisionId={decisionId} />
      {mounted ? (
        <div id={panelId} className="lens-comments-decision-panel" hidden={!open}>
          {!embedded && <p className="lens-comments-decision-open-cue">Discussing keeps {decisionRef} open.</p>}
          <CommentThreads
            subject={subject}
            presentation={embedded ? "card" : "discussion"}
            label={`Comments on ${decisionRef}`}
            delivery={delivery}
          />
        </div>
      ) : null}
    </div>
  );
}
