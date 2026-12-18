// Quotes as Lens draws them: the chips waiting in the chat bar, and the
// quote cards at the top of a sent message.
import { createContext, Fragment, useContext, type ReactNode } from "react";
import { CornerUpLeft, X } from "lucide-react";
import { toast } from "@/stores/toasts";
import { AuthoredMarkdown } from "@/ui/features/chat/rendering/AuthoredMarkdown";
import {
  quoteExcerpt,
  quotePlaceLabel,
  type ChatItemReply,
  type ChatMessageSegment,
  type ChatQuote,
  type ParsedChatQuote,
} from "./chatQuotes";
import type { ChatMessageReplyTarget, ParsedChatReply } from "./chatReplies";
import "./chat-quotes.css";
import { ItemReplyField } from "./ReplyField";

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
        const label = item.label;
        return (
          <div
            className="lens-chat-item-reply"
            data-item-reply-id={item.id}
            key={item.instance}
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
            <ItemReplyField
              aria-label={`Your reply to ${label}`}
              onDone={() => onAdvance(item.id)}
              onAnswer={answer => onAnswer(item.id, answer)}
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

/** v23 A-097 / B-123: single compact "Replying to {author}: {first line}" chip above composer. */
export function ChatReplyChip({
  reply,
  onClear,
}: {
  reply: ChatMessageReplyTarget | null | undefined;
  onClear?: () => void;
}) {
  if (!reply) return null;
  return (
    <div
      className="lens-chat-reply-chip"
      data-testid="chat-reply-chip"
      role="status"
      aria-label={`Replying to ${reply.author}: ${reply.excerpt}`}
    >
      <CornerUpLeft aria-hidden="true" className="lens-chat-reply-chip-icon" />
      <span className="lens-chat-reply-chip-prefix">Replying to</span>
      <span className="lens-chat-reply-chip-author">{reply.author}</span>
      <span className="lens-chat-reply-chip-sep" aria-hidden="true">:</span>
      <span className="lens-chat-reply-chip-text" title={reply.excerpt}>
        {reply.excerpt}
      </span>
      {onClear ? (
        <button
          type="button"
          className="lens-chat-quote-chip-remove"
          aria-label={`Cancel reply to ${reply.author}`}
          title="Cancel reply (Esc)"
          onClick={onClear}
        >
          <X aria-hidden="true" size={12} />
        </button>
      ) : null}
    </div>
  );
}

/** v23 A-098 / A-099 / B-124: compact quoted header on a sent reply bubble; jumps & flashes original. */
export function ChatMessageReplyHeader({
  reply,
}: {
  reply: ParsedChatReply | null | undefined;
}) {
  const navigation = useContext(ChatQuoteNavigationContext);
  if (!reply) return null;
  const canJump = Boolean(reply.messageId && navigation.canReveal(reply.messageId));
  const handleJump = () => {
    if (reply.messageId && navigation.canReveal(reply.messageId)) {
      navigation.reveal(reply.messageId);
      return;
    }
    toast({
      kind: "info",
      message: "Original message is not loaded in this view.",
    });
  };
  return (
    <button
      type="button"
      className="lens-chat-reply-header"
      data-testid="chat-message-reply-header"
      data-jumpable={canJump ? "true" : "false"}
      title={canJump ? `Jump to ${reply.author}'s message` : "Original message is not loaded in this view"}
      onClick={handleJump}
    >
      <CornerUpLeft aria-hidden="true" className="lens-chat-reply-header-icon" />
      <span className="lens-chat-reply-header-author">{reply.author}</span>
      <span className="lens-chat-reply-header-text">{reply.excerpt}</span>
    </button>
  );
}

/** One quote card: who said it, where and when, and the quoted words as Markdown. */
function ChatQuoteCard({ quote }: { quote: ParsedChatQuote }) {
  const navigation = useContext(ChatQuoteNavigationContext);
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
    <figure className="lens-chat-quote">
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
      {/* The quoted words go through the same safe Markdown renderer as
          discussion text (raw HTML shown as text, images as their alt text,
          authored line breaks kept),
          so bold, lists, nested quotes, links and reference chips render as
          they did in the original, on desktop and phone. */}
      <blockquote className="lens-chat-quote-text">
        <div className="markdown-body lens-chat-quote-markdown">
          <AuthoredMarkdown allowBreakTags content={quote.text} />
        </div>
      </blockquote>
    </figure>
  );
}

/** A run of quote cards. */
export function ChatMessageQuotes({ quotes }: { quotes: readonly ParsedChatQuote[] }) {
  if (quotes.length === 0) return null;
  return (
    <div className="lens-chat-quotes">
      {quotes.map((quote, index) => (
        <ChatQuoteCard key={`${index}:${quote.messageId ?? quote.author}`} quote={quote} />
      ))}
    </div>
  );
}

/**
 * A sent message in the order it was written: each Lens quote as its own
 * card, each stretch of the author's words between them drawn by the surface
 * (`renderText`, given the text and its position among the text pieces).
 */
export function ChatMessageSegments({
  segments,
  renderText,
}: {
  segments: readonly ChatMessageSegment[];
  renderText(text: string, textIndex: number): ReactNode;
}) {
  const parts: ReactNode[] = [];
  let run: ParsedChatQuote[] = [];
  let textIndex = 0;
  const flush = (at: number) => {
    if (run.length === 0) return;
    parts.push(<ChatMessageQuotes key={`q:${at}`} quotes={run} />);
    run = [];
  };
  segments.forEach((segment, index) => {
    if (segment.kind === "quote") {
      run.push(segment.quote);
      return;
    }
    flush(index);
    parts.push(<Fragment key={`t:${index}`}>{renderText(segment.text, textIndex)}</Fragment>);
    textIndex += 1;
  });
  flush(segments.length);
  return <>{parts}</>;
}
