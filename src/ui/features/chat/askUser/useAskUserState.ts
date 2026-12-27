import { useEffect, useState } from "react";
import type { InteractiveElementInstance } from "../interactive/interactiveElementRegistry";
import type { AskUserThreadEntry } from "./AskUserThread";
import { askUserDraftKey, useAskUserDraft } from "./askUserDrafts";
import { askUserExpired, collectAnswers, initialQuestionDraft, questionValue, type AskUserAnswers, type AskUserSet } from "./askUserModel";

export const ASK_USER_ELEMENT_TYPE = "lens.ask_user";

export type AskUserResolution = {
  status: "accept" | "decline";
  answers: AskUserAnswers;
  at: number;
};

export type AskUserElementPayload = {
  set: AskUserSet;
  agentName: string;
  system?: boolean;
  threads?: Record<string, AskUserThreadEntry[]>;
  /** Read back from the transcript (the answers or declined message). */
  resolution: AskUserResolution | null;
};

export type AskUserInstance = InteractiveElementInstance<AskUserElementPayload>;
export type AskUserPhase = "pending" | "accept" | "decline" | "cancel";

function useExpired(set: AskUserSet): boolean {
  const [tick, setTick] = useState(0);
  const deadline = set.expiresAt;
  const expired = askUserExpired(set);
  useEffect(() => {
    if (deadline === null || expired) return;
    const delay = Math.min(Math.max(0, deadline - Date.now()), 2_147_483_647);
    const timer = setTimeout(() => setTick(previous => previous + 1), delay);
    return () => clearTimeout(timer);
  }, [deadline, expired, tick]);
  return expired;
}

/** One place that decides the set's phase and the user's current answers. */
export function useAskUserState(instance: AskUserInstance) {
  const { set, resolution } = instance.payload;
  const key = askUserDraftKey(instance.ownerKey, set.setId);
  const record = useAskUserDraft(key);
  const expired = useExpired(set);
  const settled = resolution ?? record.outcome;
  const phase: AskUserPhase = settled
    ? settled.status
    : expired
      ? "cancel"
      : "pending";
  const drafts = Object.fromEntries(set.questions.map((question) => [
    question.id, questionValue(record.questions, question.id) ?? initialQuestionDraft(),
  ]));
  const answers = phase === "pending" ? collectAnswers(set, drafts) : (settled?.answers ?? {});
  return { key, phase, expired, drafts, answers };
}
