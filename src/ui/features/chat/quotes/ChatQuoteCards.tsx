// Quotes as Lens draws them: the chips waiting in the chat bar, and the
// quote cards at the top of a sent message.
import { createContext, useContext } from "react";
import { X } from "lucide-react";
import {
  quoteExcerpt,
  quotePlaceLabel,
  type ChatItemReply,
  type ChatQuote,
  type ParsedChatQuote,
} from "./chatQuotes";
import { listItemLabel } from "./listItemSource";
import "./chat-quotes.css";

/** How a quote card reaches the message it quotes in the open transcript. */
export type ChatQuoteNavigation = {
  canReveal(messageId: string): boolean;
  reveal(messageId: string): void;
};

export const ChatQuoteNavigationContext = createContext<ChatQuoteNavigation>({
  canReveal: () => false,
  reveal() {},
});

function QuoteAvatar({ name, kind }: { name: string; kind?: string }) {
  return (
    <span aria-hidden className="lens-chat-quote-avatar" data-author-kind={kind}>
      {(name.trim()[0] ?? "?").toUpperCase()}
    </span>
  );
}

function shortTime(timestamp: number | null): string | null {
  if (timestamp === null || !Number.isFinite(timestamp)) return null;
  const date = new Date(timestamp);
  const sameDay = date.toDateString() === new Date().toDateString();
  return new Intl.DateTimeFormat(undefined, {
    ...(sameDay ? {} : { month: "short", day: "numeric" }),
    hour: "numeric",
    minute: "2-digit",
  }).format(date);
}

/** The quotes waiting in a chat bar, each removable. */
export function ChatQuoteTray({
  quotes,
  onRemove,
}: {
  quotes: readonly ChatQuote[];
  onRemove(id: string): void;
}) {
  if (quotes.length === 0) return null;
  return (
    <div className="lens-chat-quote-tray" role="list" aria-label="Quotes">
      {quotes.map((quote) => (
        <div
          className="lens-chat-quote-chip"
          data-author-kind={quote.authorKind}
          key={quote.id}
          role="listitem"
        >
          <QuoteAvatar kind={quote.authorKind} name={quote.author} />
          <span className="lens-chat-quote-chip-author">{quote.author}</span>
          <span className="lens-chat-quote-chip-text" title={quote.text}>
            {quoteExcerpt(quote.text)}
          </span>
          <button
            aria-label={`Remove quote from ${quote.author}`}
            className="lens-chat-quote-chip-remove"
            onClick={() => onRemove(quote.id)}
            title="Remove"
            type="button"
          >
            <X aria-hidden size={12} />
          </button>
        </div>
      ))}
    </div>
  );
}

/**
 * The answers waiting under list items, one row per item: the item as its
 * quote shows it, and an answer line of its own. Enter goes on to the next
 * answer, then to the chat bar; it never sends. Shift+Enter is a new line,
 * and Enter while an input method is composing is left to it.
 */
export function ChatItemReplyTray({
  items,
  onAnswer,
  onRemove,
  onAdvance,
}: {
  items: readonly ChatItemReply[];
  onAnswer(id: string, answer: string): void;
  onRemove(id: string): void;
  onAdvance(id: string): void;
}) {
  if (items.length === 0) return null;
  return (
    <div className="lens-chat-item-reply-tray" role="list" aria-label="Replies to list items">
      {items.map((item) => {
        const label = itemReplyLabel(item);
        return (
          <div
            className="lens-chat-item-reply"
            data-item-reply-id={item.id}
            key={item.id}
            role="listitem"
          >
            <div className="lens-chat-item-reply-quote" title={item.quote.text}>
              <QuoteAvatar kind={item.quote.authorKind} name={item.quote.author} />
              <span className="lens-chat-quote-chip-author">{item.quote.author}</span>
              <span className="lens-chat-quote-chip-text">{label}</span>
              <button
                aria-label={`Remove reply to ${label}`}
                className="lens-chat-quote-chip-remove"
                onClick={() => onRemove(item.id)}
                title="Remove"
                type="button"
              >
                <X aria-hidden size={12} />
              </button>
            </div>
            <textarea
              aria-label={`Your reply to ${label}`}
              className="lens-chat-item-reply-answer"
              onChange={(event) => onAnswer(item.id, event.target.value)}
              onKeyDown={(event) => {
                if (
                  event.key !== "Enter" ||
                  event.shiftKey ||
                  event.altKey ||
                  event.ctrlKey ||
                  event.metaKey ||
                  event.nativeEvent.isComposing ||
                  event.keyCode === 229
                ) {
                  return;
                }
                event.preventDefault();
                onAdvance(item.id);
              }}
              placeholder="Your reply…"
              rows={Math.min(4, item.answer.split("\n").length)}
              value={item.answer}
            />
          </div>
        );
      })}
    </div>
  );
}

// A nested item's quote opens with its parent's line (one line more than its
// own source lines); its own first line names it.
function itemReplyLabel(item: ChatItemReply): string {
  const nested = item.quote.text.split("\n").length > item.end - item.start + 1;
  return listItemLabel({ text: item.quote.text, depth: nested ? 2 : 1 });
}

/** The quote cards a sent message opens with. */
export function ChatMessageQuotes({ quotes }: { quotes: readonly ParsedChatQuote[] }) {
  const navigation = useContext(ChatQuoteNavigationContext);
  if (quotes.length === 0) return null;
  return (
    <div className="lens-chat-quotes">
      {quotes.map((quote, index) => {
        const place = quotePlaceLabel(quote.where);
        const time = shortTime(quote.timestamp);
        const cite = (
          <>
            <QuoteAvatar name={quote.author} />
            <span className="lens-chat-quote-author">{quote.author}</span>
            {place ? <span className="lens-chat-quote-meta">{place}</span> : null}
            {time ? <span className="lens-chat-quote-meta">{time}</span> : null}
          </>
        );
        const messageId = quote.messageId;
        return (
          <figure className="lens-chat-quote" key={`${index}:${messageId ?? quote.author}`}>
            <figcaption className="lens-chat-quote-cite">
              {messageId && navigation.canReveal(messageId) ? (
                <button
                  className="lens-chat-quote-cite-link"
                  onClick={() => navigation.reveal(messageId)}
                  title="Show original"
                  type="button"
                >
                  {cite}
                </button>
              ) : (
                <span className="lens-chat-quote-cite-static">{cite}</span>
              )}
            </figcaption>
            {/* Paragraph gaps fold to line breaks: a card shows the words, the
                original (one click away) keeps the layout. */}
            <blockquote className="lens-chat-quote-text">
              {quote.text.replace(/\n\s*\n+/g, "\n")}
            </blockquote>
          </figure>
        );
      })}
    </div>
  );
}
