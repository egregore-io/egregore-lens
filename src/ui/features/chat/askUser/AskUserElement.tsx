import { WorkWord } from "@/ui/design/motion/WorkWord";
import { Choices } from "@/ui/design/motion/Choices";
import { humanDisplayName } from "@/lib/humanLabels";
import "./ask-user.css";
import { QuestionReference } from "../../references/chips/QuestionReference";
import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { ChevronDown, Circle, CircleDot, MessageSquare, Shield, Square, SquareCheck } from "lucide-react";
import { Button, Identicon, Input } from "@/ui/design/primitives";
import { AuxActionCardPager } from "../composer/AuxActionCardFrame";
import { AskUserThread } from "./AskUserThread";
import { useAskUserState, type AskUserElementPayload, type AskUserInstance } from "./useAskUserState";
import { postAskUserAnswers } from "./postAskUserAnswers";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { useOfferOwnWords } from "../interactive/ownWords";
import { useAskUserPost } from "./useAskUserPost";
import type {
  InteractiveElementDescription,
  InteractiveElementRenderProps,
  InteractiveElementType,
} from "../interactive/interactiveElementRegistry";
import {
  answerText,
  questionValue,
  MAX_OTHER_CHARS,
  collectAnswers,
  type AskUserAnswers,
  type AskUserQuestion,
  type AskUserQuestionDraft,
} from "./askUserModel";
import {
  setAskUserOutcome,
  setAskUserQuestionDraft,
} from "./askUserDrafts";

export type { AskUserThreadEntry } from "./AskUserThread";
export { ASK_USER_ELEMENT_TYPE, useAskUserState, type AskUserElementPayload, type AskUserResolution, type AskUserPhase } from "./useAskUserState";

function questionCount(count: number): string {
  return `${count} question${count === 1 ? "" : "s"}`;
}

function AnswerChips({ set, answers, threads }: Pick<AskUserElementPayload, "set" | "threads"> & { answers: AskUserAnswers }) {
  return (
    <>
      {set.questions.map((question) => {
        const value = questionValue(answers, question.id);
        const count = questionValue(threads, question.id)?.length ?? 0;
        if (value === undefined) return null;
        return (
          <span key={question.id} className="lens-ask-chip" data-testid="ask-user-summary-chip">
            <span className="lens-ask-chip-key">{question.header}</span>
            <span aria-hidden="true">→</span>
            <span className="lens-ask-chip-value">{answerText(value)}</span>
            {count > 0 && (
              <span className="lens-ask-discussion-count" aria-label={`${count} comments`}>
                <MessageSquare aria-hidden="true" />{count}
              </span>
            )}
          </span>
        );
      })}
    </>
  );
}

function useAskUserDescription(instance: AskUserInstance): InteractiveElementDescription {
  const { set, agentName, threads } = instance.payload;
  const { key, phase, answers } = useAskUserState(instance);
  const total = set.questions.length;
  const answered = Object.keys(answers).length;
  const referenceLabel = humanDisplayName(set.setId, "Question", set.setId);
  return {
    title: phase === "accept" ? `${answered} answer${answered === 1 ? "" : "s"} sent` : `${questionCount(total)} from ${agentName}`,
    glyph: instance.payload.system ? <Shield className="lens-ask-avatar" aria-hidden="true" />
      : <Identicon seed={agentName} className="lens-ask-avatar" />,
    summary: <>
      <QuestionReference token={set.setId} written={referenceLabel} ownerKey={instance.ownerKey}>{referenceLabel}</QuestionReference>
      {phase === "pending" ? (
        <span>{`${answered} of ${total} answered`}</span>
      ) : phase === "accept" ? (
        <AnswerChips set={set} answers={answers} threads={threads} />
      ) : (
        <span>{phase === "decline" ? "Dismissed" : "Expired"}</span>
      )}</>,
    active: phase === "pending",
    defaultPinned: phase === "pending",
    canSend: phase === "pending",
    dismiss:
      phase === "pending"
        ? {
            label: "Dismiss questions",
            run: () => {
              setAskUserOutcome(key, { status: "decline", at: Date.now(), answers: {} });
            },
          }
        : null,
  };
}

function OptionIndicator({ multi, checked }: { multi: boolean; checked: boolean }) {
  const Icon = multi ? (checked ? SquareCheck : Square) : checked ? CircleDot : Circle;
  return <Icon aria-hidden="true" className="lens-ask-indicator" />;
}

function QuestionSection({
  question,
  draft,
  disabled,
  count,
  discussion,
  readOnly,
  answer,
  discussing,
  onToggleDiscussing,
  onChange,
}: {
  question: AskUserQuestion;
  draft: AskUserQuestionDraft;
  disabled: boolean;
  count: number;
  discussion: ReactNode;
  readOnly: boolean;
  answer: AskUserAnswers[string] | undefined;
  discussing: boolean;
  onToggleDiscussing(): void;
  onChange(next: AskUserQuestionDraft): void;
}) {
  const questionId = useId();
  const [expanded, setExpanded] = useState(true);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const otherRef = useRef<HTMLInputElement | null>(null);
  const otherChosen = draft.other !== null;
  const choices = question.options.length + 1;

  const isChecked = (choice: number) =>
    choice === question.options.length ? otherChosen : draft.selected.includes(question.options[choice]!.label);

  const choose = (choice: number, focusInput = true) => {
    if (disabled || readOnly) return;
    if (choice === question.options.length) {
      if (focusInput && !otherChosen) otherRef.current?.focus();
      onChange(
        question.multiSelect
          ? { ...draft, other: otherChosen ? null : "", skipped: false }
          : { selected: [], other: otherChosen ? draft.other : "", skipped: false },
      );
      return;
    }
    const label = question.options[choice]!.label;
    if (question.multiSelect) {
      const selected = draft.selected.includes(label)
        ? draft.selected.filter((entry) => entry !== label)
        : [...draft.selected, label];
      onChange({ ...draft, selected, skipped: false });
    } else {
      onChange({ selected: [label], other: null, skipped: false });
    }
  };

  const focusChoice = (choice: number) => optionRefs.current[(choice + choices) % choices]?.focus();
  const tabStop = (() => {
    for (let choice = 0; choice < choices; choice += 1) if (isChecked(choice)) return choice;
    return 0;
  })();

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (disabled || readOnly || event.nativeEvent.isComposing || event.ctrlKey || event.metaKey || event.altKey || event.target instanceof HTMLInputElement) return;
    const current = optionRefs.current.findIndex((node) => node === document.activeElement);
    if (current < 0) return;
    let next: number | null = null;
    if (event.key === "ArrowDown" || event.key === "ArrowRight") next = (current + 1) % choices;
    else if (event.key === "ArrowUp" || event.key === "ArrowLeft") next = (current - 1 + choices) % choices;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = choices - 1;
    else if (/^[1-9]$/.test(event.key) && Number(event.key) <= choices) next = Number(event.key) - 1;
    if (next === null) return;
    event.preventDefault();
    focusChoice(next);
    // Radio semantics: an arrow moves and selects on a single-choice
    // question (focus stays on the option); a number key picks, and on
    // Other… it opens the text field.
    const numberKey = /^[1-9]$/.test(event.key);
    if (numberKey) choose(next, true);
    else if (!question.multiSelect) choose(next, false);
  };

  return (
    <section className="lens-ask-question" data-testid="ask-user-question" data-skipped={draft.skipped ? "true" : "false"}>
      <div className="lens-ask-question-head">
        <button type="button" className="lens-ask-disclosure" aria-expanded={expanded}
          aria-label={`${expanded ? "Fold" : "Open"} ${question.header}`}
          onClick={() => setExpanded(!expanded)}>
          <ChevronDown aria-hidden="true" />
          <span className="lens-ask-header-chip">{question.header}</span>
          <span className="lens-ask-question-text" id={questionId}>{question.question}</span>
        </button>
        {!expanded && answer !== undefined ? <span className="lens-ask-chip">{answerText(answer)}</span> : null}
        {!readOnly ? (
          <Button
            variant="ghost"
            size="xs"
            className="lens-ask-skip"
            aria-pressed={draft.skipped}
            disabled={disabled}
            aria-label={`Skip ${question.header}`}
            onClick={() => onChange({ ...draft, skipped: !draft.skipped })}
          >
            {draft.skipped ? "Skipped" : "Skip"}
          </Button>
        ) : null}
        <Button size="xs" variant="ghost" aria-label={`Discuss ${question.header}${count ? `, ${count} comments` : ""}`}
          title="Discuss" aria-expanded={discussing && expanded}
          onClick={() => {
            if (!expanded) {
              setExpanded(true);
              if (!discussing) onToggleDiscussing();
            } else {
              onToggleDiscussing();
            }
          }}>
          <MessageSquare aria-hidden="true" />{count > 0 ? count : null}
        </Button>
      </div>
      {!expanded ? null : readOnly ? (
        <p className="lens-ask-readonly-answer">
          {answer === undefined ? <span className="lens-ask-muted">Not answered</span> : answerText(answer)}
        </p>
      ) : (
        <Choices
          role={question.multiSelect ? "group" : "radiogroup"}
          aria-labelledby={questionId}
          className="lens-ask-options"
          onKeyDown={onKeyDown}
        >
          {question.options.map((option, choice) => {
            const checked = isChecked(choice);
            return (
              <button
                key={option.label}
                ref={(node) => {
                  optionRefs.current[choice] = node;
                }}
                type="button"
                role={question.multiSelect ? "checkbox" : "radio"}
                disabled={disabled}
                aria-checked={checked}
                tabIndex={choice === tabStop ? 0 : -1}
                className="lens-ask-option"
                data-checked={checked ? "true" : "false"}
                onClick={() => choose(choice)}
              >
                <OptionIndicator multi={question.multiSelect} checked={checked} />
                <span className="lens-ask-option-text">
                  <span className="lens-ask-option-label">
                    {option.label}
                    {option.recommended ? <span className="lens-ask-badge">Recommended</span> : null}
                  </span>
                  {option.description ? <span className="lens-ask-option-description">{option.description}</span> : null}
                </span>
              </button>
            );
          })}
          <div className="lens-ask-other-choice">
            <button
              ref={(node) => { optionRefs.current[question.options.length] = node; }}
              type="button"
              role={question.multiSelect ? "checkbox" : "radio"}
              aria-label="Other…"
              title="Other…"
              disabled={disabled}
              aria-checked={otherChosen}
              tabIndex={tabStop === question.options.length ? 0 : -1}
              className="lens-ask-option"
              data-checked={otherChosen ? "true" : "false"}
              onClick={() => choose(question.options.length)}
            >
              <OptionIndicator multi={question.multiSelect} checked={otherChosen} />
            </button>
            <Input
              ref={otherRef}
              disabled={disabled}
              className="lens-ask-other"
              aria-label={`Other answer for ${question.header}`}
              placeholder="Other…"
              maxLength={MAX_OTHER_CHARS}
              value={draft.other ?? ""}
              onChange={(event) => onChange({
                selected: question.multiSelect ? draft.selected : [],
                other: event.target.value,
                skipped: false,
              })}
            />
          </div>
        </Choices>
      )}
      {discussing && expanded ? discussion : null}
    </section>
  );
}

function AskUserBody({ instance }: InteractiveElementRenderProps<AskUserElementPayload>) {
  const { set, threads, agentName } = instance.payload;
  const { key, phase, drafts, answers } = useAskUserState(instance);
  const { sending, failed, post } = useAskUserPost(key);
  const readOnly = phase !== "pending";
  const sendPrompt = readOnly ? undefined : instance.host.sendPrompt;
  const answered = Object.keys(answers).length;
  const paged = !readOnly && set.questions.length > 1;
  const maxPage = Math.max(0, set.questions.length - 1);
  const [pageState, setPageState] = useState<{ key: string; index: number }>(() => ({ key, index: 0 }));
  const [openDiscussions, setOpenDiscussions] = useState<Record<string, boolean>>({});
  const rootRef = useRef<HTMLDivElement | null>(null);
  const pendingPagerFocusRef = useRef<"prev" | "next" | null>(null);
  const pendingQuestionFocusRef = useRef(false);

  const pageIndex =
    pageState.key === key ? Math.max(0, Math.min(pageState.index, maxPage)) : 0;
  const isFirstPage = pageIndex === 0;
  const isLastPage = pageIndex >= maxPage;

  const goToPage = (nextIndex: number) => {
    setPageState({
      key,
      index: Math.max(0, Math.min(nextIndex, maxPage)),
    });
  };

  useLayoutEffect(() => {
    if (!pendingQuestionFocusRef.current) return;
    pendingQuestionFocusRef.current = false;
    const focusable = rootRef.current?.querySelector<HTMLElement>(
      '[role="radio"][tabindex="0"]:not(:disabled), [role="checkbox"][tabindex="0"]:not(:disabled), .lens-ask-other:not(:disabled)',
    );
    focusable?.focus();
  }, [key, pageIndex]);

  const visibleQuestions = paged ? [set.questions[pageIndex]!] : set.questions;

  function send() {
    if (!sendPrompt || !answered) return;
    void post(() => postAskUserAnswers(sendPrompt, key, set, answers));
  }
  // On the phone the message box takes one's own words, and its round key sends what is chosen.
  const phone = usePhoneLayout();
  const inBox = useOfferOwnWords(key, phone && sendPrompt ? {
    ready: answered > 0,
    sending,
    label: openPage(answers) < 0 ? "Send answers" : "Next question",
    async answer(text) {
      const question = set.questions[pageIndex]!;
      const next = { ...drafts[question.id]!, other: text, skipped: false, ...(question.multiSelect ? {} : { selected: [] }) };
      setAskUserQuestionDraft(key, question.id, next);
      return go(collectAnswers(set, { ...drafts, [question.id]: next }));
    },
    send() { void go(answers); },
  } : null);
  /** The next question without an answer, or -1. One that was skipped wants none. */
  function openPage(given: AskUserAnswers) {
    return set.questions.findIndex((question, page) => page !== pageIndex && !drafts[question.id]!.skipped && questionValue(given, question.id) === undefined);
  }
  async function go(given: AskUserAnswers): Promise<boolean> {
    if (!sendPrompt) return false;
    const next = openPage(given);
    if (next >= 0) {
      goToPage(next);
      return true;
    }
    return post(() => postAskUserAnswers(sendPrompt, key, set, given));
  }
  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (!sendPrompt || sending || event.key !== "Enter" || event.defaultPrevented || event.nativeEvent.isComposing ||
        event.altKey || event.metaKey || event.ctrlKey || event.shiftKey || event.repeat) return;
    const target = event.target as HTMLElement;
    if (!target.closest('[role="radio"], [role="checkbox"], .lens-ask-other')) return;
    event.preventDefault();
    if (paged && !isLastPage) {
      pendingQuestionFocusRef.current = true;
      goToPage(pageIndex + 1);
      return;
    }
    send();
  }

  return (
    <div
      ref={rootRef}
      className="lens-ask"
      data-phase={phase}
      data-paged={paged ? "true" : "false"}
      data-in-box={inBox ? "" : undefined}
      data-testid="ask-user-element"
      onKeyDown={onKeyDown}
    >
      {visibleQuestions.map((question) => {
        const discussionKey = `${key}\u0000${question.id}`;
        return (
          <QuestionSection
            key={question.id}
            question={question}
            draft={drafts[question.id]!}
            disabled={!sendPrompt || sending}
            count={questionValue(threads, question.id)?.length ?? 0}
            discussing={Boolean(openDiscussions[discussionKey])}
            onToggleDiscussing={() =>
              setOpenDiscussions((prev) => ({
                ...prev,
                [discussionKey]: !prev[discussionKey],
              }))
            }
            discussion={
              <AskUserThread
                set={set}
                question={question}
                agentName={agentName}
                draftKey={key}
                entries={questionValue(threads, question.id) ?? []}
                sendPrompt={sending ? undefined : sendPrompt}
              />
            }
            readOnly={readOnly}
            answer={questionValue(answers, question.id)}
            onChange={(next) => setAskUserQuestionDraft(key, question.id, next)}
          />
        );
      })}
      {!sendPrompt && !paged ? null : (
        <div className="lens-ask-footer">
          {sendPrompt ? (
            <span className="lens-ask-hints" aria-hidden="true">
              <kbd>1–4</kbd> choose · <kbd>Enter</kbd> {paged && !isLastPage ? "next" : "send"} · <kbd>Esc</kbd> collapse
            </span>
          ) : null}
          {failed ? (
            <span className="lens-ask-error" role="status">
              Could not send answers. Try again.
            </span>
          ) : null}
          <div className="lens-ask-footer-actions">
            {paged ? (
              <AuxActionCardPager
                variant="labeled"
                format="of"
                index={pageIndex}
                count={set.questions.length}
                onPrev={isFirstPage || sending ? undefined : () => goToPage(pageIndex - 1)}
                onNext={isLastPage || sending ? undefined : () => goToPage(pageIndex + 1)}
                prevLabel="Back"
                nextLabel="Next"
                prevTitle="Previous question"
                nextTitle="Next question"
                countAriaLabel={`Question ${pageIndex + 1} of ${set.questions.length}`}
                pendingFocusRef={pendingPagerFocusRef}
                className="lens-ask-pager"
                nextButtonClassName={sendPrompt && !isLastPage ? "lens-ask-next-primary" : undefined}
              />
            ) : null}
            {sendPrompt ? (
              <Button
                variant={paged && !isLastPage ? "ghost" : "primary"}
                size="sm"
                disabled={answered === 0 || sending}
                onClick={send}
              >
                <WorkWord busy={sending} failed={failed} words={["Send answers", "Sending…", "Sent"]} />
              </Button>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}

export const askUserElementType: InteractiveElementType<AskUserElementPayload> = {
  Render: AskUserBody,
  useDescription: useAskUserDescription,
};
