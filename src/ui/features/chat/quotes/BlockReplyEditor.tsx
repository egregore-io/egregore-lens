import { useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { CornerUpLeft } from "lucide-react";
import { usePhonePreview } from "@/lib/phoneHistory";
import type { ChatItemReply } from "./chatQuotes";
import { ItemReplyField } from "./ReplyField";

export function BlockReplyEditor({ item, anchor, onChange, onClose }: {
  item: ChatItemReply;
  anchor: Element;
  onChange(id: string, answer: string): void;
  onClose(): void;
}) {
  const block = anchor.closest("[data-list-item-reply]") ?? anchor.parentElement;
  const box = useRef<HTMLSpanElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  usePhonePreview(true, onClose);
  useLayoutEffect(() => {
    const editor = box.current;
    if (!editor) return close.current();
    const viewport = window.visualViewport;
    // Let the transcript reserve the editor's height, even as the keyboard
    // opens or a multiline answer grows. Do not pin it over adjacent text.
    const reveal = () => {
      if (!anchor.isConnected) return close.current();
      editor.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    };
    const outside = (event: PointerEvent) => {
      const listId = editor.querySelector("textarea")?.getAttribute("aria-controls");
      if (listId && document.getElementById(listId)?.contains(event.target as Node)) return;
      if (!editor.contains(event.target as Node) && !anchor.contains(event.target as Node)) close.current();
    };
    editor.querySelector("textarea")?.focus({ preventScroll: true });
    const observer = new ResizeObserver(reveal);
    observer.observe(editor);
    document.addEventListener("pointerdown", outside, true);
    viewport?.addEventListener("resize", reveal);
    return () => {
      observer.disconnect();
      document.removeEventListener("pointerdown", outside, true);
      viewport?.removeEventListener("resize", reveal);
    };
  }, [anchor, block]);
  if (!block) return null;
  return createPortal(<span className="lens-chat-item-reply lens-block-answer" ref={box}
    onClick={event => event.stopPropagation()}>
    <span className="lens-chat-item-reply-quote" aria-hidden="true">
      <CornerUpLeft size={14} />
      <span className="lens-chat-quote-chip-text">{item.label.replace(/^[-*+]\s+/, "")}</span>
    </span>
    <ItemReplyField onDone={onClose} aria-label={"Your reply to " + item.label} placeholder="Reply…" rows={Math.min(3, item.answer.split("\n").length)}
      value={item.answer} onAnswer={value => onChange(item.id, value)}
      onKeyDown={e => {
        e.stopPropagation();
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (e.key === "Escape" || (e.key === "Enter" && !e.shiftKey)) {
          e.preventDefault();
          onClose();
        }
      }} />
  </span>, block);
}
