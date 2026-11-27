import { SendHorizontal, UserRound } from "lucide-react";
import { IconButton, Identicon, Input } from "@/ui/design/primitives";
import { MAX_REPLY_CHARS, type AskUserQuestion, type AskUserSet } from "./askUserModel";
import { useAskUserThreadReply } from "./useAskUserThreadReply";

export type AskUserThreadEntry = {
  rowKey: string;
  mine: boolean;
  text: string;
};

type Props = {
  set: AskUserSet;
  question: AskUserQuestion;
  agentName: string;
  draftKey: string;
  entries: readonly AskUserThreadEntry[];
  sendPrompt?: (text: string) => Promise<void>;
};

export function AskUserThread({ set, question, agentName, draftKey, entries, sendPrompt }: Props) {
  const { text, setText, sending, failed, submit } = useAskUserThreadReply(draftKey, set, question, sendPrompt);

  return (
    <div className="lens-ask-thread" role="region" aria-label={`Discussion about ${question.header}`}>
      {entries.map((entry) => (
        <div key={entry.rowKey} className="lens-ask-comment">
          {entry.mine
            ? <UserRound className="lens-ask-avatar" aria-hidden="true" />
            : <Identicon seed={agentName} className="lens-ask-avatar" />}
          <div>
            <strong>{entry.mine ? "You" : agentName}</strong>
            <p>{entry.text}</p>
          </div>
        </div>
      ))}
      {sendPrompt ? (
        <form className="lens-ask-reply" onSubmit={(event) => { event.preventDefault(); submit(); }}>
          <Input
            aria-label={`Reply about ${question.header}`}
            placeholder={`Reply about ${question.header}…`}
            maxLength={MAX_REPLY_CHARS}
            value={text}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
              event.preventDefault();
              submit();
            }}
          />
          <IconButton
            type="submit"
            variant="ghost"
            size="icon-xs"
            disabled={sending || !text.trim()}
            aria-label={`Send reply about ${question.header}`}
            title="Send reply"
          >
            <SendHorizontal aria-hidden="true" />
          </IconButton>
        </form>
      ) : entries.length === 0 ? <span className="lens-ask-muted">No discussion yet</span> : null}
      {failed ? <span className="lens-ask-error" role="status">Reply could not be sent. Try again.</span> : null}
    </div>
  );
}
