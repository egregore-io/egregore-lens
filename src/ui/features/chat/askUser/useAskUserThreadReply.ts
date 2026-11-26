import { askUserDrafts, setAskUserThreadDraft, useAskUserDraft } from "./askUserDrafts";
import { askUserExpired, formatQuestionThreadMessage, questionValue, type AskUserQuestion, type AskUserSet } from "./askUserModel";
import { useAskUserPost } from "./useAskUserPost";

// A pending reply still belongs to the receipt until either editor changes the draft.
const untouchedSubmissions = new Set<string>();

export function useAskUserThreadReply(
  draftKey: string, set: AskUserSet, question: AskUserQuestion,
  sendPrompt?: (text: string) => Promise<void>,
) {
  const { threads } = useAskUserDraft(draftKey);
  const text = questionValue(threads, question.id) ?? "";
  const threadKey = JSON.stringify([draftKey, question.id]);
  const { sending, failed, post } = useAskUserPost(threadKey);
  const setText = (value: string) => setAskUserThreadDraft(draftKey, question.id, value);

  function submit(onSent?: () => void) {
    if (!sendPrompt || !text.trim() || askUserExpired(set)) return;
    const currentText = () => questionValue(askUserDrafts.get(draftKey)?.threads, question.id);
    if (currentText() !== text) return;
    void post(async () => {
      // Another editor can start the next reply, even with the same final wording.
      untouchedSubmissions.add(threadKey);
      const unsubscribe = askUserDrafts.subscribe(() => {
        if (currentText() !== text) untouchedSubmissions.delete(threadKey);
      });
      try {
        await sendPrompt(formatQuestionThreadMessage(set, question, text));
        if (untouchedSubmissions.has(threadKey)) setText("");
        onSent?.();
      } finally {
        unsubscribe();
        untouchedSubmissions.delete(threadKey);
      }
    });
  }
  function discard() {
    if (!untouchedSubmissions.has(threadKey)) setText("");
  }
  return { text, setText, sending, failed, submit, discard };
}
