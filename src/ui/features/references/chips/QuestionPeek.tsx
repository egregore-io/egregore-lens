import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { ArrowUp, Check, CircleHelp, MessageSquare } from "lucide-react";
import { Identicon } from "@/ui/design/primitives";
import { askUserElementType, useAskUserState } from "../../chat/askUser/AskUserElement";
import { answerText, MAX_OTHER_CHARS, MAX_REPLY_CHARS, questionValue } from "../../chat/askUser/askUserModel";
import { setAskUserQuestionDraft } from "../../chat/askUser/askUserDrafts";
import { postAskUserAnswers } from "../../chat/askUser/postAskUserAnswers";
import { useAskUserThreadReply } from "../../chat/askUser/useAskUserThreadReply";
import { useAskUserPost } from "../../chat/askUser/useAskUserPost";
import { useInteractiveElements } from "../../chat/interactive/InteractiveElementFrame";
import { useInteractiveSender } from "../../chat/interactive/useInteractiveSender";
import { useBoundedLocalRecord } from "../../chat/interactive/boundedLocalRecords";
import { interactiveElementKey } from "../../chat/interactive/interactiveElementPins";
import { interactiveElementPreferences } from "../../chat/interactive/interactiveElementPreferences";
import { useDiscardPeekReply, usePeekDiscussion, type PeekTarget, type PeekActions } from "./ReferencePeek";
import { isAsk, type AskInstance } from "./QuestionReference";
import { PeekFoot, PeekHeaderTools } from "./PeekFoot";
import { PeekShell, revealInPeek } from "./PeekShell";
import "./decisionPeekOptions.css";
import "./question-peek.css";

type Props = {
  target: Extract<PeekTarget, { kind: "question" }>;
  actions: PeekActions;
  expanded: boolean;
  onExpand(): void;
  onClose?(): void;
};

export function QuestionPeek({ target, ...foot }: Props) {
  const context = useInteractiveElements();
  const instance = context?.byId.get(target.setId);
  if (!instance || instance.ownerKey !== target.ownerKey || !isAsk(instance)) return <p className="lens-peek-note">Question unavailable here</p>;
  return <OwnedQuestionPeek key={interactiveElementKey(instance.ownerKey, instance.id)} instance={instance} questionId={target.questionId} {...foot} />;
}

function OwnedQuestionPeek({ instance, questionId, ...foot }: Omit<Props, "target"> & { instance: AskInstance; questionId?: string }) {
  const { agentName, set, threads } = instance.payload;
  const { key, phase, expired, answers, drafts } = useAskUserState(instance);
  const context = useInteractiveElements()!;
  const [visit] = useState(() => Symbol());
  const { borrow } = context;
  useLayoutEffect(() => borrow(instance.id, visit), [borrow, instance.id, visit]);

  const prefs = useBoundedLocalRecord(interactiveElementPreferences, interactiveElementKey(instance.ownerKey, instance.id));
  const sterile = (prefs?.mode ?? instance.mode ?? set.mode) === "sterile";
  const sender = !expired && !sterile && !prefs?.dismissed && (phase === "pending" || phase === "accept") &&
    context.borrowed?.visit === visit ? instance.host.sendPrompt : undefined;
  const sendAnswerPrompt = useInteractiveSender(phase === "pending" ? sender : undefined);
  const sendDiscussion = useInteractiveSender(sender);
  const { discussionOpen, setDiscussionOpen } = usePeekDiscussion();
  const { sending, failed, post } = useAskUserPost(key);
  const input = useRef<HTMLInputElement>(null);
  const discussion = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (discussionOpen) revealInPeek(discussion.current);
  }, [discussionOpen]);
  const [sent, setSent] = useState(false);
  useEffect(() => {
    if (!sent) return;
    const timeout = setTimeout(() => setSent(false), 4000);
    return () => clearTimeout(timeout);
  }, [sent]);
  const [activeId, setActiveId] = useState(questionId ?? set.questions[0].id);
  const question = set.questions.find(q => q.id === activeId) ?? set.questions[0];
  const entries = questionValue(threads, question.id) ?? [];
  const complex = set.questions.length > 1 || question.multiSelect;
  const pending = phase === "pending";
  const freeAnswer = pending && !complex;
  const draft = drafts[question.id]!;
  const reply = useAskUserThreadReply(key, set, question, sender ? sendDiscussion : undefined);
  const text = freeAnswer ? draft.other ?? "" : reply.text;
  useDiscardPeekReply(() => {
    if (!sender || sending || !text) return;
    if (freeAnswer) setAskUserQuestionDraft(key, question.id, { ...draft, other: null });
    else reply.discard();
  });
  const stateLabel = pending ? "Open" : phase === "accept" ? "Answered" : phase === "decline" ? "Dismissed" : "Expired";
  const Icon = phase === "accept" ? Check : CircleHelp;

  function sendAnswer(value: string) {
    if (!sender || !pending || !value.trim() || complex) return;
    const accepted = { [question.id]: value.trim() };
    void post(async () => {
      await postAskUserAnswers(sendAnswerPrompt, key, set, accepted);
      setSent(true);
    });
  }
  function submit(event: FormEvent) {
    event.preventDefault();
    if (sending) return;
    if (freeAnswer) sendAnswer(text);
    else reply.submit(() => setSent(true));
  }
  const discussionLabel = "Discussion about " + question.header;
  return <PeekShell head={
    <header className="lens-peek-v2-header">
      <div className="lens-peek-v2-bar">
        <Icon aria-hidden="true" size={16} />
        {set.questions.length > 1 && !questionId ? "Questions" : "Question"}
        {(questionId || set.questions.length === 1) && <span className="lens-peek-scope">{questionId ?? question.id}</span>}
        <PeekHeaderTools {...foot} />
      </div>
      <div className="lens-peek-title">
        {set.questions.length > 1 && !questionId ? `${set.questions.length} questions` : question.question}
      </div>
      <div className="lens-peek-meta lens-question-by">
        <Identicon seed={agentName} />{agentName}
        {entries.length > 0 && <span>· {entries.length} {entries.length === 1 ? "reply" : "replies"}</span>}
        {!pending && <span className="lens-peek-state">{stateLabel}</span>}
      </div>
    </header>
  } foot={
    <PeekFoot {...foot} hideExpand controls={<>
      {sender && (freeAnswer || discussionOpen) && <form className="lens-question-reply" onSubmit={submit}>
        <input ref={input} aria-label={freeAnswer ? "Answer " + question.header : "Reply about " + question.header}
          placeholder={freeAnswer ? "Other answer…" : "Reply or ask"} disabled={sending} maxLength={freeAnswer ? MAX_OTHER_CHARS : MAX_REPLY_CHARS} value={text}
          onChange={event => {
            if (freeAnswer) setAskUserQuestionDraft(key, question.id, {...draft, other:event.target.value,skipped:false});
            else reply.setText(event.target.value);
            setSent(false);
          }} />
        <button type="submit" aria-label="Send" disabled={!text.trim() || sending || (!freeAnswer && reply.sending)}><ArrowUp aria-hidden="true" /></button>
      </form>}
      <button type="button" className="lens-peek-discuss" data-peek-discuss
      aria-label={discussionLabel} aria-expanded={discussionOpen}
      onClick={() => { setDiscussionOpen(!discussionOpen); if (!discussionOpen) requestAnimationFrame(() => input.current?.focus({preventScroll:true})); }}>
      <MessageSquare aria-hidden="true" />
      </button>
    </>} />
  }>
    {pending && complex ? <div className="lens-question-complex">
      <askUserElementType.Render instance={{...instance,host:{ownerLabel:instance.host.ownerLabel,sendPrompt: sender ? sendAnswerPrompt : undefined}}} placement="inline" />
    </div> : pending ? <div className="lens-question-options lens-peek-options">
      {question.options.map((option, index) => <button className="lens-peek-option" type="button" key={option.label} data-peek-initial disabled={!sender || sending}
        title={option.description ?? undefined} onClick={() => sendAnswer(option.label)}>
        <span className="lens-peek-option-key" aria-hidden="true">{index < 26 ? String.fromCharCode(65 + index) : index + 1}</span>
        <span>{option.label}</span>
      </button>)}
    </div> : phase === "accept" ? <div className="lens-question-answer">{set.questions.map(q => {
      const value = questionValue(answers, q.id);
      return value === undefined ? null : <p key={q.id}>{complex && <b>{q.header} · </b>}{answerText(value)}</p>;
    })}</div> : null}
    {sent && <span role="status" className="lens-question-sent"><Check aria-hidden="true" />Sent</span>}
    {(failed || (!freeAnswer && reply.failed)) && <p role="alert" className="lens-peek-note">Could not send. Try again.</p>}
    {discussionOpen && <div ref={discussion} className="lens-question-disc" role="region" aria-label={discussionLabel}>
      {set.questions.length > 1 && <select aria-label="Question discussion" value={question.id} onChange={e => setActiveId(e.target.value)}>
        {set.questions.map(q => <option key={q.id} value={q.id}>{q.header}</option>)}
      </select>}
      {entries.slice(foot.expanded ? 0 : -2).map(entry => <div className="lens-question-comment" key={entry.rowKey}>
        <Identicon seed={entry.mine ? "You" : agentName} /><div><small>{entry.mine ? "You" : agentName}</small><p>{entry.text}</p></div>
      </div>)}
      {!entries.length && !sender && <span>No discussion yet</span>}
    </div>}
  </PeekShell>;
}
