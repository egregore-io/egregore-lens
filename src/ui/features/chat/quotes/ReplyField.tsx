import { Check } from "lucide-react";
import type { ComponentPropsWithoutRef } from "react";
import { MentionField, useMentionsControl, type CommentMentionControl } from "@/ui/features/mentions";

/** Reply editors share the enclosing lane's roster, never the selected tab's. */
export function ReplyField({ value, onAnswer, onKeyDown, mentionsFor, "aria-label": ariaLabel, ...props }:
  Omit<ComponentPropsWithoutRef<"textarea">, "onChange" | "value"> & {
    value: string; onAnswer(value: string): void; mentionsFor?: CommentMentionControl | null;
  }) {
  const lane = useMentionsControl();
  const control = mentionsFor === undefined ? lane : mentionsFor;
  return (
    <MentionField
      value={value}
      onChange={onAnswer}
      control={control}
      label={ariaLabel}
      placeholder={props.placeholder}
      disabled={props.disabled}
      readOnly={props.readOnly}
      autoFocus={props.autoFocus}
      rows={props.rows ?? 1}
      autoGrow={false}
      className={props.className}
      id={props.id}
      name={props.name}
      showStatus={false}
      onKeyDown={onKeyDown}
      onPaste={props.onPaste}
      onDrop={props.onDrop}
      onDragOver={props.onDragOver}
      onFocus={props.onFocus}
      onBlur={props.onBlur}
    />
  );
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
