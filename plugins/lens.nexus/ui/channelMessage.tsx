import { useState } from "react";
import { Check, Copy } from "lucide-react";
import { AssistantMarkdown } from "@/ui/features/chat/rendering/xmlRenderers";
import {
  NexusAttachmentCards,
  parseNexusAttachmentRefs,
  stripNexusAttachmentBlock,
} from "@/ui/features/chat/attachments/NexusAttachmentBlock";
import {
  ChatMessageItem,
  chatItemAuthorFromMetadata,
  type ChatItemAuthor,
} from "@/ui/features/chat/rows/ChatMessageItem";
import type { SpecialChatRowRendererProps } from "@/ui/features/chat/rendering/chatRenderTypes";
import { ChatMessageQuotes } from "@/ui/features/chat/quotes/ChatQuoteCards";
import {
  listItemAnswerProof,
  listItemRowProof,
  parseQuotedMessage,
} from "@/ui/features/chat/quotes/chatQuotes";
import {
  LIST_ITEM_REPLY_COMPONENTS,
  ListItemReplyBlock,
  ListItemReplyScope,
} from "@/ui/features/chat/quotes/ListItemReply";
import { Identicon } from "./identicon";
import { isLivePresence } from "./model";
import { HarnessBadge, Presence } from "./shared";
import type { ConversationMode } from "./runtime";

export const NEXUS_CHANNEL_MESSAGE_KIND = "channel_message";
export type NexusAuthorSidePlacement = "rail" | "separate-pane";

type ChannelMessageActions = {
  openAuthor(name: string): void;
  openAuthorToSide(name: string, placement: NexusAuthorSidePlacement): void;
};

const DEFAULT_ACTIONS: ChannelMessageActions = {
  openAuthor(name) {
    window.dispatchEvent(
      new CustomEvent("lens:nexus-open-author", { detail: { name } }),
    );
  },
  openAuthorToSide(name, placement) {
    window.dispatchEvent(
      new CustomEvent("lens:nexus-open-lane", {
        detail: {
          mode: "session",
          target: name,
          ...(placement === "separate-pane" ? { placement: "split" } : {}),
        },
      }),
    );
  },
};

let channelMessageActions = DEFAULT_ACTIONS;

export function configureChannelMessageActions(
  actions: Partial<ChannelMessageActions>,
): () => void {
  const previous = channelMessageActions;
  channelMessageActions = { ...DEFAULT_ACTIONS, ...actions };
  return () => {
    channelMessageActions = previous;
  };
}

function ChannelAvatar({ author }: { author: ChatItemAuthor | null }) {
  const name = author?.name ?? "?";
  return (
    <span className="nx-channel-avatar" data-author-kind={author?.kind}>
      <Identicon name={name} />
    </span>
  );
}

export function ChannelMessageTurn({
  content,
  layoutWidth,
  metadata,
  streaming,
  timestamp,
  role,
}: SpecialChatRowRendererProps) {
  const readOnly = metadata?.readOnly === true;
  const author = chatItemAuthorFromMetadata(metadata);
  const details = nexusAuthorFromMetadata(metadata, author);
  const nexus = nexusRowFromMetadata(metadata, details);
  const attachmentRefs = parseNexusAttachmentRefs(content);
  // A post that opens with quotes shows them as quote cards above its text.
  const { quotes, body: visibleContent } = parseQuotedMessage(
    stripNexusAttachmentBlock(content),
  );
  // An agent's whole post in a channel or a DM may offer a reply per list
  // item; anything unproved renders as before. A post that may become
  // answerable always draws through the reply overrides, which show buttons
  // only once its sender is proved by the Gateway-bound roster and the chat
  // has a chat bar and a bound source visit, so none of those arriving
  // redraws the text.
  const drawProof = listItemRowProof({ role, metadata, streaming });
  const replyProof = drawProof ? listItemAnswerProof({ role, metadata, streaming }) : null;
  return (
    <div className="nx-channel-row-shell">
      <ChatMessageItem
        layout="flow"
        author={author}
        authorHover={
          details && !readOnly ? (
            <AuthorHovercard
              author={details}
              isOperator={role === "user"}
              surfaceRole={nexus.surfaceRole}
            />
          ) : undefined
        }
        timestamp={timestamp}
        avatar={<ChannelAvatar author={author} />}
        actions={
          !readOnly && <ChannelMessageSocial
            author={details}
            content={content}
            nexus={nexus}
          />
        }
        className="nxw-row"
        dataTestId="channel-message"
      >
        <ChatMessageQuotes quotes={quotes} />
        {visibleContent ? (
          <div className="markdown-body u-min-w-0 nxw-markdown">
            {drawProof ? (
              <ListItemReplyScope
                messageId={replyProof?.messageId ?? ""}
                original={content}
                visible={visibleContent}
              >
                <AssistantMarkdown
                  BlockComponent={ListItemReplyBlock}
                  components={LIST_ITEM_REPLY_COMPONENTS}
                  content={visibleContent}
                  layoutWidth={layoutWidth}
                />
              </ListItemReplyScope>
            ) : (
              <AssistantMarkdown
                content={visibleContent}
                layoutWidth={layoutWidth}
              />
            )}
          </div>
        ) : null}
        <NexusAttachmentCards attachments={attachmentRefs} />
      </ChatMessageItem>
    </div>
  );
}

function ChannelMessageSocial({
  author,
  content,
  nexus,
}: {
  author: NexusAuthorDetails | null;
  content: string;
  nexus: NexusRowDetails;
}) {
  const [reacted, setReacted] = useState(false);
  const [copied, setCopied] = useState(false);
  const copyMessage = async () => {
    await copyTextToClipboard(content);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1400);
  };
  return (
    <div className="nxw-content">
      {nexus.replies ? (
        <ReplyIndicator replies={nexus.replies} nexus={nexus} />
      ) : null}
      {reacted ? (
        <div className="nxw-reactbar">
          <span className="nxw-react">
            <span>✓</span> 1
          </span>
        </div>
      ) : null}
      <div className="nxw-actions">
        <button
          type="button"
          className="nxw-act"
          data-nx-react={author?.name ?? ""}
          title="Add reaction"
          aria-label="Add reaction"
          onClick={() => setReacted((value) => !value)}
        >
          +
        </button>
        <button
          type="button"
          className="nxw-act"
          data-nx-reply={author?.name ?? ""}
          title="Reply in thread"
          aria-label="Reply in thread"
          onClick={() => dispatchReply(author, nexus)}
        >
          ↩
        </button>
        <button
          type="button"
          className="nxw-act"
          data-nx-copy={nexus.messageId}
          title={copied ? "Copied message" : "Copy message"}
          aria-label={copied ? "Copied message" : "Copy message"}
          onClick={() => {
            void copyMessage();
          }}
        >
          {copied ? (
            <Check className="nxw-act-icon" />
          ) : (
            <Copy className="nxw-act-icon" />
          )}
        </button>
        <button
          type="button"
          className="nxw-act"
          data-nx-more="1"
          title="More actions"
          aria-label="More actions"
        >
          ⋯
        </button>
      </div>
    </div>
  );
}

function ReplyIndicator({
  replies,
  nexus,
}: {
  replies: NexusReplyDetails;
  nexus: NexusRowDetails;
}) {
  return (
    <button
      type="button"
      className="nxw-replies"
      data-nx-reply={nexus.author}
      onClick={() =>
        dispatchReply({ name: nexus.author } as NexusAuthorDetails, nexus)
      }
    >
      <span className="nxw-replies-avs">
        {replies.repliers.map((name) => (
          <span className="nxw-replies-av" key={name}>
            <Identicon name={name} />
          </span>
        ))}
      </span>
      <span className="nxw-replies-n">
        {replies.count} {replies.count === 1 ? "reply" : "replies"}
      </span>
      <span className="nxw-replies-last">
        Last reply {relativeTime(replies.lastAt)}
      </span>
    </button>
  );
}

function AuthorHovercard({
  author,
  isOperator,
  surfaceRole,
}: {
  author: NexusAuthorDetails;
  isOperator: boolean;
  surfaceRole: NexusSurfaceRole;
}) {
  const hasSession = Boolean(author.sessionId);
  const sidePlacement: NexusAuthorSidePlacement =
    surfaceRole === "side" ? "separate-pane" : "rail";
  const sideLabel =
    sidePlacement === "separate-pane"
      ? "Open in separate pane"
      : "Open to the side";
  return (
    <div className="nx-hovercard on">
      <div className="nx-hc-top">
        <span className="nx-hc-av" data-h={author.harness}>
          <Identicon name={author.name} />
        </span>
        <div className="nx-hc-id">
          <span className="nx-hc-name">{author.name}</span>
          <span className="nx-hc-sub">
            <HarnessBadge kind={isOperator ? "human" : author.harness} />
            {author.model ? <code>{author.model}</code> : null}
          </span>
        </div>
      </div>
      <div className="nx-hc-work">
        {author.currentWork ||
          author.summary ||
          (isOperator ? "Operator — steering the fleet" : "No recent activity")}
      </div>
      <div className="nx-hc-meta">
        <Presence on={isLivePresence(author.presence)} />
        {author.presence === "busy"
          ? "busy"
          : isLivePresence(author.presence)
            ? "online"
            : "offline"}{" "}
        · last seen {relativeTime(author.lastSeen)}
        {author.sessionId ? (
          <>
            {" "}
            · <code>{author.sessionId.slice(0, 10)}</code>
          </>
        ) : null}
      </div>
      <div className="nx-hc-actions">
        {hasSession ? (
          <>
            <button
              type="button"
              className="nx-hc-btn nx-hc-btn-primary"
              onClick={() => channelMessageActions.openAuthor(author.name)}
            >
              Open session
            </button>
            <button
              type="button"
              className="nx-hc-btn nx-hc-btn-ghost"
              onClick={() =>
                channelMessageActions.openAuthorToSide(
                  author.name,
                  sidePlacement,
                )
              }
            >
              {sideLabel}
            </button>
          </>
        ) : (
          <span className="nx-hc-btn nx-hc-btn-ghost nx-hc-btn-static">
            {isOperator ? "That's you" : "No live session"}
          </span>
        )}
      </div>
    </div>
  );
}

type NexusAuthorDetails = ChatItemAuthor & {
  harness: string;
  model: string | null;
  currentWork: string | null;
  summary: string | null;
  presence: string | null;
  lastSeen: number | null;
  sessionId: string | null;
};

type NexusRowDetails = {
  author: string;
  messageId: string;
  mode: ConversationMode;
  target: string;
  surfaceRole: NexusSurfaceRole;
  replies: NexusReplyDetails | null;
};

type NexusSurfaceRole = "main" | "side";

type NexusReplyDetails = {
  count: number;
  repliers: readonly string[];
  lastAt: number | null;
};

function nexusAuthorFromMetadata(
  metadata: Record<string, unknown> | undefined,
  author: ChatItemAuthor | null,
): NexusAuthorDetails | null {
  if (!author) return null;
  const raw = metadata?.author;
  const ext =
    raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  return {
    ...author,
    harness: stringValue(ext.harness) ?? author.kind ?? "other",
    model: stringValue(ext.model),
    currentWork: stringValue(ext.currentWork),
    summary: stringValue(ext.summary),
    presence: stringValue(ext.presence),
    lastSeen: numberValue(ext.lastSeen),
    sessionId: stringValue(ext.sessionId),
  };
}

function nexusRowFromMetadata(
  metadata: Record<string, unknown> | undefined,
  author: NexusAuthorDetails | null,
): NexusRowDetails {
  const raw = metadata?.nexus;
  const nexus =
    raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const repliesRaw = nexus.replies;
  const replies =
    repliesRaw && typeof repliesRaw === "object"
      ? replyDetails(repliesRaw as Record<string, unknown>)
      : null;
  return {
    author: author?.name ?? "",
    messageId: stringValue(nexus.messageId) ?? "",
    mode: conversationModeValue(nexus.mode),
    target: stringValue(nexus.target) ?? "",
    surfaceRole: nexus.surfaceRole === "side" ? "side" : "main",
    replies,
  };
}

function replyDetails(raw: Record<string, unknown>): NexusReplyDetails | null {
  const count = numberValue(raw.count);
  if (!count || count <= 0) return null;
  return {
    count,
    repliers: arrayOfStrings(raw.repliers),
    lastAt: numberValue(raw.lastAt),
  };
}

function dispatchReply(
  author: NexusAuthorDetails | null,
  nexus: NexusRowDetails,
) {
  if (!author?.name || !nexus.messageId) return;
  window.dispatchEvent(
    new CustomEvent("lens:nexus-reply", {
      detail: {
        messageId: nexus.messageId,
        author: author.name,
        mode: nexus.mode,
        target: nexus.target,
      },
    }),
  );
}

function relativeTime(ms: number | null): string {
  if (!ms) return "no activity yet";
  const diff = Date.now() - ms;
  const min = Math.round(diff / 60000);
  if (min < 1) return "just now";
  if (min < 60) return `${min}m ago`;
  const hours = Math.round(min / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

function conversationModeValue(value: unknown): ConversationMode {
  return value === "session" || value === "dm" ? value : "thread";
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function numberValue(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return null;
}

function arrayOfStrings(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (item): item is string => typeof item === "string" && item.length > 0,
  );
}

async function copyTextToClipboard(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }

  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "true");
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.select();
  document.execCommand("copy");
  textarea.remove();
}
