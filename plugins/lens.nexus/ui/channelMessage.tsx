import { AssistantMarkdown } from "@/ui/features/chat/rendering/xmlRenderers";
import {
  ChatMessageItem,
  chatItemAuthorFromMetadata,
  type ChatItemAuthor,
} from "@/ui/features/chat/rows/ChatMessageItem";
import type { SpecialChatRowRendererProps } from "@/ui/features/chat/rendering/chatRenderTypes";
import { harnessKind } from "./model";
import { HarnessMark } from "./shared";

export const NEXUS_CHANNEL_MESSAGE_KIND = "channel_message";

/** The raw harness travels in the nexus-stamped author metadata (chatContract
 * adds it beside the core two-value `kind`); parse it plugin-side. */
function harnessFromMetadata(metadata: Record<string, unknown> | undefined): string | null {
  const author = metadata?.author;
  if (!author || typeof author !== "object") return null;
  const harness = (author as Record<string, unknown>).harness;
  return typeof harness === "string" ? harness : null;
}

/** Owner's approved look (wire crit, 2026-07-04): agents superimpose the
 * author's FIRST LETTER (muted, just enough to be seen) on their harness
 * mark, tinted per harness; humans get a plain initial; the operator's own
 * rows keep the egregore sigil. */
function ChannelAvatar({
  author,
  harness,
  isOperator,
}: {
  author: ChatItemAuthor | null;
  harness: string | null;
  isOperator: boolean;
}) {
  if (isOperator) {
    return (
      <span className="nx-channel-avatar nx-channel-avatar-operator" aria-hidden="true">
        <img src="/white-sigil.svg" alt="" width={18} height={18} />
      </span>
    );
  }
  const resolved = harnessKind(harness);
  const letter = (author?.name ?? "?").trim().charAt(0).toUpperCase() || "?";
  const showMark = resolved !== "human" && resolved !== "other";
  return (
    <span
      className="nx-channel-avatar nx-channel-avatar-mark"
      data-harness={resolved}
      data-author-kind={author?.kind}
      aria-hidden="true"
    >
      {showMark ? <HarnessMark kind={resolved} /> : null}
      <span className="nx-channel-avatar-letter">{letter}</span>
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
  const harness = harnessFromMetadata(metadata);
  const isOperator = role === "user";
  return (
    <ChatMessageItem
      layout="flow"
      author={author}
      timestamp={timestamp}
      avatar={
        <ChannelAvatar author={author} harness={harness} isOperator={isOperator} />
      }
      dataTestId="channel-message"
    >
      <AssistantMarkdown content={content} layoutWidth={layoutWidth} />
    </ChatMessageItem>
  );
}
