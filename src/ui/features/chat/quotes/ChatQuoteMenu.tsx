// The transcript's right-click menu: Quote (into this chat's bar) and Copy.
// Lens's own context menu primitive, the same one the editor uses.
//
// Only message text gets this menu. A right-click on a link, an image, a
// control or an editable field, or anywhere that is not a quotable message
// (tool calls, the empty column), is let through untouched, and the menu is
// off entirely while the chat has no chat bar.
//
// The keyboard menu (the Menu key, Shift+F10) opens it too while the
// selection is inside one of this transcript's messages: the event is re-sent
// from the selection so the menu opens beside the selected words.
import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { Copy, TextQuote } from "lucide-react";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/ui/design/primitives/overlays/ContextMenu";
import { toast } from "@/stores/toasts/toasts";
import { chatRowIdAt, readMessageSelection, type MessageSelection } from "./messageSelection";

type Capture = { rowId: string; selection: MessageSelection; quoteOwner: string | null };

// Elements that keep the platform's own right-click.
const NATIVE_TARGETS = [
  "a[href]",
  "img",
  "video",
  "audio",
  "canvas",
  "input",
  "textarea",
  "select",
  "button",
  "[contenteditable]:not([contenteditable='false'])",
].join(",");

// Menus re-sent from the selection after a keyboard request.
const fromSelection = new WeakSet<Event>();

export type ChatQuoteMenuProps = {
  children: ReactNode;
  /** False while the chat has no chat bar: the menu stays out of the way. */
  enabled: boolean;
  /** Channels keep the Copy menu without offering whole-message Quote. */
  allowQuote?: boolean;
  /** Quote selections cannot travel to another source visit with the same row ID. */
  quoteOwner?: string | null;
  /** Whether a transcript row is a message with words to quote. */
  quotable(rowId: string): boolean;
  /** Put words (or, with null, the whole message) into this chat's bar. */
  onQuote(rowId: string, text: string | null): void;
  /** The full text of a message, for Copy message. */
  messageText(rowId: string): string | null;
};

export function ChatQuoteMenu({ children, enabled, allowQuote = true, quoteOwner = null, quotable, onQuote, messageText }: ChatQuoteMenuProps) {
  const scopeRef = useRef<HTMLDivElement>(null);
  const [capture, setCapture] = useState<Capture | null>(null);
  const live = useRef({ enabled, quotable });
  live.current = { enabled, quotable };

  useEffect(() => {
    const scope = scopeRef.current;
    if (!scope) return;
    const isKeyboard = (event: MouseEvent) => event.button !== 2 && !fromSelection.has(event);
    // Re-sends a keyboard menu request from the selected words, if they are
    // in one of this transcript's messages.
    const reopenAtSelection = (event: MouseEvent): boolean => {
      const selection = window.getSelection();
      if (!selection || selection.rangeCount === 0) return false;
      const read = readMessageSelection(scope, selection);
      if (read.kind === "none") return false;
      const range = selection.getRangeAt(0);
      const anchor =
        range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement;
      if (!anchor || !scope.contains(anchor)) return false;
      const box = typeof range.getBoundingClientRect === "function"
        ? range.getBoundingClientRect()
        : anchor.getBoundingClientRect();
      event.preventDefault();
      event.stopPropagation();
      const again = new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        button: 2,
        clientX: box.left,
        clientY: box.bottom,
      });
      fromSelection.add(again);
      anchor.dispatchEvent(again);
      return true;
    };
    // Runs before React sees the event: what this menu does not own never
    // reaches the trigger, so it keeps its own behaviour.
    const gate = (event: MouseEvent) => {
      if (!live.current.enabled || fromSelection.has(event)) return;
      if (isKeyboard(event) && reopenAtSelection(event)) return;
      const target = event.target instanceof Element ? event.target : null;
      const rowId = target ? chatRowIdAt(target, scope) : null;
      if (!target || target.closest(NATIVE_TARGETS) || !rowId || !live.current.quotable(rowId)) {
        event.stopPropagation();
      }
    };
    // A keyboard request outside the transcript (focus left on the page
    // after selecting words) still belongs here when the words do.
    const fromOutside = (event: MouseEvent) => {
      if (!live.current.enabled || fromSelection.has(event) || !isKeyboard(event)) return;
      const target = event.target instanceof Node ? event.target : null;
      if (target && scope.contains(target)) return;
      if (target instanceof Element && target.closest(NATIVE_TARGETS)) return;
      reopenAtSelection(event);
    };
    scope.addEventListener("contextmenu", gate);
    document.addEventListener("contextmenu", fromOutside);
    return () => {
      scope.removeEventListener("contextmenu", gate);
      document.removeEventListener("contextmenu", fromOutside);
    };
  }, []);

  const onContextMenu = (event: ReactMouseEvent) => {
    const scope = scopeRef.current;
    const rowId = scope && enabled ? chatRowIdAt(event.target as Node, scope) : null;
    if (!scope || !rowId) {
      setCapture(null);
      return;
    }
    setCapture({ rowId, selection: readMessageSelection(scope, window.getSelection()), quoteOwner });
  };

  const copy = (text: string | null) => async () => {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      toast({ kind: "error", message: "Couldn't copy: the clipboard refused access." });
    }
  };

  const selection = capture?.selection ?? null;
  const selectedRow = selection?.kind === "one" ? selection.rowId : null;
  const canQuote = allowQuote && capture?.quoteOwner === quoteOwner;
  return (
    <ContextMenu onOpenChange={(open) => (open ? undefined : setCapture(null))}>
      <ContextMenuTrigger asChild disabled={!enabled} onContextMenu={onContextMenu}>
        <div ref={scopeRef} className="lens-chat-quote-scope">
          {children}
        </div>
      </ContextMenuTrigger>
      {capture && selection ? (
        <ContextMenuContent
          className="lens-chat-quote-menu"
          // Quote moves focus to the chat bar itself; nothing else should
          // pull focus to the transcript wrapper.
          onCloseAutoFocus={(event) => event.preventDefault()}
        >
          {selection.kind === "none" ? (
            <>
              {canQuote ? (
                <ContextMenuItem onSelect={() => onQuote(capture.rowId, null)}>
                  <TextQuote aria-hidden size={14} />
                  Quote message
                </ContextMenuItem>
              ) : null}
              <ContextMenuItem onSelect={copy(messageText(capture.rowId))}>
                <Copy aria-hidden size={14} />
                Copy message
              </ContextMenuItem>
            </>
          ) : (
            <>
              {canQuote ? (
                <ContextMenuItem
                  disabled={!selectedRow || !quotable(selectedRow)}
                  onSelect={() => {
                    if (selection.kind === "one") onQuote(selection.rowId, selection.text);
                  }}
                >
                  <TextQuote aria-hidden size={14} />
                  Quote
                </ContextMenuItem>
              ) : null}
              <ContextMenuItem onSelect={copy(selection.text)}>
                <Copy aria-hidden size={14} />
                Copy
              </ContextMenuItem>
            </>
          )}
        </ContextMenuContent>
      ) : null}
    </ContextMenu>
  );
}
