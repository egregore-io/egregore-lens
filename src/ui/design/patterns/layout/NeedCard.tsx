import { lightsEdge } from "@/ui/design/motion/edge";
import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode, type RefObject } from "react";
import { ArrowRight, Check, ChevronDown, ChevronRight, Ellipsis, MessageSquare, RefreshCw, TriangleAlert } from "lucide-react";
import { Button, IconButton, Input } from "@/ui/design/primitives";
import { PhoneSheet } from "@/ui/design/primitives/PhoneSheet";
import { PhoneRow } from "@/ui/design/patterns/phone";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { usePhonePreview } from "@/lib/phoneHistory";
import "./needCard.css";

/** One way to answer. A press gives this answer at once. */
export type NeedAnswer = {
  key: string;
  label: ReactNode;
  /** What this answer means. */
  means?: ReactNode;
  /** Set on the answer the one who asks would take, as they say it: "Scout’s pick". */
  pick?: string;
  disabled?: boolean;
  choose(): void;
};

/** What stands instead of the answers once one was given. */
export type NeedResult = {
  text: string;
  /** Still on its way: nothing is called done. */
  saving?: boolean;
  /** Something after it went wrong. It stays until the person has seen it. */
  trouble?: { text: string; retry?(): void; retryLabel?: string; dismiss?(): void };
  /** Only when it can really be taken back. */
  undo?(): void;
};

export type NeedStatus = { tone: "info" | "done" | "error"; text: string };

export type NeedCardProps = {
  /** The card's name for somebody who does not see it. */
  label?: string;
  face: ReactNode;
  /** Who asks. Absent: nobody does, it is about a thing. */
  who?: string | null;
  since: string;
  /** Its number, "D-4". */
  number?: string;
  /** Where it belongs, when the page does not say so already. */
  place?: string;
  openChat?(): void;
  /** Quiet keys at the end of the first line. */
  tools?: ReactNode;
  question: string;
  why?: ReactNode;
  /** Said in place of a reason when there is none. */
  withoutWhy?: string;
  /** What it is about: chips that open it. */
  about?: ReactNode;
  /** More to read before one answers. */
  children?: ReactNode;
  answers?: readonly NeedAnswer[];
  /** Answers that need more than one press. */
  actions?: ReactNode;
  /** Asks the one who asked. `main`: there is nothing better to do yet. */
  ask?: { text: string; main?: boolean; send(): Promise<unknown> } | null;
  /** The field for own words. True once they arrived; only then is the field emptied. */
  own?: { label: string; placeholder: string; disabled?: boolean; send(words: string): Promise<boolean> } | null;
  /** Quiet keys between the answers and the field. */
  foot?: ReactNode;
  status?: NeedStatus | null;
  result?: NeedResult | null;
  /** What belongs to it: a discussion. */
  below?: ReactNode;
  open?: boolean;
  /** Makes it a line that opens in place. Absent: it is always open. */
  toggle?(): void;
  /** For a small place: who, the question and the nearest answers. Whatever needs more room calls `more`. */
  brief?: { more(): void };
};

const BRIEF_ANSWERS = 2;

/**
 * One thing that waits for the person: who asks and since when, the question,
 * why, what it is about, the answers with what each means, and a field for own
 * words. As a line it says who, what and why, and opens in place.
 */
export function NeedCard({
  label, face, who, since, number, place, openChat, tools, question, why, withoutWhy, about, children, answers = [], actions, ask, own,
  foot, status, result, below, open = true, toggle, brief,
}: NeedCardProps) {
  const phone = usePhoneLayout();
  const title = useId();
  const card = useRef<HTMLElement>(null);
  const undo = useRef<HTMLButtonElement>(null);
  const [words, setWords] = useState("");
  const [busy, setBusy] = useState(false);
  const running = useRef(false);

  // What was pressed is gone after an answer, and after it was taken back. The focus stays on the card.
  const answered = !!result;
  const undoable = !!result?.undo;
  const before = useRef({ answered, undoable });
  useEffect(() => {
    const last = before.current;
    before.current = { answered, undoable };
    if (document.activeElement !== document.body) return;
    if (undoable && !last.undoable) undo.current?.focus({ preventScroll: true });
    else if (!answered && last.answered) card.current?.focus({ preventScroll: true });
  }, [answered, undoable]);

  const wasAnswered = useRef(answered);
  useLayoutEffect(() => {
    if (answered && !wasAnswered.current) lightsEdge(card.current);
    wasAnswered.current = answered;
  }, [answered]);

  const during = async (work: () => Promise<unknown>) => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    try {
      await work();
    } finally {
      running.current = false;
      setBusy(false);
    }
  };
  const say = (event: FormEvent) => {
    event.preventDefault();
    const said = words.trim();
    if (!said || !own || own.disabled) return;
    void during(async () => {
      if (await own.send(said)) setWords(now => now.trim() === said ? "" : now);
    });
  };
  const askKey = ask && <Button variant={ask.main ? "primary" : "ghost"} size="sm" className="lens-need-ask" data-main={ask.main || undefined}
    disabled={busy} onClick={() => void during(ask.send)}>{!ask.main && <RefreshCw aria-hidden="true" />}{ask.text}</Button>;

  // The asker's own pick comes first when there is no room for all answers.
  const near = brief ? [...answers].sort((a, b) => Number(!!b.pick) - Number(!!a.pick)).slice(0, BRIEF_ANSWERS) : answers;
  const hasMore = near.length < answers.length || (!answers.length && !actions);

  return <article ref={card} tabIndex={-1} className="lens-need" data-open={open} data-brief={brief ? "" : undefined} data-folds={!!toggle || undefined}
    aria-label={label} aria-labelledby={label ? undefined : title}
    onKeyDown={event => {
      if (!toggle || !open || event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      toggle();
      event.currentTarget.querySelector<HTMLElement>("h3 > button")?.focus();
    }}>
    <div className="lens-need-by">
      <span className="lens-need-face" aria-hidden="true">{face}</span>
      <span className="lens-need-who">{phone ? <span>{[who, place, since.replace(/^at /, "")].filter(Boolean).join(", ")}</span>
        : <>{who && <b>{who}</b>}<span>{[since, number, place].filter(Boolean).join(" · ")}</span></>}</span>
      {brief && why && <span className="lens-need-hint">{why}</span>}
      {open && !brief && tools}
      {phone && open && !brief && (number || openChat) && <PhoneNeedMore question={question} number={number} who={who} openChat={openChat} />}
      {!phone && open && !brief && openChat && <Button variant="ghost" size="sm" className="lens-need-chat" title={who ? `Open the chat with ${who}` : undefined}
        aria-label={who ? `Open chat with ${who}` : undefined} onClick={openChat}>
        <span>Open chat</span><ChevronRight aria-hidden="true" />
      </Button>}
    </div>
    <h3 id={title} title={brief ? question : undefined}>{toggle ? <button type="button" aria-expanded={open} aria-label={label} onClick={toggle}>
      <span>{question}</span><ChevronDown aria-hidden="true" />
    </button> : question}</h3>
    {brief ? null : why ? <div className="lens-need-why">{why}</div> : withoutWhy ? <p className="lens-need-why" data-missing="">{withoutWhy}</p> : null}
    {open && <>
      {about && !brief && <div className="lens-need-about">{about}</div>}
      {children && !brief && <div className="lens-need-more">{children}</div>}
      {result ? <Result result={result} undo={undo} /> : <>
        {near.length > 0 && <div className="lens-need-answers" role="group" aria-label="Answers">
          {near.map(({ key, label: text, means, pick, disabled, choose }) => <button key={key} type="button" data-pick={pick ? "" : undefined}
            disabled={disabled || busy} onClick={choose} title={brief && typeof text === "string" ? text : undefined}>
            <b>{text}</b>{!brief && pick && <em>{pick}</em>}{!brief && means && <span>{means}</span>}
          </button>)}
        </div>}
        {(actions || (ask?.main && askKey && !brief)) && <div className="lens-need-actions">{actions}{!brief && ask?.main && askKey}</div>}
        {brief && hasMore && <div className="lens-need-actions"><Button variant="outline" size="sm" onClick={brief.more} title={answers.length ? "See all answers" : undefined}>
          {answers.length ? `All ${answers.length}` : own ? "Answer" : "Open"}
        </Button></div>}
        {((ask && !ask.main && !brief) || foot) && <div className="lens-need-foot" onClick={brief?.more}>{!ask?.main && !brief && askKey}{foot}</div>}
        {own && !brief && <form className="lens-need-own" onSubmit={say}>
          <Input aria-label={own.label} placeholder={own.placeholder} autoComplete="off" maxLength={4000} value={words}
            disabled={own.disabled} readOnly={busy} onChange={event => setWords(event.target.value)} />
          <IconButton type="submit" variant="ghost" size="icon-sm" aria-label="Send" title="Send" disabled={busy || own.disabled || !words.trim()}>
            <ArrowRight aria-hidden="true" />
          </IconButton>
        </form>}
      </>}
      {result && foot && <div className="lens-need-foot" onClick={brief?.more}>{foot}</div>}
      {status && <p className="lens-need-status" data-tone={status.tone} role={status.tone === "error" ? "alert" : "status"}>{status.text}</p>}
      {!brief && below}
    </>}
    {!open && result && <Result result={result} undo={undo} />}
  </article>;
}

/** What else there is about a card, behind its three dots. */
function PhoneNeedMore({ question, number, who, openChat }: Pick<NeedCardProps, "question" | "number" | "who" | "openChat">) {
  const [from, setFrom] = useState<Element | null>(null);
  const close = () => setFrom(null);
  usePhonePreview(from !== null, close);
  return <>
    <IconButton variant="ghost" size="icon-sm" className="lens-need-dots" aria-label={`More about ${question}`} aria-haspopup="dialog" onClick={event => setFrom(event.currentTarget)}>
      <Ellipsis aria-hidden="true" />
    </IconButton>
    {from && <PhoneSheet label={number ?? question} from={from} onClose={close}>
      <div className="lens-phone-page">
        {number && <p className="lens-phone-none">{question}</p>}
        {openChat && <PhoneRow lead={<MessageSquare aria-hidden="true" />} title={who ? `Open the chat with ${who}` : "Open the chat"} onPress={() => { close(); openChat(); }} />}
      </div>
    </PhoneSheet>}
  </>;
}

function Result({ result, undo }: { result: NeedResult; undo: RefObject<HTMLButtonElement> }) {
  const { text, saving, trouble } = result;
  return <div className="lens-need-result" data-trouble={trouble ? "" : undefined}>
    {trouble ? <TriangleAlert aria-hidden="true" /> : !saving && <Check aria-hidden="true" />}
    <span role={trouble ? "alert" : "status"}>{text}{trouble && <small>{trouble.text}</small>}</span>
    {trouble?.retry && <Button variant="ghost" size="sm" onClick={trouble.retry}>{trouble.retryLabel ?? "Try again"}</Button>}
    {result.undo && <Button ref={undo} variant="ghost" size="sm" onClick={result.undo}>Undo</Button>}
    {trouble?.dismiss && <Button variant="ghost" size="sm" onClick={trouble.dismiss}>Close</Button>}
  </div>;
}
