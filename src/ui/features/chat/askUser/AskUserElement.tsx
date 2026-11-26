import "./ask-user.css";
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { ChevronDown, Circle, CircleDot, MessageSquare, Square, SquareCheck } from "lucide-react";
import { Button, Identicon, Input } from "@/ui/design/primitives";
import { AskUserThread, type AskUserThreadEntry } from "./AskUserThread";
import { useAskUserPost } from "./useAskUserPost";
import type {
  InteractiveElementDescription,
  InteractiveElementInstance,
  InteractiveElementRenderProps,
  InteractiveElementType,
} from "../interactive/interactiveElementRegistry";
import {
  answerText,
  collectAnswers,
  formatAnswersMessage,
  questionValue,
  initialQuestionDraft,
  MAX_OTHER_CHARS,
  type AskUserAnswers,
  type AskUserQuestion,
  type AskUserQuestionDraft,
  type AskUserSet,
} from "./askUserModel";
import {
  askUserDraftKey,
  setAskUserOutcome,
  setAskUserQuestionDraft,
  useAskUserDraft,
} from "./askUserDrafts";

export type { AskUserThreadEntry } from "./AskUserThread";
export const ASK_USER_ELEMENT_TYPE = "lens.ask_user";

export type AskUserResolution = {
  status: "accept" | "decline";
  answers: AskUserAnswers;
  at: number;
};

export type AskUserElementPayload = {
  set: AskUserSet;
  agentName: string;
  threads?: Record<string, AskUserThreadEntry[]>;
  /** Read back from the transcript (the answers or declined message). */
  resolution: AskUserResolution | null;
};

type AskUserInstance = InteractiveElementInstance<AskUserElementPayload>;
export type AskUserPhase = "pending" | "accept" | "decline" | "cancel";

function useNow(deadline: number | null): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (deadline === null || now >= deadline) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.min(deadline - now + 25, 2_147_483_647));
    return () => clearTimeout(timer);
  }, [deadline, now]);
  return now;
}

/** One place that decides the set's phase and the user's current answers. */
export function useAskUserState(instance: AskUserInstance) {
  const { set, resolution } = instance.payload;
  const key = askUserDraftKey(instance.ownerKey, set.setId);
  const record = useAskUserDraft(key);
  const now = useNow(set.expiresAt);
  const settled = resolution ?? record.outcome;
  const phase: AskUserPhase = settled
    ? settled.status
    : set.expiresAt !== null && now >= set.expiresAt
      ? "cancel"
      : "pending";
  const drafts = Object.fromEntries(set.questions.map((question) => [
    question.id, questionValue(record.questions, question.id) ?? initialQuestionDraft(),
  ]));
  const answers = phase === "pending" ? collectAnswers(set, drafts) : (settled?.answers ?? {});
  return { key, phase, drafts, answers };
}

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
  return {
    title: phase === "accept" ? `${answered} answer${answered === 1 ? "" : "s"} sent` : `${questionCount(total)} from ${agentName}`,
    glyph: <Identicon seed={agentName} className="lens-ask-avatar" />,
    summary:
      phase === "pending" ? (
        <span>{`${answered} of ${total} answered`}</span>
      ) : phase === "accept" ? (
        <AnswerChips set={set} answers={answers} threads={threads} />
      ) : (
        <span>{phase === "decline" ? "Dismissed" : "Expired"}</span>
      ),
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
  onChange,
}: {
  question: AskUserQuestion;
  draft: AskUserQuestionDraft;
  disabled: boolean;
  count: number;
  discussion: ReactNode;
  readOnly: boolean;
  answer: AskUserAnswers[string] | undefined;
  onChange(next: AskUserQuestionDraft): void;
}) {
  const questionId = useId();
  const [expanded, setExpanded] = useState(true);
  const [discussing, setDiscussing] = useState(false);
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
          onClick={() => { setDiscussing(!(discussing && expanded)); setExpanded(true); }}>
          <MessageSquare aria-hidden="true" />{count > 0 ? count : null}
        </Button>
      </div>
      {!expanded ? null : readOnly ? (
        <p className="lens-ask-readonly-answer">
          {answer === undefined ? <span className="lens-ask-muted">Not answered</span> : answerText(answer)}
        </p>
      ) : (
        <div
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
        </div>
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

  function send() {
    if (!sendPrompt || !answered) return;
    void post(async () => {
      await sendPrompt(formatAnswersMessage(set, answers));
      setAskUserOutcome(key, { status: "accept", at: Date.now(), answers });
    });
  }
  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== "Enter" || event.defaultPrevented || event.nativeEvent.isComposing ||
        event.altKey || event.metaKey || event.ctrlKey || event.shiftKey || event.repeat) return;
    const target = event.target as HTMLElement;
    if (!target.closest('[role="radio"], [role="checkbox"], .lens-ask-other')) return;
    event.preventDefault();
    send();
  }

  return (
    <div className="lens-ask" data-phase={phase} data-testid="ask-user-element" onKeyDown={onKeyDown}>
      {set.questions.map((question) => (
        <QuestionSection
          key={question.id}
          question={question}
          draft={drafts[question.id]!}
          disabled={!sendPrompt || sending}
          count={questionValue(threads, question.id)?.length ?? 0}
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
      ))}
      {!sendPrompt ? null : (
        <div className="lens-ask-footer">
          <span className="lens-ask-hints" aria-hidden="true">
            <kbd>1–4</kbd> choose · <kbd>Enter</kbd> send · <kbd>Esc</kbd> collapse
          </span>
          {failed ? (
            <span className="lens-ask-error" role="status">
              Could not send answers. Try again.
            </span>
          ) : null}
          <Button
            variant="primary"
            size="sm"
            disabled={answered === 0 || sending}
            onClick={send}
          >
            {sending ? "Sending…" : "Send answers"}
          </Button>
        </div>
      )}
    </div>
  );
}

export const askUserElementType: InteractiveElementType<AskUserElementPayload> = {
  Render: AskUserBody,
  useDescription: useAskUserDescription,
};
