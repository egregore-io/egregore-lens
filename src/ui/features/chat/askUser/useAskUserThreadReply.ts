import { askUserDrafts, setAskUserThreadDraft, useAskUserDraft } from "./askUserDrafts";
import { askUserExpired, formatQuestionThreadMessage, questionValue, type AskUserQuestion, type AskUserSet } from "./askUserModel";
import { useAskUserPost } from "./useAskUserPost";

export function useAskUserThreadReply(
  draftKey: string, set: AskUserSet, question: AskUserQuestion,
  sendPrompt?: (text: string) => Promise<void>,
) {
  const { threads } = useAskUserDraft(draftKey);
  const text = questionValue(threads, question.id) ?? "";
  const { sending, failed, post } = useAskUserPost(JSON.stringify([draftKey, question.id]));
  const setText = (value: string) => setAskUserThreadDraft(draftKey, question.id, value);

  function submit(onSent?: () => void) {
    if (!sendPrompt || !text.trim() || askUserExpired(set)) return;
    const currentText = () => questionValue(askUserDrafts.get(draftKey)?.threads, question.id);
    if (currentText() !== text) return;
    void post(async () => {
      // Another editor can start the next reply, even with the same final wording.
      let edited = false;
      const unsubscribe = askUserDrafts.subscribe(() => { if (currentText() !== text) edited = true; });
      try {
        await sendPrompt(formatQuestionThreadMessage(set, question, text));
        if (!edited) setText("");
        onSent?.();
      } finally {
        unsubscribe();
      }
    });
  }
  return { text, setText, sending, failed, submit };
}
