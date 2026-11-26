import { useEffect, useState } from "react";
import type { InteractiveElementInstance } from "../interactive/interactiveElementRegistry";
import type { AskUserThreadEntry } from "./AskUserThread";
import { askUserDraftKey, useAskUserDraft } from "./askUserDrafts";
import { collectAnswers, initialQuestionDraft, questionValue, type AskUserAnswers, type AskUserSet } from "./askUserModel";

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

export type AskUserInstance = InteractiveElementInstance<AskUserElementPayload>;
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
