// channel_message — the Slack-style single-flow row for multi-party THREADS
// (nexus channels; any plugin conversation with many authors). Every message
// renders uniformly in one column with a leading avatar. COMPOSES the
// ChatMessageItem primitive (layout="flow") — the same primitive every chat
// item inherits from.
import { AssistantMarkdown } from "./xmlRenderers";
import {
  ChatMessageItem,
  chatItemAuthorFromMetadata,
  type ChatItemAuthor,
} from "../rows/ChatMessageItem";
import type { SpecialChatRowRendererProps } from "./chatRenderTypes";

/** The operator's own messages carry the egregore sigil; everyone else gets a
 * deterministic initials avatar derived from their name (the "model"). */
function ChannelAvatar({
  author,
  isOperator,
}: {
  author: ChatItemAuthor | null;
  isOperator: boolean;
}) {
  if (isOperator) {
    return (
      <span className="lens-chat-avatar lens-chat-avatar-operator" aria-hidden="true">
        <img src="/white-sigil.svg" alt="" width={18} height={18} />
      </span>
    );
  }
  const name = author?.name ?? "?";
  const initials = name
    .split(/[\s._-]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? "")
    .join("") || name.slice(0, 2).toUpperCase();
  // Deterministic hue from the name so each author keeps a stable color.
  let hash = 0;
  for (let i = 0; i < name.length; i += 1) hash = (hash * 31 + name.charCodeAt(i)) | 0;
  const hue = Math.abs(hash) % 360;
  return (
    <span
      className="lens-chat-avatar lens-chat-avatar-initials"
      data-author-kind={author?.kind}
      style={{
        // Desaturated, dark-mode-friendly tint keyed to the author.
        background: `oklch(0.32 0.05 ${hue})`,
        color: `oklch(0.92 0.03 ${hue})`,
      }}
    >
      {initials}
    </span>
  );
}

export function ChannelMessageTurn({
  content,
  layoutWidth,
  metadata,
  timestamp,
  role,
}: SpecialChatRowRendererProps) {
  const author = chatItemAuthorFromMetadata(metadata);
  const isOperator = role === "user";
  return (
    <ChatMessageItem
      layout="flow"
      author={author}
      timestamp={timestamp}
      avatar={<ChannelAvatar author={author} isOperator={isOperator} />}
      dataTestId="channel-message"
    >
      <AssistantMarkdown content={content} layoutWidth={layoutWidth} />
    </ChatMessageItem>
  );
}
