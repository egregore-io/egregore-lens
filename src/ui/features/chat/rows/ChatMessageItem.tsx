// THE chat item primitive — the one composable unit every message row kind
// builds from (Operator's ruling: its absence was the architecture gap; row kinds
// were each hand-assembling byline/body/actions).
//
// A chat item = optional author header (blessed metadata.author shape) +
// body + optional trailing actions, in one of three layouts:
//   "flow"         — full-width single-column rows
//   "bubble-start" — assistant-side turn (default 1:1 conversation)
//   "bubble-end"   — user-side turn
//
// Row kinds compose this; none of them re-own message chrome.
import { createContext, useContext, useMemo, type ReactElement, type ReactNode } from "react";
import type { AssistantMarkdownComponents } from "../rendering/StreamdownMarkdown";
import "./rows.css";

/** Optional display control next to Copy, independent of composer permissions. */
type MessageAccessory = {
  action: ReactNode;
  paragraphs?: AssistantMarkdownComponents;
  plain?: () => ReactNode;
};
type MessageAccessoryFactory = (body: string, role: string, authorKind?: string) => MessageAccessory | undefined;
export const ChatMessageAccessoryContext = createContext<MessageAccessoryFactory | null>(null);

export function useMessageAccessory(body: string, settled: boolean, role: string, authorKind?: string) {
  const create = useContext(ChatMessageAccessoryContext);
  return useMemo(() => settled && body.trim() ? create?.(body, role, authorKind) : undefined,
    [create, body, settled, role, authorKind]);
}

export type ChatItemAuthor = {
  id: string;
  name: string;
  kind?: string;
  sessionChip?: string;
};

export type ChatMessageItemLayout =
  | "flow"
  | "bubble-start"
  | "bubble-end"
  | "center";

const LAYOUT_ALIGN: Record<ChatMessageItemLayout, string | undefined> = {
  flow: undefined,
  "bubble-start": "start",
  "bubble-end": "end",
  center: "center",
};

export function chatItemAuthorFromMetadata(
  metadata: Record<string, unknown> | undefined,
): ChatItemAuthor | null {
  const raw = metadata?.author;
  if (!raw || typeof raw !== "object") return null;
  const author = raw as Partial<ChatItemAuthor>;
  if (typeof author.name !== "string" || !author.name) return null;
  return {
    id: typeof author.id === "string" ? author.id : author.name,
    name: author.name,
    kind: typeof author.kind === "string" ? author.kind : undefined,
    sessionChip:
      typeof author.sessionChip === "string" ? author.sessionChip : undefined,
  };
}

export function ChatItemAuthorLine({
  author,
  renderAuthorName,
  timestamp,
}: {
  author: ChatItemAuthor | null;
  /** Optional wrapper around the author name element (e.g. shared PeekFor agent peek). */
  renderAuthorName?: (name: ReactElement) => ReactNode;
  timestamp?: number;
}) {
  if (!author && !timestamp) return null;
  const name = <span className="lens-chat-author-name">{author?.name}</span>;
  return (
    <div className="lens-chat-item-head">
      {author ? (
        <span
          className="lens-chat-author-byline"
          data-author-kind={author.kind}
        >
          {renderAuthorName ? renderAuthorName(name) : name}
          {author.kind ? (
            <span className="lens-chat-author-kind">{author.kind}</span>
          ) : null}
          {author.sessionChip ? (
            <span className="lens-chat-author-session">{author.sessionChip}</span>
          ) : null}
        </span>
      ) : null}
      {timestamp ? (
        <span className="lens-chat-item-when">
          {new Date(timestamp).toLocaleTimeString([], {
            hour: "2-digit",
            minute: "2-digit",
          })}
        </span>
      ) : null}
    </div>
  );
}

export function ChatMessageItem({
  layout,
  author = null,
  renderAuthorName,
  timestamp,
  avatar,
  actions,
  className = "",
  children,
  dataTestId,
}: {
  layout: ChatMessageItemLayout;
  author?: ChatItemAuthor | null;
  /** Optional wrapper around the author name element (e.g. shared PeekFor agent peek). */
  renderAuthorName?: (name: ReactElement) => ReactNode;
  timestamp?: number;
  /** Leading avatar for the flow layout. Ignored for bubbles — a slot, the
   * primitive doesn't own who/what it draws. */
  avatar?: ReactNode;
  /** Trailing action row (copy/branch/rewind …) — slot, not re-owned. */
  actions?: ReactNode;
  className?: string;
  children: ReactNode;
  dataTestId?: string;
}) {
  // Flow rows with an avatar lay out as [avatar | byline+body]. Everything
  // else keeps the vertical stack.
  if (layout === "flow" && avatar) {
    return (
      <div
        className={`lens-chat-item lens-chat-item-flow lens-chat-item-avatared ${className}`.trim()}
        data-align={LAYOUT_ALIGN[layout]}
        data-testid={dataTestId}
      >
        <div className="lens-chat-item-avatar">{avatar}</div>
        <div className="lens-chat-item-column">
          <ChatItemAuthorLine
            author={author}
            renderAuthorName={renderAuthorName}
            timestamp={timestamp}
          />
          <div className="lens-chat-item-body">{children}</div>
          {actions ?? null}
        </div>
      </div>
    );
  }
  return (
    <div
      className={`lens-chat-item lens-chat-item-${layout} ${className}`.trim()}
      data-align={LAYOUT_ALIGN[layout]}
      data-testid={dataTestId}
    >
      <ChatItemAuthorLine
        author={author}
        renderAuthorName={renderAuthorName}
        timestamp={layout === "flow" ? timestamp : undefined}
      />
      <div className="lens-chat-item-body">{children}</div>
      {actions ?? null}
    </div>
  );
}
