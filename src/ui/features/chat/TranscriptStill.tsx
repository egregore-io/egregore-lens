import { useLayoutEffect, useRef, type RefObject } from "react";

/** A chat as it stood when another one took its place: what was drawn, and where one wrote. */
export type ChatStill = {
  messages: HTMLElement | null;
  /** What stands over the messages, as the way back to the latest one. */
  over?: readonly HTMLElement[];
  scrollTop: number;
  caret: { start: number; end: number; scrollTop: number } | null;
};

const MESSAGES = "[data-lens-copilot-messages]";
/** Marks by which others find a row. The picture of a row is not a row. */
const ROOM = ["--lens-copilot-top-occlusion", "--lens-copilot-bottom-occlusion"];
const FINDABLE = ["data-lens-copilot-messages", "data-chat-row-id", "data-chat-row-ids", "data-reading-row",
  "data-turn-key", "data-index", "data-turn-enter", "data-lens-jump-to-latest", "id"];

/** A long list places each row by itself, so a row out of sight can be left out of its picture. */
function copyInSight(drawn: HTMLElement): HTMLElement {
  if (!drawn.querySelector(":scope > * > [data-index]")) return drawn.cloneNode(true) as HTMLElement;
  const view = drawn.getBoundingClientRect();
  const copy = drawn.cloneNode(false) as HTMLElement;
  for (const part of drawn.children) {
    const place = copy.appendChild(part.cloneNode(false));
    for (const node of part.childNodes) {
      if (node instanceof HTMLElement && node.hasAttribute("data-index") && view.height > 0) {
        const { top, bottom } = node.getBoundingClientRect();
        if (bottom < view.top || top > view.bottom) continue;
      }
      place.appendChild(node.cloneNode(true));
    }
  }
  return copy;
}

function unmark<Copy extends HTMLElement>(copy: Copy): Copy {
  for (const node of [copy, ...copy.querySelectorAll<HTMLElement>("*")]) {
    // The colours of a drawing are found by the names inside it.
    for (const name of FINDABLE) if (name !== "id" || !node.closest("svg")) node.removeAttribute(name);
    // A page inside a message would be loaded once more.
    if (node.localName === "iframe") for (const name of ["src", "srcdoc"]) node.removeAttribute(name);
  }
  return copy;
}

/** Taken in the commit that removes the chat, while it is still in the page. */
export function takeChatStill(chat: HTMLElement): ChatStill {
  const drawn = chat.querySelector<HTMLElement>(MESSAGES);
  const messages = drawn ? unmark(copyInSight(drawn)) : undefined;
  const over = [...chat.querySelectorAll<HTMLElement>(`${MESSAGES} ~ .lens-copilot__latest`)]
    .map(node => unmark(node.cloneNode(true) as HTMLElement));
  // The room its header and message box took; the new chat still has to measure its own.
  if (drawn && messages) for (const name of ROOM) messages.style.setProperty(name, getComputedStyle(drawn).getPropertyValue(name));
  const box = chat.ownerDocument.activeElement;
  return {
    messages: messages ?? null,
    over,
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
    place.current.replaceChildren(taken.messages, ...taken.over ?? []);
    const { messages, scrollTop } = taken;
    const scroll = () => { messages.scrollTop = scrollTop; };
    if (typeof ResizeObserver === "undefined") return scroll();
    // After the browser has laid out the page and before it draws. Here it would lay out the new chat just for this.
    const placed = new ResizeObserver(() => { placed.disconnect(); scroll(); });
    placed.observe(messages);
    return () => placed.disconnect();
  }, [still]);
  return <section ref={place} className="lens-copilot lens-chat-shell-history lens-chat-still" aria-hidden="true" {...{ inert: "" }} />;
}
