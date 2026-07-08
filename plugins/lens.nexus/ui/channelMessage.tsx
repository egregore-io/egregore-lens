import { useEffect, useState } from "react";
import { Check, Copy } from "lucide-react";
import { AssistantMarkdown } from "@/ui/features/chat/rendering/xmlRenderers";
import {
  ChatMessageItem,
  chatItemAuthorFromMetadata,
  type ChatItemAuthor,
} from "@/ui/features/chat/rows/ChatMessageItem";
import type { SpecialChatRowRendererProps } from "@/ui/features/chat/rendering/chatRenderTypes";
import { Identicon } from "./identicon";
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
  timestamp,
  role,
}: SpecialChatRowRendererProps) {
  const author = chatItemAuthorFromMetadata(metadata);
  const details = nexusAuthorFromMetadata(metadata, author);
  const nexus = nexusRowFromMetadata(metadata, details);
  const attachmentRefs = parseNexusAttachmentRefs(content);

  return (
    <div className="nx-channel-row-shell">
      <ChatMessageItem
        layout="flow"
        author={author}
        authorHover={
          details ? (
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
          <ChannelMessageSocial
            author={details}
            content={content}
            nexus={nexus}
          />
        }
        className="nxw-row"
        dataTestId="channel-message"
      >
        <div className="markdown-body u-min-w-0 nxw-markdown">
          <AssistantMarkdown content={content} layoutWidth={layoutWidth} />
        </div>
        <NexusAttachmentThumbs attachments={attachmentRefs} />
      </ChatMessageItem>
    </div>
  );
}

type NexusAttachmentRef = {
  label: string;
  path: string;
  thumbPath: string;
};

function NexusAttachmentThumbs({
  attachments,
}: {
  attachments: readonly NexusAttachmentRef[];
}) {
  if (!attachments.length) return null;
  return (
    <div className="nxw-attachments" aria-label="Nexus attachments">
      {attachments.map((attachment) => (
        <NexusAttachmentThumb
          attachment={attachment}
          key={`${attachment.path}:${attachment.thumbPath}`}
        />
      ))}
    </div>
  );
}

function NexusAttachmentThumb({
  attachment,
}: {
  attachment: NexusAttachmentRef;
}) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    setSrc(null);
    const bridge =
      typeof window !== "undefined" ? window.lensElectron : undefined;
    if (!bridge?.readToolImageThumbnail) return;
    bridge
      .readToolImageThumbnail(attachment.thumbPath)
      .then((dataUrl) => {
        if (!cancelled && dataUrl.startsWith("data:image/")) setSrc(dataUrl);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [attachment.thumbPath]);
  if (!src) return null;
  return (
    <a
      className="nxw-attachment"
      href={attachment.path}
      rel="noopener noreferrer"
      target="_blank"
      title={attachment.path}
    >
      <img
        alt={attachment.label}
        className="lens-chat-user-media-thumb"
        loading="lazy"
        src={src}
      />
      <span>{attachment.label}</span>
    </a>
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
        <Presence on={author.presence === "online"} />
        {author.presence === "online" ? "online" : "offline"} · last seen{" "}
        {relativeTime(author.lastSeen)}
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

export function parseNexusAttachmentRefs(
  content: string,
): readonly NexusAttachmentRef[] {
  const lines = content.split(/\r?\n/);
  const headerIndex = lines.findIndex((line) => line.trim() === "Attachments:");
  if (headerIndex < 0) return [];
  const refs: NexusAttachmentRef[] = [];
  for (let index = headerIndex + 1; index < lines.length; index += 1) {
    const match = /^-\s+(.+?):\s+(.+)$/.exec(lines[index]?.trim() ?? "");
    if (!match) continue;
    const thumbnailLine = lines[index + 1]?.trim() ?? "";
    const thumbMatch = /^thumbnail:\s+(.+)$/.exec(thumbnailLine);
    if (!thumbMatch) continue;
    refs.push({
      label: match[1].trim(),
      path: match[2].trim(),
      thumbPath: thumbMatch[1].trim(),
    });
    index += 1;
  }
  return refs;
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
