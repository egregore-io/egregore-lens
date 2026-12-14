import { useLayoutEffect, useRef, type RefObject } from "react";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { useCommentVoice } from "./commentVoice";
import type { CommentVoiceContext } from "./commentDrafts";

type Props = {
  scope: string;
  field: RefObject<HTMLInputElement | HTMLTextAreaElement | null>;
  busy: boolean;
  value: string;
  onChange: (value: string, context?: CommentVoiceContext) => void;
};

/** Voice is a draft edit, never a form submit. Keep the existing Save/Send controls. */
export function CommentMic({ scope, field, busy, value, onChange }: Props) {
  const phone = usePhoneLayout();
  const Voice = useCommentVoice();
  const revision = useRef(0);
  useLayoutEffect(() => {
    revision.current++;
    return () => { revision.current++; };
  }, [scope, field, busy, value, Voice, phone]);
  if (!phone || !Voice || busy) return null;
  return (
    <Voice key={scope} fallback={<></>} capture={() => {
      const el = field.current;
      if (!el || el.value !== value || el.readOnly || el.disabled) return null;
      const start = el.selectionStart ?? value.length;
      const end = el.selectionEnd ?? start;
      const before = value.slice(0, start), after = value.slice(end);
      const captured = revision.current;
      const current = () => captured === revision.current && el.isConnected &&
        field.current === el && el.value === value && !el.readOnly && !el.disabled;
      return {
        before, after, selection: value.slice(start, end), collapsed: start === end, current,
        replace(text, context) {
          if (!current()) return false;
          revision.current++;
          const next = before + text + after;
          onChange(next, context);
          requestAnimationFrame(() => {
            if (field.current === el && el.value === next && el.isConnected)
              el.setSelectionRange(start + text.length, start + text.length);
          });
          return true;
        },
      };
    }} />
  );
}
