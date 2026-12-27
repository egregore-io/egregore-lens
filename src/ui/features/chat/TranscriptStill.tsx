import { useLayoutEffect, useRef, type RefObject } from "react";

/** A chat as it stood when another one took its place: what was drawn, and where one wrote. */
export type ChatStill = {
  messages: HTMLElement | null;
  scrollTop: number;
  caret: { start: number; end: number; scrollTop: number } | null;
};

const MESSAGES = "[data-lens-copilot-messages]";
/** Marks by which others find a row. The picture of a row is not a row. */
const ROOM = ["--lens-copilot-top-occlusion", "--lens-copilot-bottom-occlusion"];
const FINDABLE = ["data-lens-copilot-messages", "data-chat-row-id", "data-chat-row-ids", "id"];

/** Taken in the commit that removes the chat, while it is still in the page. */
export function takeChatStill(chat: HTMLElement): ChatStill {
  const drawn = chat.querySelector<HTMLElement>(MESSAGES);
  const messages = drawn?.cloneNode(true) as HTMLElement | undefined;
  for (const node of messages ? [messages, ...messages.querySelectorAll<HTMLElement>("*")] : []) {
    for (const name of FINDABLE) node.removeAttribute(name);
  }
  // The room its header and message box took; the new chat still has to measure its own.
  if (drawn && messages) for (const name of ROOM) messages.style.setProperty(name, getComputedStyle(drawn).getPropertyValue(name));
  const box = chat.ownerDocument.activeElement;
  return {
    messages: messages ?? null,
    scrollTop: drawn?.scrollTop ?? 0,
    caret: box instanceof HTMLTextAreaElement && chat.contains(box)
      ? { start: box.selectionStart, end: box.selectionEnd, scrollTop: box.scrollTop } : null,
  };
}

/** Writing goes on where it was. */
export function putCaretBack(chat: HTMLElement, { caret }: ChatStill) {
  const box = caret && chat.querySelector<HTMLTextAreaElement>("textarea.lens-composer-input:not([disabled])");
  if (!box) return;
  box.focus({ preventScroll: true });
  box.setSelectionRange(caret.start, caret.end);
  box.scrollTop = caret.scrollTop;
}

/** Stands over the new chat until that one has found its place, so that the change is one picture. */
export function TranscriptStill({ still }: { still: RefObject<ChatStill | null> }) {
  const place = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const taken = still.current;
    if (!taken?.messages || !place.current) return;
    place.current.replaceChildren(taken.messages);
    taken.messages.scrollTop = taken.scrollTop;
  }, [still]);
  return <section ref={place} className="lens-copilot lens-chat-still" aria-hidden="true" {...{ inert: "" }} />;
}
