import { DecisionNotificationMark } from "./DecisionNotificationMark";
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { Check, MessageSquarePlus, PenLine, Star, X } from "lucide-react";
import { Button, Identicon } from "@/ui/design/primitives";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import { humanDecisionAskerLabel, PeekFor, ReferenceText, TicketChip, useTicketOwnerDisplay } from "@/ui/extensions/host";
import "./DecisionPage.css";
import "../project-wiki/components/documentDecision.css";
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
export const DecisionTicketRefs = createContext<ReadonlyMap<string, string> | undefined>(undefined);
const MODES: ReadonlyArray<readonly [Mode, string]> = [
  ["approve", "Approve"],
  ["discuss", "Discuss"],
  ["change", "Change"],
];
/** The note box's name and prompt for each choice: what the words become. */
const BOX: Record<Mode, (ref: string) => Readonly<{ label: string; placeholder: string }>> = {
  approve: (ref) => ({ label: `Note on ${ref}`, placeholder: "Optional note, sent with your approval." }),
  discuss: (ref) => ({
    label: `Question or comment on ${ref}`,
    placeholder: "Ask or comment. The decision stays open.",
  }),
  change: (ref) => ({ label: `Your answer to ${ref}`, placeholder: "Your answer, in your own words." }),
};

/**
 * `sentTo`: a Discuss note's recipients Nexus accepted, owner first, shown as avatar chips before
 * `text`; `notSent`: one line per recipient Nexus did not accept (its own words) or that is not a
 * live agent at Send. Nothing is retried.
 */
type Status = (Omit<DecisionNotice, "tone"> & {
  tone: "info" | "error" | "done";
  sentTo?: readonly string[];
  notSent?: readonly string[];
}) | null;

/** A page that cites a decision (C-075): the docs index's decision backlinks (lane A2). */
export type DecisionOrigin = Readonly<{ kind: string; slug: string; title: string; path?: string; section?: string | null }>;

/**
 * "From <page>": the pages that cite this decision, each a door to the page when the
 * host can open one, else plain text. Nothing when no page cites it.
 */
export function DecisionOrigins({
  origins,
  onOpen,
}: {
  origins?: readonly DecisionOrigin[];
  onOpen?: (origin: DecisionOrigin) => void;
}) {
  if (!origins || origins.length === 0) return null;
  return (
    <p className="lens-decision-origins">
      <span className="lens-decision-origins-label">From</span>
      {origins.map((origin, index) => (
        <span key={`${origin.kind}:${origin.slug}`} className="lens-decision-origin">
          {index > 0 ? ", " : " "}
          {onOpen ? (
            <button
              type="button"
              className="lens-decision-origin-link"
              aria-label={`Open the page ${origin.title}`}
              onClick={() => onOpen(origin)}
            >
              {origin.title}
            </button>
          ) : (
            <span className="lens-decision-origin-name">{origin.title}</span>
          )}
        </span>
      ))}
    </p>
  );
}

/**
 * One open decision the user can act on, in the shape of the original
 * project board's card: the question and its context in full, the options as
 * tiles to pick, a choice of Approve, Discuss or Change, and one Send whose
 * label says what it will do before it is pressed. Approve is chosen on every
 * fresh card and again after every send; the note box is hidden under
 * Approve (behind "Add a note") and opens, focused, for Discuss and Change.
 * Approve records the picked tile, or with none picked the recommended one,
 * and Send names which ("Approve B: Hold"); Change records the typed text as
 * the answer; Discuss sends the text to the agent on the decision's thread
 * and leaves the decision open, as its Send says. Typing never changes the
 * choice. A recorded answer is also sent to the agent. Nothing is shown as
 * recorded or sent before it is.
 */
export function DecisionAnswerCard({
  embedded = false,
  decision,
  baseId,
  answer,
  sender,
  thread,
  onRecorded,
  remove,
  origins,
  onOpenOrigin,
}: {
  embedded?: boolean;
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
  /** The pages that cite this decision ("From <page>"). Absent or empty: no line. */
  origins?: readonly DecisionOrigin[];
  /** Open a citing page. Absent: the page names are plain text. */
  onOpenOrigin?: (origin: DecisionOrigin) => void;
}) {
  const refId = `${baseId}-${decision.id}-ref`;
  const refs = useContext(DecisionTicketRefs);
  const ticket = decision.linkedTicketId && refs?.get(decision.linkedTicketId);
  const titleId = `${baseId}-${decision.id}-title`;
  const [picked, setPicked] = useState<string | null>(null);
  const initialMode = embedded && !decision.options.length ? "change" : "approve";
  const [mode, setMode] = useState<Mode>(initialMode);
  const [note, setNote] = useState("");
  // Under Approve the box is opened on request ("Add a note"); Discuss and Change always show it.
  const [noteOpen, setNoteOpen] = useState(false);
  const [focusBox, setFocusBox] = useState(0);
  const box = useRef<HTMLTextAreaElement>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<Status>(null);
  const running = useRef(false);
  const recommended = decision.options.find((option) => option.recommended) ?? null;
  const recipient = sender?.recipientLabel ?? null;
  // a Discuss note goes to the owner plus the agents it mentions. Who that
  // is NOW shows on its Send as a preview only: Send resolves it again from live data.
  const audience = mode === "discuss" && sender?.audience ? sender.audience(note) : null;
  const discussNames = audience ? (audience.labels.length ? audience.labels.join(", ") : null) : recipient;
  const showBox = !!refs || mode !== "approve" || noteOpen;
  useEffect(() => {
    if (focusBox) box.current?.focus();
  }, [focusBox]);
  const choose = useCallback(
    (next: Mode) => {
      setMode(next);
      setStatus(null);
      if (next === "approve") {
        // Back to Approve: an empty box goes away; words already typed stay in sight, as the note.
        setNoteOpen(note.trim() !== "");
      } else {
        setFocusBox((count) => count + 1);
      }
    },
    [note],
  );
  /** After a send: the card as it starts, Approve chosen and nothing picked. */
  const reset = useCallback(() => {
    setPicked(null);
    setMode(initialMode);
    setNote("");
    setNoteOpen(false);
  }, [initialMode]);

  const go = useCallback(async () => {
    if (running.current) return;
    const words = note.trim();
    if (mode !== "approve" && !words) {
      setStatus({ tone: "error", text: mode === "change" ? "Write your answer first." : "Write a note first." });
      return;
    }
    if (mode === "approve" && !picked && !recommended) {
      setStatus({ tone: "error", text: decision.options.length ? "Pick an option first." : "Use Change and write your answer." });
      return;
    }
    // A recorded answer's outcome: who the person saw when they clicked, and nobody else.
    const who = sender?.outcomeRecipientLabel === undefined ? recipient : sender.outcomeRecipientLabel;
    const key = sender?.outcomeRecipientKey === undefined ? sender?.recipientKey : sender.outcomeRecipientKey;
    const clicked = who && sender ? { sender, recipient: who, key: key ?? null } : null;
    if (mode === "discuss" && !sender) {
      setStatus({ tone: "error", text: "There is no agent to send this to. Use the thread below." });
      return;
    }
    running.current = true;
    setBusy(true);
    try {
      if (mode === "discuss") {
        setStatus({ tone: "info", text: "Sending…" });
        // Who it goes to is resolved by the send itself, from live data at this click.
        const sent = await sender!.send(words);
        if (sent.ok) {
          reset();
          // Per recipient, Nexus's own answer: accepted (avatar chips, owner first), its error
          // text, or not a live agent. No Retry.
          const sentTo = sent.sentTo ?? [];
          const notSent = [
            ...(sent.notSent ?? []).map(({ label, error }) => `Not sent to @${label}: ${error}`),
            ...(sent.unreachable ?? []).map(({ reason }) => reason),
          ];
          setStatus({
            tone: notSent.length ? "error" : sent.pending?.length ? "info" : "done",
            ...(sentTo.length ? { sentTo } : {}),
            ...(notSent.length ? { notSent } : {}),
            text: sent.pending?.length
              ? `Saved in the thread (${sent.threadRef}). Delivery unconfirmed for ${sent.pending.join(", ")}. The decision stays open.`
              : sentTo.length
              ? `(${sent.threadRef}). The decision stays open.`
              : `Saved in the thread (${sent.threadRef}), not sent to anyone. The decision stays open.`,
          });
        } else {
          // Saved in the thread: the words are there, so the card starts again on Approve.
          if (sent.saved) reset();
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
      let notice: DecisionNotice = sender?.outcomeUnreachableReason
        ? {
            tone: "done",
            text: embedded
              ? `Saved without notification · ${sender.outcomeUnreachableReason}`
              : `${decision.ref} recorded. Not sent: ${sender.outcomeUnreachableReason}`,
          }
        : {
            tone: "done",
            text: embedded
              ? "Saved without notification · No linked recipient"
              : `${decision.ref} recorded. No agent to tell.`,
          };
      const outcome = await answer(decision, given, async () => {
        // Nobody to tell at the click: record only. Never a send, a thread or a registration.
        if (!clicked) return;
        const tell = async (): Promise<DecisionNotice> => {
          let told;
          try { told = await clicked.sender.send(`Decided ${decision.ref}: ${label}`, {
            recipientKey: clicked.key, purpose: "outcome", revision: decision.revision + 1,
          }); } catch { told = {ok:false as const, message:"Notification unavailable"}; }
          return told.ok
            ? { tone: "done", text: embedded ? "Sent to @" + clicked.recipient : `${decision.ref} recorded and sent to ${clicked.recipient}.` }
            : { tone: "done", text: `${decision.ref} recorded.`, notification: {detail: told.message, retry:tell} };
        };
        notice = await tell();
      });
      if (!outcome.ok) {
        setStatus({ tone: "error", text: `Not recorded: ${outcome.message}` });
        return;
      }
      reset();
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
  }, [answer, decision, embedded, mode, note, onRecorded, picked, recipient, recommended, reset, sender]);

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

  const withNote = note.trim() ? ", with note" : "";
  const target = decision.options.find((option) => option.key === picked) ?? recommended;
  // What Send will do, said before it is pressed.
  const sendLabel =
    mode === "discuss"
      ? discussNames
        ? `Ask ${discussNames}, keep open`
        : "Ask, keep open"
      : mode === "change"
        ? "Record my answer"
        : target
          ? `Approve ${target.key.toUpperCase()}: ${target.label}${picked ? "" : " (recommended)"}${withNote}`
          : decision.options.length
            ? "Pick an option"
            : "Use Change to answer";
  const cannotSend = mode === "approve" ? !target : embedded && !note.trim();
  // Said under the controls: who a recorded answer also reaches, or why nobody.
  const outcomeRecipient = sender?.outcomeRecipientLabel === undefined ? recipient : sender.outcomeRecipientLabel;
  const hint = mode !== "discuss" && outcomeRecipient
        ? `${outcomeRecipient} is told once it is recorded.`
        : !recipient && sender?.reason
          ? sender.reason
          : null;
  const boxText = BOX[mode](decision.ref);
  const refChip = (
    <PeekFor decision={decision.ref}>
      <span id={refId} className="lens-projects-decision-ref">
        {decision.ref}
      </span>
    </PeekFor>
  );

  const ownerDisplay = useTicketOwnerDisplay();
  const askerInfo = humanDecisionAskerLabel(
    decision,
    (id) => ownerDisplay(decision.projectId, id),
  );
  return (
    <article className="lens-decision-card" aria-labelledby={`${refId} ${titleId}`}>
      <header className="lens-decision-card-head">
        {!refs && refChip}
        {embedded && outcomeRecipient && (
          <span className="lens-decision-recipient" title={`The recorded answer goes to ${outcomeRecipient}`}>
            <Identicon seed={outcomeRecipient} className="lens-decision-recipient-avatar" />
            <span>Notifies @{outcomeRecipient.replace(/^@/, "")}</span>
          </span>
        )}
        <h3 id={titleId} className="lens-decision-card-title">
          <ReferenceText text={decision.title} projectId={decision.projectId} />
        </h3>
        <time
          className="lens-projects-decision-age"
          dateTime={isoTime(decision.createdAt)}
          title={`Asked by ${askerInfo.label} · ${fullTime(decision.createdAt)}`}
        >
          {refs && "Proposed · "}{formatRelativeTime(decision.createdAt)}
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
      {refs && <div className="lens-decision-source">
        {refChip}
        <span>Proposed by {askerInfo.label}</span>
        {ticket && <>Decides <TicketChip alias={ticket} /></>}
      </div>}
      <DecisionOrigins origins={origins} onOpen={onOpenOrigin} />
      {decision.context ? (
        <p className="lens-decision-card-body">
          <ReferenceText text={decision.context} projectId={decision.projectId} />
        </p>
      ) : null}
      {decision.recommendation && !(embedded && recommended) ? (
        <p className="lens-decision-card-rec">
          <b>{embedded ? "Recommendation" : "Recommended:"}</b>{" "}
          <ReferenceText text={decision.recommendation} projectId={decision.projectId} />
        </p>
      ) : null}
      {decision.options.length > 0 ? (
        <div className="lens-decision-tiles" role="group" aria-label={`Options for ${decision.ref}`}>
          {(refs ? [...decision.options].sort((a,b) => Number(b.recommended) - Number(a.recommended)) : decision.options).map((option) => {
            const selectOption = () => {
              if (busy) return;
              setPicked((current) => (!embedded && current === option.key ? null : option.key));
              if (mode !== "approve") choose("approve");
              else setStatus(null);
            };
            return (
              <div
                key={option.key}
                role="button"
                tabIndex={busy ? -1 : 0}
                className="lens-decision-tile"
                aria-pressed={embedded ? mode === "approve" && target === option : picked === option.key || (!!refs && mode === "approve" && !picked && option.recommended)}
                aria-disabled={busy || undefined}
                onClick={(event) => {
                  if ((event.target as HTMLElement | null)?.closest("a, button")) return;
                  selectOption();
                }}
                onKeyDown={(event) => {
                  if ((event.target as HTMLElement | null)?.closest("a, button")) return;
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    selectOption();
                  }
                }}
              >
                <span className="lens-decision-tile-letter" aria-hidden="true">
                  {option.key.toUpperCase()}
                </span>
                <span className="lens-decision-tile-text">
                  <span className="lens-decision-tile-label">
                    <ReferenceText text={option.label} code projectId={decision.projectId} />
                  </span>
                  {embedded && option.recommended && decision.recommendation && (
                    <span className="lens-decision-reason">
                      <ReferenceText text={decision.recommendation} code projectId={decision.projectId} />
                    </span>
                  )}
                  {option.description ? (
                    <span className="lens-decision-tile-description">
                      <ReferenceText text={option.description} code projectId={decision.projectId} />
                    </span>
                  ) : null}
                </span>
                {option.recommended ? (
                  <span className="lens-decision-tile-tag">
                    <Star aria-hidden="true" className="lens-projects-decision-star" />
                    Recommended
                  </span>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}
      <div className="lens-decision-compose">
        {embedded ? (
          <div className="lens-decision-tools">
            {decision.options.length > 0 && <Button type="button" variant="ghost" size="xs" disabled={busy}
              onClick={() => choose(mode === "change" ? "approve" : "change")}>
              <PenLine aria-hidden="true" />{mode === "change" ? "Use options" : "Write an answer"}
            </Button>}
            {mode === "approve" && !note.trim() && (
              <Button type="button" variant="ghost" size="xs" aria-expanded={noteOpen} disabled={busy}
                onClick={() => { setNoteOpen(!noteOpen); if (!noteOpen) setFocusBox(count => count + 1); }}>
                <MessageSquarePlus aria-hidden="true" />{noteOpen ? "Hide note" : "Add note"}
              </Button>
            )}
          </div>
        ) : <div className="lens-decision-actions">
          <div className="lens-decision-seg" role="group" aria-label="Answer as">
            {MODES.map(([key, text]) => (
              <button
                key={key}
                type="button"
                aria-pressed={mode === key}
                disabled={busy}
                onClick={() => choose(key)}
              >
                {text}
              </button>
            ))}
          </div>
          {showBox ? null : (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="lens-decision-add-note"
              disabled={busy}
              onClick={() => {
                setNoteOpen(true);
                setFocusBox((count) => count + 1);
              }}
            >
              Add a note
            </Button>
          )}
        </div>}
        {showBox ? (
          <textarea
            ref={box}
            value={note}
            maxLength={4000}
            disabled={busy}
            placeholder={boxText.placeholder}
            aria-label={boxText.label}
            onChange={(event) => {
              // Typing never changes the choice.
              setNote(event.target.value);
              if (status?.tone === "error") setStatus(null);
            }}
          />
        ) : null}
        <div className="lens-decision-actions lens-decision-send-row">
          <Button
            type="button"
            variant="primary"
            size="sm"
            className="lens-decision-send"
            data-mode={mode}
            aria-label={sendLabel}
            title={sendLabel}
            disabled={busy || cannotSend}
            onClick={() => void go()}
          >
            {embedded && <Check aria-hidden="true" />}
            {embedded && mode === "approve" && target ? "Approve " + target.key.toUpperCase()
              : refs && mode === "approve" && target ? "Record decision" : sendLabel}
          </Button>
        </div>
        {embedded && !outcomeRecipient
          ? <p className="lens-decision-status lens-decision-hint">Record only · No linked recipient</p>
          : !embedded && hint ? <p className="lens-decision-status lens-decision-hint">{hint}</p> : null}
        <p
          className="lens-decision-status"
          data-tone={status?.tone}
          role={status?.tone === "error" ? "alert" : "status"}
        >
          {status?.sentTo ? (
            <>
              {"Sent to "}
              {status.sentTo.map((name) => (
                <span key={name} className="lens-decision-recipient" data-recipient={name}>
                  <Identicon seed={name} className="lens-decision-recipient-avatar" />@{name}
                </span>
              ))}{" "}
            </>
          ) : null}
          {status?.text ?? ""}
          {status?.notSent?.map((line) => (
            <span key={line} className="lens-decision-not-sent" data-not-sent="">
              {" "}{line}
            </span>
          ))}
          {status?.notification && <DecisionNotificationMark notification={status.notification} onRetried={setStatus} />}
        </p>
      </div>
      {thread ? <div className="lens-decision-thread">{refs && <h4>Discussion</h4>}{thread}</div> : null}
    </article>
  );
}
