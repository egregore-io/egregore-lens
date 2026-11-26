import { useEffect, useRef, useState } from "react";
import { anchorStyle, noteAnchor } from "./reviewGeometry";
import type { ReviewAnchor, ReviewTextEdit } from "./reviewTypes";

export function TextRunEditor({
  anchor,
  value,
  original,
  onCommit,
  onClose,
}: {
  anchor: ReviewAnchor;
  value: string;
  original: string;
  onCommit: (edit: ReviewTextEdit) => void;
  onClose: () => void;
}) {
  const [text, setText] = useState(value);
  const ref = useRef<HTMLTextAreaElement>(null);
  const finished = useRef(false);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  const finish = (save: boolean) => {
    if (finished.current) return;
    finished.current = true;
    if (save && anchor.key && text.trim() && text !== value)
      onCommit({
        key: anchor.key,
        page: anchor.page,
        before: original,
        after: text,
        anchor: noteAnchor(anchor, value),
      });
    onClose();
  };
  return (
    <textarea
      ref={ref}
      className="review-page-text-editor"
      aria-label="Edit page text"
      maxLength={16000}
      style={anchorStyle(anchor)}
      value={text}
      onChange={(e) => setText(e.target.value)}
      onBlur={() => finish(true)}
      onKeyDown={(e) => {
        if (
          e.key === "Escape" ||
          (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing)
        ) {
          e.preventDefault();
          e.stopPropagation();
          finish(e.key === "Enter");
        }
      }}
    />
  );
}
