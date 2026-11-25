import { useCallback, useRef, useState, type ReactNode } from "react";
import { Star, X } from "lucide-react";
import { Button } from "@/ui/design/primitives";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import {
  fullTime,
  isoTime,
  type AdmittedDecision,
  type DecisionAnswer,
  type DecisionNoteSender,
  type DecisionNotice,
  type DecisionWriteOutcome,
} from "./projectDecisions";

type Mode = "approve" | "discuss" | "change";
const MODES: ReadonlyArray<readonly [Mode, string]> = [
  ["approve", "Approve"],
  ["discuss", "Discuss"],
  ["change", "Change"],
];
const NOTE_HINT =
  "Approve: note optional. Discuss: ask or comment, it stays open as a thread. Change: say what you want instead.";

type Status = Readonly<{ tone: "info" | "error" | "done"; text: string }> | null;

/**
 * One open decision the user can act on, in the shape of the original
 * project board's card: the question and its context in full, the options as
 * tiles to pick, ONE note box, a choice of Approve, Discuss or Change, and
 * one Send. Approve records the picked option (or the recommended one);
 * Change records the note as the answer; Discuss sends the note to the agent
 * as a thread and leaves the decision open. A recorded answer is also sent
 * to the agent. Nothing is shown as recorded or sent before it is.
 */
export function DecisionAnswerCard({
  decision,
  baseId,
  answer,
  sender,
  thread,
  onRecorded,
  remove,
}: {
  decision: AdmittedDecision;
  baseId: string;
  answer: (
    decision: AdmittedDecision,
    answer: DecisionAnswer,
    onceRecorded?: () => Promise<void>,
  ) => Promise<DecisionWriteOutcome>;
  sender: DecisionNoteSender | null;
  thread?: ReactNode;
  /** Told once an answer IS recorded, with whether the agent was told. */
  onRecorded?: (notice: DecisionNotice) => void;
  /** Take this decision off the board. Absent: no Remove control. */
  remove?: (decision: AdmittedDecision) => Promise<DecisionWriteOutcome>;
}) {
  const refId = `${baseId}-${decision.id}-ref`;
  const titleId = `${baseId}-${decision.id}-title`;
  const [picked, setPicked] = useState<string | null>(null);
  const [mode, setMode] = useState<Mode>("approve");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<Status>(null);
  const running = useRef(false);
  const recommended = decision.options.find((option) => option.recommended) ?? null;
  const recipient = sender?.recipientLabel ?? null;

  const go = useCallback(async () => {
    if (running.current) return;
    const words = note.trim();
    if (mode !== "approve" && !words) {
      setStatus({ tone: "error", text: "Write a note first." });
      return;
    }
    if (mode === "approve" && !picked && !recommended) {
      setStatus({ tone: "error", text: decision.options.length ? "Pick an option first." : "Use Change and write your answer." });
      return;
    }
    // What the person saw when they clicked: who it goes to, and through what.
    // Nothing after an await may send to anyone else, or to anyone at all if
    // there was nobody then.
    const clicked = recipient && sender ? { sender, recipient, key: sender.recipientKey ?? null } : null;
    if (mode === "discuss" && !clicked) {
      setStatus({ tone: "error", text: sender?.reason ?? "There is no agent to send this to. Use the thread below." });
      return;
    }
    running.current = true;
    setBusy(true);
    try {
      if (mode === "discuss") {
        setStatus({ tone: "info", text: "Sending…" });
        const sent = await clicked!.sender.send(words, { recipientKey: clicked!.key });
        if (sent.ok) {
          setNote("");
          setStatus({ tone: "done", text: `Sent to ${clicked!.recipient} (${sent.threadRef}). The decision stays open.` });
        } else {
          if (sent.saved) setNote("");
          setStatus({ tone: "error", text: sent.saved ? `Saved in the thread, not sent: ${sent.message}` : `Not sent: ${sent.message}` });
        }
        return;
      }
      setStatus({ tone: "info", text: "Recording…" });
      const chosen = mode === "approve" ? decision.options.find((option) => option.key === picked) ?? null : null;
      const given: DecisionAnswer =
        mode === "change"
          ? { kind: "text", text: words }
          : chosen
            ? { kind: "option", key: chosen.key, note: words }
            : { kind: "approve", note: words };
      const label =
        mode === "change"
          ? words
          : `(${(chosen ?? recommended)!.key}) ${(chosen ?? recommended)!.label}${words ? `. Note: ${words}` : ""}`;
      // The agent is told once the store has recorded the answer and before
      // the lists are read again, while this card (and its thread) is still
      // here: telling it after the card has left the list would be cut off.
      let notice: DecisionNotice = { tone: "done", text: `${decision.ref} recorded. No agent to tell.` };
      const outcome = await answer(decision, given, async () => {
        // Nobody to tell at the click: record only. Never a send, a thread or a registration.
        if (!clicked) return;
        const told = await clicked.sender.send(`Decided ${decision.ref}: ${label}`, { recipientKey: clicked.key });
        notice = told.ok
          ? { tone: "done", text: `${decision.ref} recorded and sent to ${clicked.recipient}.` }
          : { tone: "error", text: `${decision.ref} recorded. Telling ${clicked.recipient} failed: ${told.message}` };
      });
      if (!outcome.ok) {
        setStatus({ tone: "error", text: `Not recorded: ${outcome.message}` });
        return;
      }
      // With a panel to say it, the panel says it: this card leaves the list.
      if (onRecorded) {
        setStatus(null);
        onRecorded(notice);
      } else {
        setStatus(notice);
      }
    } finally {
      running.current = false;
      setBusy(false);
    }
  }, [answer, decision, mode, note, onRecorded, picked, recipient, recommended, sender]);

  const onRemove = useCallback(async () => {
    if (!remove || running.current) return;
    running.current = true;
    setBusy(true);
    setStatus({ tone: "info", text: "Removing…" });
    try {
      const outcome = await remove(decision);
      if (!outcome.ok) {
        setStatus({ tone: "error", text: `Not removed: ${outcome.message}` });
        return;
      }
      const notice: DecisionNotice = {
        tone: "done",
        text: `${decision.ref} removed from the board.`,
        ...(outcome.revision === undefined
          ? {}
          : { undo: { id: decision.id, ref: decision.ref, revision: outcome.revision } }),
      };
      if (onRecorded) {
        setStatus(null);
        onRecorded(notice);
      } else {
        setStatus(notice);
      }
    } finally {
      running.current = false;
      setBusy(false);
    }
  }, [decision, onRecorded, remove]);

  const adds = Boolean(recipient && sender?.adds);
  const sendLabel =
    mode === "discuss"
      ? recipient
        ? adds
          ? `Add ${recipient} to thread and send`
          : `Send to ${recipient}`
        : "Send"
      : recipient
        ? `Record and send to ${recipient}`
        : "Record";
  // Said under the controls: who a recorded answer also reaches, or why nobody.
  const hint =
    mode !== "discuss" && adds
      ? `${recipient} will be added to this decision's thread.`
      : !recipient && sender?.reason
        ? sender.reason
        : null;

  return (
    <article className="lens-decision-card" aria-labelledby={`${refId} ${titleId}`}>
      <header className="lens-decision-card-head">
        <span id={refId} className="lens-projects-decision-ref">
          {decision.ref}
        </span>
        <h3 id={titleId} className="lens-decision-card-title">
          {decision.title}
        </h3>
        <time
          className="lens-projects-decision-age"
          dateTime={isoTime(decision.createdAt)}
          title={`Asked by ${decision.askedBy.label} · ${fullTime(decision.createdAt)}`}
        >
          {formatRelativeTime(decision.createdAt)}
        </time>
        {remove ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            disabled={busy}
            aria-label={`Remove ${decision.ref} from the board`}
            title="Remove from the board"
            onClick={() => void onRemove()}
          >
            <X aria-hidden="true" className="lens-projects-button-icon" />
          </Button>
        ) : null}
      </header>
      {decision.context ? <p className="lens-decision-card-body">{decision.context}</p> : null}
      {decision.recommendation ? (
        <p className="lens-decision-card-rec">
          <b>Recommended:</b> {decision.recommendation}
        </p>
      ) : null}
      {decision.options.length > 0 ? (
        <div className="lens-decision-tiles" role="group" aria-label={`Options for ${decision.ref}`}>
          {decision.options.map((option) => (
            <button
              key={option.key}
              type="button"
              className="lens-decision-tile"
              aria-pressed={picked === option.key}
              disabled={busy}
              onClick={() => {
                setPicked((current) => (current === option.key ? null : option.key));
                setMode("approve");
                setStatus(null);
              }}
            >
              <span className="lens-decision-tile-letter" aria-hidden="true">
                {option.key.toUpperCase()}
              </span>
              <span className="lens-decision-tile-text">
                <span className="lens-decision-tile-label">{option.label}</span>
                {option.description ? (
                  <span className="lens-decision-tile-description">{option.description}</span>
                ) : null}
              </span>
              {option.recommended ? (
                <span className="lens-decision-tile-tag">
                  <Star aria-hidden="true" className="lens-projects-decision-star" />
                  Recommended
                </span>
              ) : null}
            </button>
          ))}
        </div>
      ) : null}
      <div className="lens-decision-compose">
        <textarea
          value={note}
          maxLength={4000}
          disabled={busy}
          placeholder={NOTE_HINT}
          aria-label={`Note on ${decision.ref}`}
          onChange={(event) => {
            setNote(event.target.value);
            if (status?.tone === "error") setStatus(null);
          }}
        />
        <div className="lens-decision-actions">
          <div className="lens-decision-seg" role="group" aria-label="Send as">
            {MODES.map(([key, text]) => (
              <button
                key={key}
                type="button"
                aria-pressed={mode === key}
                disabled={busy}
                onClick={() => {
                  setMode(key);
                  setStatus(null);
                }}
              >
                {text}
              </button>
            ))}
          </div>
          <Button
            type="button"
            variant="primary"
            size="sm"
            className="lens-decision-send"
            disabled={busy}
            onClick={() => void go()}
          >
            {sendLabel}
          </Button>
        </div>
        {hint ? <p className="lens-decision-status lens-decision-hint">{hint}</p> : null}
        <p
          className="lens-decision-status"
          data-tone={status?.tone}
          role={status?.tone === "error" ? "alert" : "status"}
        >
          {status?.text ?? ""}
        </p>
      </div>
      {thread ? <div className="lens-decision-thread">{thread}</div> : null}
    </article>
  );
}
