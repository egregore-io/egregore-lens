// channel_message — the Slack-style single-flow row for multi-party THREADS
// (nexus channels; any plugin conversation with many authors). Every message
// renders uniformly in one column. COMPOSES the ChatMessageItem primitive
// (layout="flow") — the same primitive every chat item inherits from.
import { AssistantMarkdown } from "./xmlRenderers";
import {
  ChatMessageItem,
  chatItemAuthorFromMetadata,
} from "../rows/ChatMessageItem";
import type { SpecialChatRowRendererProps } from "./chatRenderTypes";

export function ChannelMessageTurn({
  content,
  layoutWidth,
  metadata,
  timestamp,
}: SpecialChatRowRendererProps) {
  return (
    <ChatMessageItem
      layout="flow"
      author={chatItemAuthorFromMetadata(metadata)}
      timestamp={timestamp}
      dataTestId="channel-message"
    >
      <AssistantMarkdown content={content} layoutWidth={layoutWidth} />
    </ChatMessageItem>
  );
}
