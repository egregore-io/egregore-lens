import { useEffect, useRef, useState } from "react";
import { anchorStyle, noteAnchor } from "./reviewGeometry";
import type { ReviewAnchor, ReviewTextEdit } from "./reviewTypes";

export function TextRunEditor({
  anchor,
  value,
  original,
  version,
  onCommit,
  onClose,
}: {
  anchor: ReviewAnchor;
  value: string;
  original: string;
  version?: number;
  onCommit: (edit: ReviewTextEdit, baseVersion?: number) => void;
  onClose: () => void;
}) {
  const initial = useRef({ anchor, value, original, version });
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
    const start = initial.current;
    if (save && start.anchor.key && text.trim() && text !== start.value) {
      const edit: ReviewTextEdit = {
        key: start.anchor.key,
        page: start.anchor.page,
        before: start.original,
        after: text,
        anchor: noteAnchor(start.anchor, start.value),
      };
      if (start.version !== undefined) onCommit(edit, start.version);
      else onCommit(edit);
    }
    onClose();
  };
  return (
    <textarea
      ref={ref}
      className="review-page-text-editor"
      aria-label="Edit page text"
      maxLength={16000}
      style={anchorStyle(initial.current.anchor)}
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
