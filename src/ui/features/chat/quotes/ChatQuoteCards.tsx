// Quotes as Lens draws them: the chips waiting in the chat bar, and the
// quote cards at the top of a sent message.
import { createContext, Fragment, useContext, type ReactNode } from "react";
import { CornerUpLeft, X } from "lucide-react";
import { toast } from "@/stores/toasts";
import { MarkdownPathLink } from "@/ui/features/chat/rendering/MarkdownPathLink";
import {
  parseProjectPageLink,
  projectPageRefHref,
} from "@/ui/features/projects/projectPageLink";
import {
  commitRefHref,
  parseCommitLink,
} from "@/ui/features/projects/commitUri";
import {
  parseSymbolLink,
  symbolRefHref,
} from "@/ui/features/projects/symbolUri";
import { ReferenceText } from "@/ui/features/references/ReferenceLink";
import {
  quoteExcerpt,
  quotePlaceLabel,
  type ChatItemReply,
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
                original (one click away) keeps the layout. Links and references
                stay clickable inside the quote card on desktop and phone. */}
            <blockquote className="lens-chat-quote-text">
              <QuoteBody text={quote.text.replace(/\n\s*\n+/g, "\n")} />
            </blockquote>
          </figure>
        );
      })}
    </div>
  );
}

const QUOTE_MARKDOWN_LINK_RE =
  /\[((?:\\.|[^\]\n\\])+)\]\((<[^>\n]+>|(?:\\.|[^()\n\\]|\((?:\\.|[^()\n\\])*\))+)\)/g;

function QuoteBody({ text }: { text: string }) {
  if (!text) return null;
  if (!text.includes("[") || !text.includes("](")) {
    return <ReferenceText text={text} />;
  }
  const parts: ReactNode[] = [];
  let at = 0;
  QUOTE_MARKDOWN_LINK_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = QUOTE_MARKDOWN_LINK_RE.exec(text)) !== null) {
    const start = match.index;
    const rawLabel = match[1]!;
    const rawDest = match[2]!;
    const dest = rawDest.startsWith("<") && rawDest.endsWith(">") ? rawDest.slice(1, -1) : rawDest;
    const projectPage = parseProjectPageLink(dest);
    const commit = projectPage ? null : parseCommitLink(dest);
    const symbol = projectPage || commit ? null : parseSymbolLink(dest);
    const href = projectPage
      ? projectPageRefHref(projectPage)
      : commit
        ? commitRefHref(commit)
        : symbol
          ? symbolRefHref(symbol)
          : dest;
    const isSupported =
      Boolean(projectPage) ||
      Boolean(commit) ||
      Boolean(symbol) ||
      /^https?:\/\//i.test(dest) ||
      /^file:\/\//i.test(dest) ||
      dest.startsWith("/");
    if (!isSupported) continue;
    if (start > at) {
      parts.push(<ReferenceText key={`t:${at}`} text={text.slice(at, start)} />);
    }
    const label = rawLabel.replace(/\\([\\[\]()_*~])/g, "$1");
    parts.push(
      <Fragment key={`l:${start}`}>
        <MarkdownPathLink href={href}>{label}</MarkdownPathLink>
      </Fragment>,
    );
    at = start + match[0].length;
  }
  if (at === 0) return <ReferenceText text={text} />;
  if (at < text.length) {
    parts.push(<ReferenceText key={`t:${at}`} text={text.slice(at)} />);
  }
  return <>{parts}</>;
}
