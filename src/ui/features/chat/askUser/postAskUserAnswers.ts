import { setAskUserOutcome } from "./askUserDrafts";
import { askUserExpired, formatAnswersMessage, type AskUserAnswers, type AskUserSet } from "./askUserModel";

/** Mark a set answered only after its owning conversation accepted this exact post. */
export async function postAskUserAnswers(send: (text: string) => Promise<void>, key: string, set: AskUserSet, answers: AskUserAnswers) {
  if (askUserExpired(set)) throw new Error("This question set has expired.");
  await send(formatAnswersMessage(set, answers));
  setAskUserOutcome(key, { status: "accept", at: Date.now(), answers });
}
