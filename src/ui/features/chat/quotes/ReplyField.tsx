import { Check } from "lucide-react";
import { useContext, useRef, type ComponentPropsWithoutRef } from "react";
import { useCommentMentions, type CommentMentionControl } from "@/ui/features/comments/CommentMentions";
import { ChatMentionsContext } from "../composer/ChatMentions";

/** Reply editors share the enclosing lane's roster, never the selected tab's. */
export function ReplyField({ value, onAnswer, onKeyDown, mentionsFor, ...props }:
  Omit<ComponentPropsWithoutRef<"textarea">, "onChange" | "value"> & {
    value: string; onAnswer(value: string): void; mentionsFor?: CommentMentionControl | null;
  }) {
  const lane = useContext(ChatMentionsContext);
  const control = mentionsFor === undefined ? lane : mentionsFor;
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const mentions = useCommentMentions({ control, fieldRef, value, onChange: onAnswer });
  return mentions.list(<textarea {...props} {...mentions.fieldProps} ref={fieldRef} value={value}
    onChange={event => {
      onAnswer(event.currentTarget.value);
      mentions.handleChange(event);
    }}
    onKeyDown={event => {
      if (!mentions.handleKeyDown(event)) onKeyDown?.(event);
    }} />);
}

/** Done follows the host's existing Enter action. Only the main composer sends. */
export function ItemReplyField({ onDone, ...field }: Parameters<typeof ReplyField>[0] & { onDone(): void }) {
  return (
    <span className="lens-item-answer-line">
      <ReplyField className="lens-chat-item-reply-answer" {...field} />
      <button type="button" className="lens-composer-send" aria-label="Done editing reply" onClick={onDone}>
        <Check size={18} aria-hidden />
      </button>
    </span>
  );
}
