// The reply button on authored blocks of an agent's message: one click puts
// the item in this chat bar's tray with a reply line of its own, and the
// next ordinary Send carries each answer under its item as a quote.
//
// The renderer is the shared one, unchanged: only a message that may offer
// replies passes these overrides, which draw the list item as the renderer's
// own does (its marker attribute and the parsed classes; the renderer's own
// Tailwind class names have no stylesheet in Lens, see
// app/styles/markdown-and-transcript.css) and add the button. An item is
// offered only when its source is proved: the section the renderer drew is
// the section found in the message's shown text (listItemSource.ts), that
// text is the message's own, and list items also open with a marker.
import {
  createContext,
  useContext,
  useMemo,
  type HTMLAttributes,
  type JSX,
  type ReactNode,
} from "react";
import { Reply } from "lucide-react";
import { Block, type BlockProps, type ExtraProps } from "streamdown";
import type { AssistantMarkdownComponents } from "@/ui/features/chat/rendering/StreamdownMarkdown";
import {
  listItemLabel,
  listItemSource,
  listItemText,
  messageListSource,
  sectionStart,
  type LineRange,
  type ListItemSourceText,
  type MessageListSource,
} from "./listItemSource";
import "./chat-quotes.css";

/** What a chat panel lets its transcript do with list items. */
export type ChatListItemReplies = {
  /** False while the chat has no chat bar: no buttons are drawn. */
  enabled: boolean;
  /** Puts the item (of the message `from` is in) in the tray, or goes to its reply. */
  add(from: Element, messageId: string, item: ListItemSourceText): void;
  number?(messageId: string, item: ListItemSourceText): number;
  /** Whether a reply to this item is already waiting. */
  isSelected(messageId: string, item: Pick<ListItemSourceText, "start" | "end">): boolean;
};

export const INERT_LIST_ITEM_REPLIES: ChatListItemReplies = {
  enabled: false,
  add() {},
  isSelected: () => false,
};

export const ChatListItemRepliesContext = createContext<ChatListItemReplies>(INERT_LIST_ITEM_REPLIES);

type Scope = { messageId: string; source: MessageListSource };

const ScopeContext = createContext<Scope | null>(null);
const ParagraphContext = createContext<NonNullable<AssistantMarkdownComponents>["p"]>(undefined);
const SectionContext = createContext<{ index: number; content: string } | null>(null);
// The parsed item a list item sits in, with that item's own nested lists in
// message lines: a nested item is offered only inside one of them.
const ItemContext = createContext<{
  depth: number;
  item: ListItemSourceText | null;
  nested: readonly LineRange[];
}>({ depth: 0, item: null, nested: [] });
// Inside a quote (Markdown or HTML) the words are someone else's: no replies.
const QuotedContext = createContext(false);

const LINE_BREAKS = /\r\n|\r|\n/g;

/**
 * One message's list items, read from `visible` (what the renderer is
 * given). Nothing is offered unless `visible` is the message's own text
 * (`original`, as received) with only its attachment list and leading
 * quote cards taken off.
 */
export function ListItemReplyScope({
  messageId,
  visible,
  original,
  paragraph,
  children,
}: {
  messageId: string;
  visible: string;
  original: string;
  paragraph?: NonNullable<AssistantMarkdownComponents>["p"];
  children: ReactNode;
}) {
  const scope = useMemo<Scope | null>(() => {
    if (!messageId || !visible.trim()) return null;
    // Line endings aside, the shown text is the message's own words.
    if (!original.replace(LINE_BREAKS, "\n").includes(visible.replace(LINE_BREAKS, "\n"))) return null;
    return { messageId, source: messageListSource(visible) };
  }, [messageId, original, visible]);
  return <ScopeContext.Provider value={scope}>
    <ParagraphContext.Provider value={paragraph}>{children}</ParagraphContext.Provider>
  </ScopeContext.Provider>;
}

/** The renderer's own section, telling the items inside it which section they are in. */
export function ListItemReplyBlock(props: BlockProps) {
  const { index, content } = props;
  const value = useMemo(() => ({ index, content }), [content, index]);
  return (
    <SectionContext.Provider value={value}>
      <Block {...props} />
    </SectionContext.Provider>
  );
}

type HastNode = NonNullable<ExtraProps["node"]>;

/** The item's own nested lists (direct children), in lines of its section. */
function nestedLists(node: HastNode): LineRange[] {
  const ranges: LineRange[] = [];
  for (const child of node.children) {
    if (child.type !== "element" || (child.tagName !== "ul" && child.tagName !== "ol")) continue;
    const position = child.position;
    if (position) ranges.push({ start: position.start.line, end: position.end.line });
  }
  return ranges;
}

const hints = new WeakMap<HTMLElement, number>();
const replyProps = {
  "data-list-item-reply": "",
  onClickCapture(event: React.MouseEvent<HTMLElement>) {
    if (!document.documentElement.hasAttribute("data-lens-phone")) return;
    const block = event.currentTarget;
    const target = event.target as Element;
    if (target.closest("[data-list-item-reply]") !== block ||
        target.closest("button,a,input,textarea,select,[role=button],[role=link]") ||
        window.getSelection()?.toString()) return;
    window.clearTimeout(hints.get(block));
    block.setAttribute("data-reply-hint", "");
    hints.set(block, window.setTimeout(() => {
      block.removeAttribute("data-reply-hint");
      hints.delete(block);
    }, 1500));
  },
};

function ListItemReplyItem({
  node,
  children,
  ...rest
}: JSX.IntrinsicElements["li"] & ExtraProps) {
  const replies = useContext(ChatListItemRepliesContext);
  const scope = useContext(ScopeContext);
  const section = useContext(SectionContext);
  const parent = useContext(ItemContext);
  const quoted = useContext(QuotedContext);
  const depth = parent.depth + 1;
  const position = node?.position;
  const nested = node ? nestedLists(node) : [];
  const base = scope && section ? sectionStart(scope.source, section.index, section.content) : null;
  const item =
    replies.enabled && !quoted && scope && section && node && position && depth <= 2
      ? listItemSource(scope.source, {
          blockIndex: section.index,
          blockContent: section.content,
          start: position.start.line,
          end: position.end.line,
          nested,
          depth,
          parent: parent.item,
          parentNested: parent.nested,
        })
      : null;
  const own = {
    depth,
    item,
    nested:
      base === null ? [] : nested.map((range) => ({ start: base + range.start - 1, end: base + range.end - 1 })),
  };
  return (
    <ItemContext.Provider value={own}>
      <li
        data-streamdown="list-item"
        {...rest}
        {...(item ? replyProps : {})}
      >
        {item && scope ? <ListItemReplyButton item={item} messageId={scope.messageId} /> : null}
        {children}
      </li>
    </ItemContext.Provider>
  );
}

function replyBlock(Tag: "p" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6") {
  return function ReplyBlock({ node, children, ...rest }: HTMLAttributes<HTMLElement> & ExtraProps) {
    const replies = useContext(ChatListItemRepliesContext);
    const scope = useContext(ScopeContext);
    const section = useContext(SectionContext);
    const parent = useContext(ItemContext);
    const quoted = useContext(QuotedContext);
    const Paragraph = useContext(ParagraphContext);
    const only = node?.children.length === 1 ? node.children[0] : undefined;
    if (Tag === "p" && only?.type === "element" && only.tagName === "img") return <>{children}</>;
    const position = node?.position;
    const base = replies.enabled && !quoted && !parent.depth && scope && section
      ? sectionStart(scope.source, section.index, section.content) : null;
    const span = base !== null && position ? {
      kind: Tag === "p" ? "paragraph" : "heading",
      start: base + position.start.line - 1,
      end: base + position.end.line - 1,
      depth: 1,
    } as const : null;
    const built = scope && span ? listItemText(scope.source.lines, span) : null;
    const props = {
      ...rest,
      ...(built ? replyProps : {}),
      children: built && span && scope ? <>
        <ListItemReplyButton item={{ ...span, ...built }} messageId={scope.messageId} />
        {children}
      </> : children,
    };
    if (Tag === "p" && Paragraph && typeof Paragraph !== "string") return <Paragraph {...props} node={node} />;
    return <Tag data-streamdown={Tag === "p" ? undefined : `heading-${Tag[1]}`} {...props} />;
  };
}

function ListItemReplyButton({ item, messageId }: { item: ListItemSourceText; messageId: string }) {
  const replies = useContext(ChatListItemRepliesContext);
  const selected = replies.isSelected(messageId, item);
  const number = replies.number?.(messageId, item);
  return (
    <button
      aria-label={`Reply to ${item.kind ?? "item"} ${listItemLabel(item)}`}
      className="lens-list-item-reply"
      data-selected={selected ? "true" : undefined}
      onClick={(event) => {
        event.stopPropagation();
        replies.add(event.currentTarget, messageId, item);
      }}
      title={selected ? "Go to your reply" : `Reply to this ${item.kind ?? "item"}`}
      type="button"
    >
      {number ? <sup>{number}</sup> : <Reply aria-hidden size={15} />}
    </button>
  );
}

/**
 * A quote, Markdown or HTML, drawn as the renderer's own (its marker
 * attribute; its Tailwind names have no stylesheet in Lens), marking what it
 * holds as quoted words.
 */
function ListItemReplyQuote({
  node,
  children,
  ...rest
}: JSX.IntrinsicElements["blockquote"] & ExtraProps) {
  void node;
  return (
    <QuotedContext.Provider value={true}>
      <blockquote data-streamdown="blockquote" {...rest}>
        {children}
      </blockquote>
    </QuotedContext.Provider>
  );
}

/** The overrides a message that may offer replies passes to the renderer. */
export const LIST_ITEM_REPLY_COMPONENTS: AssistantMarkdownComponents = {
  p: replyBlock("p"),
  h1: replyBlock("h1"),
  h2: replyBlock("h2"),
  h3: replyBlock("h3"),
  h4: replyBlock("h4"),
  h5: replyBlock("h5"),
  h6: replyBlock("h6"),
  blockquote: ListItemReplyQuote,
  li: ListItemReplyItem,
};
