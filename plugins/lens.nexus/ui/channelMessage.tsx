import { AssistantMarkdown } from "@/ui/features/chat/rendering/xmlRenderers";
import {
  ChatMessageItem,
  chatItemAuthorFromMetadata,
  type ChatItemAuthor,
} from "@/ui/features/chat/rows/ChatMessageItem";
import type { SpecialChatRowRendererProps } from "@/ui/features/chat/rendering/chatRenderTypes";

export const NEXUS_CHANNEL_MESSAGE_KIND = "channel_message";

function ChannelAvatar({
  author,
  isOperator,
}: {
  author: ChatItemAuthor | null;
  isOperator: boolean;
}) {
  if (isOperator) {
    return (
      <span className="nx-channel-avatar nx-channel-avatar-operator" aria-hidden="true">
        <img src="/white-sigil.svg" alt="" width={18} height={18} />
      </span>
    );
  }
  const name = author?.name ?? "?";
  const initials =
    name
      .split(/[\s._-]+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((part) => part[0]?.toUpperCase() ?? "")
      .join("") || name.slice(0, 2).toUpperCase();
  let hash = 0;
  for (let i = 0; i < name.length; i += 1) {
    hash = (hash * 31 + name.charCodeAt(i)) | 0;
  }
  const hue = Math.abs(hash) % 360;
  return (
    <span
      className="nx-channel-avatar nx-channel-avatar-initials"
      data-author-kind={author?.kind}
      style={{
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
