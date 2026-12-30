import { ConversationTools } from "./components/ConversationReplies";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@lens/plugin";
import { useRef, useContext, useState, type MouseEvent, type ReactNode } from "react";
import { Check, Copy, CornerUpLeft, Quote } from "lucide-react";
import { AssistantMarkdown } from "@/ui/features/chat/rendering/xmlRenderers";
import { DeliveryDoubleCheck } from "@/ui/features/chat/rows/DeliveryDoubleCheck";
import {
  NexusAttachmentCards,
  parseNexusAttachmentRefs,
  stripNexusAttachmentBlock,
} from "@/ui/features/chat/attachments/NexusAttachmentBlock";
import {
  useMessageAccessory,
  ChatMessageItem,
  chatItemAuthorFromMetadata,
  type ChatItemAuthor,
} from "@/ui/features/chat/rows/ChatMessageItem";
import type { SpecialChatRowRendererProps } from "@/ui/features/chat/rendering/chatRenderTypes";
import { ChatMessageReplyHeader, ChatMessageSegments } from "@/ui/features/chat/quotes/ChatQuoteCards";
import {
  listItemAnswerProof,
  layoutQuotedMessage,
  listItemRowProof,
  messageOwnText,
} from "@/ui/features/chat/quotes/chatQuotes";
import {
  ChatRowActionsContext,
  INERT_CHAT_ROW_ACTIONS,
  parseReplyMessage,
} from "@/ui/features/chat/quotes/chatReplies";
import { CHAT_ROW_ATTRIBUTE } from "@/ui/features/chat/quotes/messageSelection";
import {
  LIST_ITEM_REPLY_COMPONENTS,
  ListItemReplyBlock,
  ListItemReplyScope,
} from "@/ui/features/chat/quotes/ListItemReply";
import { PeekFor } from "@/ui/features/references/chips/kindChips";
import { OperatorFace, type OperatorAvatar } from "@/ui/design/primitives/display";
import { useOperatorProfile } from "@/stores/extensions/operatorProfile";
import { classifyDeliveryFailure } from "./deliveryFailureReason";
import {
  beginDeliveryResend,
  collectResendIds,
  completeDeliveryResend,
  isCertainResendRefusal,
  markDeliveryResendUncertain,
  rollbackDeliveryResend,
  useDeliveryResendState,
} from "./resentDeliveryStore";
import { Identicon } from "./identicon";
import type { ConversationMode } from "./runtime";

export const NEXUS_CHANNEL_MESSAGE_KIND = "channel_message";

function sentenceCase(text: string): string {
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : text;
}

/** "Not delivered", naming who it did not reach when that is known. */
function notDeliveredLabel(recipient: unknown): string {
  const who = typeof recipient === "string" ? recipient.trim() : "";
  return who ? `Not delivered to ${who}` : "Not delivered";
}

function ChannelAvatar({
  author,
  operatorAvatar,
  operatorId,
}: {
  author: ChatItemAuthor | null;
  operatorAvatar?: OperatorAvatar | null;
  operatorId?: string | null;
}) {
  const name = author?.name ?? "?";
  if (operatorId && (author?.id === operatorId || operatorAvatar)) {
    return (
      <span className="nx-channel-avatar" data-author-kind={author?.kind}>
        <OperatorFace avatar={operatorAvatar} identityId={operatorId} name={name} size={24} />
      </span>
    );
  }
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
  const rowActions = useContext(ChatRowActionsContext);
  // A DM held for an away peer (outgoingWaiting "peer") reads as the Gateway's
  // reason; a queued DM that could not go reads Not delivered with its error.
  const notDelivered = role === "user" && metadata?.deliveryStatus === "not_delivered";
  const outgoingStatus = role === "user"
    ? (notDelivered ? "not_delivered" : metadata?.outgoingStatus)
    : undefined;
  const peerWaiting = outgoingStatus === "sent" && metadata?.outgoingWaiting === "peer";
  const outgoingRowId = typeof metadata?.outgoingRowId === "string" ? metadata.outgoingRowId : null;
  const outgoingTier = typeof metadata?.outgoingTier === "string" ? metadata.outgoingTier : undefined;
  // Grey checkmarks: single check (✓) = sent, one overlapping double check = in context (PACT recorded).
  const rawReason = notDelivered ? metadata?.deliveryReason : metadata?.outgoingReason;
  const rawErrorCode = notDelivered && typeof metadata?.deliveryErrorCode === "string"
    ? metadata.deliveryErrorCode
    : null;
  const deliveryRecipient = typeof metadata?.deliveryRecipient === "string"
    ? metadata.deliveryRecipient.trim() || null
    : null;
  const failureInfo = notDelivered
    ? classifyDeliveryFailure({
        error: rawErrorCode,
        reason: typeof rawReason === "string" ? rawReason : null,
        recipient: deliveryRecipient,
      })
    : null;
  const peerWaitingLabel = peerWaiting
    ? sentenceCase((typeof rawReason === "string" && rawReason.trim()) || "Waiting for the remote machine")
    : null;
  const { snapshot: operatorProfileSnap } = useOperatorProfile();
  const operatorProfile = operatorProfileSnap.connected ? operatorProfileSnap.profile : null;
  const rawAuthor = chatItemAuthorFromMetadata(metadata);
  const isLocalOperatorAuthor = Boolean(
    operatorProfile &&
    rawAuthor &&
    (rawAuthor.id === operatorProfile.id ||
      (role === "user" &&
        rawAuthor.kind === "human" &&
        (!rawAuthor.id ||
          rawAuthor.id === operatorProfile.id ||
          rawAuthor.name.trim().toLowerCase() === operatorProfile.internalName.trim().toLowerCase() ||
          rawAuthor.name.trim().toLowerCase() === "operator" ||
          rawAuthor.name.trim().toLowerCase() === "you"))),
  );
  const author: ChatItemAuthor | null =
    isLocalOperatorAuthor && rawAuthor && operatorProfile
      ? { ...rawAuthor, id: operatorProfile.id, name: operatorProfile.name }
      : rawAuthor;
  // A-171: at rest channel rows show avatar, name, and time only; kind,
  // harness, and session id live in the agent hover card.
  const quietAuthor = author ? { id: author.id, name: author.name } : null;
  const details = nexusAuthorFromMetadata(metadata, author);
  const nexus = nexusRowFromMetadata(metadata, details);
  const attachmentRefs = parseNexusAttachmentRefs(content);
  const { reply, body: afterReply } = parseReplyMessage(
    stripNexusAttachmentBlock(content),
  );
  // Every quote block shows as its own quote card, in place, with the
  // author's words between them in order.
  const { segments, body: visibleContent, leadingQuotesOnly } = layoutQuotedMessage(afterReply);
  const controls = useMessageAccessory(visibleContent,
    !streaming && role === "assistant" && author?.kind === "agent", role, author?.kind);
  const accessory = controls?.action;
  const rawNexusMeta = metadata?.nexus && typeof metadata.nexus === "object"
    ? (metadata.nexus as Record<string, unknown>)
    : null;
  const resendIds = collectResendIds([
    nexus.producerMessageId,
    typeof rawNexusMeta?.producerMessageId === "string" ? rawNexusMeta.producerMessageId : null,
    nexus.messageId,
    outgoingRowId,
    typeof metadata?.messageId === "string" ? metadata.messageId : null,
  ]);
  const primaryOriginalId = resendIds[0] ?? null;
  const recipientAgentId =
    typeof rawNexusMeta?.targetAgentId === "string" && rawNexusMeta.targetAgentId.trim()
      ? rawNexusMeta.targetAgentId.trim()
      : null;
  const authoritativeResent =
    typeof metadata?.resentByMessageId === "string" &&
    metadata.resentByMessageId.trim().length > 0;
  const sharedResendState = useDeliveryResendState(resendIds);
  const [localResendState, setLocalResendState] = useState<"idle" | "sending" | "sent" | "uncertain">("idle");
  const resendState = authoritativeResent
    ? "sent"
    : resendIds.length > 0
      ? sharedResendState
      : localResendState;
  const sentAgain = resendState === "sent";
  const sendingAgain = resendState === "sending";
  const resendUncertain = resendState === "uncertain";
  const hasRichContent =
    attachmentRefs.length > 0 ||
    reply !== null ||
    segments.some((segment) => segment.kind === "quote") ||
    (Array.isArray(metadata?.mediaRefs) && metadata.mediaRefs.length > 0) ||
    (Array.isArray(metadata?.attachments) && metadata.attachments.length > 0);
  const effectiveLabelKind = resendUncertain ? "uncertain" : (failureInfo?.labelKind ?? "not_delivered");
  const outgoingLabel = sentAgain && notDelivered
    ? "Sent again"
    : sendingAgain && notDelivered
      ? "Sending…"
      : peerWaitingLabel ?? (outgoingStatus === "sending" ? "Sending…"
        : outgoingStatus === "delivered" ? "Delivered"
          : outgoingStatus === "unconfirmed" ? "Unconfirmed"
            : outgoingStatus === "failed" ? "Failed"
              : outgoingStatus === "not_delivered"
                ? (effectiveLabelKind === "uncertain"
                    ? "Not sure that it arrived"
                    : effectiveLabelKind === "waiting"
                      ? "Waiting to deliver"
                      : notDeliveredLabel(metadata?.deliveryRecipient))
                : null);
  const outgoingIsCheckmark = !peerWaiting && (outgoingStatus === "sent" || outgoingStatus === "in_context");
  const outgoingCheckGlyph = outgoingStatus === "in_context" ? <DeliveryDoubleCheck /> : "✓";
  const outgoingCheckAriaLabel = outgoingStatus === "in_context"
    ? "In context"
    : outgoingTier === "proxy" ? "Model received" : "Sent";
  const outgoingReason = (sentAgain || sendingAgain) && notDelivered
    ? undefined
    : resendUncertain && notDelivered
      ? (deliveryRecipient
          ? `we couldn't confirm whether ${deliveryRecipient} got this`
          : "we couldn't confirm whether it was delivered")
      : !peerWaiting && failureInfo
        ? failureInfo.reason
        : !peerWaiting && typeof rawReason === "string" && rawReason.trim()
          ? rawReason.trim()
          : undefined;
  const [confirmingResend, setConfirmingResend] = useState(false);
  const [sendAgainError, setSendAgainError] = useState<string | null>(null);
  const resendPolicy = resendUncertain ? "confirm_resend" : (failureInfo?.resendPolicy ?? "none");
  const canSendAgain =
    !readOnly &&
    !sentAgain &&
    !sendingAgain &&
    !hasRichContent &&
    outgoingStatus === "not_delivered" &&
    resendPolicy !== "none" &&
    Boolean(rowActions.resendMessage);
  const runSendAgain = async () => {
    if (sendingAgain || sentAgain) return;
    setConfirmingResend(false);
    setSendAgainError(null);
    if (resendIds.length > 0) {
      beginDeliveryResend(resendIds);
    } else {
      setLocalResendState("sending");
    }
    try {
      const resendContext = primaryOriginalId
        ? {
            originalMessageId: primaryOriginalId,
            originalIds: resendIds,
            recipient: deliveryRecipient ?? (typeof rawNexusMeta?.target === "string" ? rawNexusMeta.target : null),
            ...(recipientAgentId ? { recipientAgentId } : {}),
          }
        : undefined;
      await rowActions.resendMessage?.(content, resendContext);
      if (resendIds.length > 0) {
        completeDeliveryResend(resendIds);
      } else {
        setLocalResendState("sent");
      }
    } catch (error) {
      if (isCertainResendRefusal(error)) {
        if (resendIds.length > 0) {
          rollbackDeliveryResend(resendIds);
        } else {
          setLocalResendState("idle");
        }
        setSendAgainError(
          error instanceof Error && error.message.trim()
            ? error.message.trim()
            : "Could not send message again.",
        );
      } else {
        if (resendIds.length > 0) {
          markDeliveryResendUncertain(resendIds);
        } else {
          setLocalResendState("uncertain");
        }
      }
    }
  };
  const handleSendAgainClick = canSendAgain
    ? () => {
        if (resendPolicy === "confirm_resend" && !confirmingResend) {
          setConfirmingResend(true);
          return;
        }
        void runSendAgain();
      }
    : undefined;
  const outgoingTooltip = outgoingReason
    ?? peerWaitingLabel
    ?? (outgoingStatus === "in_context"
      ? `In context${outgoingTier ? ` · confirmed by ${outgoingTier}` : ""}`
      : outgoingTier
        ? `Confirmed by ${outgoingTier}`
        : outgoingStatus === "sent"
          ? "Sent"
          : undefined);
  // An agent's whole post in a channel or a DM may offer a reply per list
  // item; anything unproved renders as before. A post that may become
  // answerable always draws through the reply overrides, which show buttons
  // only once its sender is proved by the Gateway-bound roster and the chat
  // has a chat bar and a bound source visit, so none of those arriving
  // redraws the text.
  const drawProof = leadingQuotesOnly ? listItemRowProof({ role, metadata, streaming }) : null;
  const replyProof = drawProof ? listItemAnswerProof({ role, metadata, streaming }) : null;
  return (
    <div className="nx-channel-row-shell">
      <ChatMessageItem
        layout="flow"
        author={quietAuthor}
        renderAuthorName={
          author && !readOnly
            ? (nameNode) => (
                <PeekFor person={{ name: author.name }} openOnClick>
                  {nameNode}
                </PeekFor>
              )
            : undefined
        }
        timestamp={timestamp}
        avatar={
          <ChannelAvatar
            author={author}
            operatorAvatar={isLocalOperatorAuthor ? operatorProfile?.avatar : undefined}
            operatorId={isLocalOperatorAuthor ? operatorProfile?.id : undefined}
          />
        }
        actions={
          readOnly ? accessory : <ChannelMessageSocial
            accessory={accessory}
            author={details}
            content={content}
            nexus={nexus}
            streaming={streaming === true}
          />
        }
        className="nxw-row"
        dataTestId="channel-message"
      >
        <ChatMessageReplyHeader reply={reply} />
        <ChatMessageSegments
          segments={segments}
          renderText={(text) =>
            text ? (
              <div className="markdown-body u-min-w-0 nxw-markdown lens-chat-segment-text">
                {drawProof ? (
                  <ListItemReplyScope
                    paragraph={controls?.paragraphs?.p}
                    messageId={replyProof?.messageId ?? ""}
                    original={content}
                    visible={text}
                  >
                    <AssistantMarkdown
                      BlockComponent={ListItemReplyBlock}
                      components={controls?.paragraphs ? { ...controls.paragraphs, ...LIST_ITEM_REPLY_COMPONENTS } : LIST_ITEM_REPLY_COMPONENTS}
                      content={text}
                      layoutWidth={layoutWidth}
                    />
                  </ListItemReplyScope>
                ) : (
                  <AssistantMarkdown
                    components={controls?.paragraphs}
                    content={text}
                    layoutWidth={layoutWidth}
                  />
                )}
              </div>
            ) : null}
        />
        <NexusAttachmentCards attachments={attachmentRefs} />
        {outgoingLabel || outgoingIsCheckmark ? (
          <div
            className="lens-chat-user-delivery-status"
            data-delivery-status={outgoingStatus}
            data-delivery-tier={outgoingTier}
            role="status"
            title={outgoingTooltip}
          >
            {outgoingIsCheckmark ? (
              <span className="lens-chat-user-delivery-check" aria-label={outgoingCheckAriaLabel}>
                {outgoingCheckGlyph}
              </span>
            ) : (
              <span className="lens-chat-user-delivery-label">
                {outgoingLabel}{outgoingReason ? ` · ${outgoingReason}` : ""}
              </span>
            )}
            {handleSendAgainClick && !confirmingResend ? (
              <button
                type="button"
                className="lens-chat-user-resend-btn"
                disabled={sendingAgain}
                onClick={handleSendAgainClick}
              >
                {sendingAgain ? "Sending…" : "Send again"}
              </button>
            ) : null}
            {handleSendAgainClick && confirmingResend ? (
              <>
                <span className="lens-chat-user-delivery-label">
                  {deliveryRecipient ? `${deliveryRecipient} may have it already. Send it anyway?` : "They may have it already. Send it anyway?"}
                </span>
                <button
                  type="button"
                  className="lens-chat-user-resend-btn"
                  disabled={sendingAgain}
                  onClick={() => void runSendAgain()}
                >
                  {sendingAgain ? "Sending…" : "Send anyway"}
                </button>
                <button
                  type="button"
                  className="lens-chat-user-resend-btn"
                  disabled={sendingAgain}
                  onClick={() => setConfirmingResend(false)}
                >
                  Cancel
                </button>
              </>
            ) : null}
            {!readOnly && outgoingStatus === "failed" && metadata?.outgoingRetryable === true && outgoingRowId && rowActions.retryOutgoing ? (
              <button type="button" className="lens-chat-user-resend-btn" onClick={() => void rowActions.retryOutgoing?.(outgoingRowId)}>
                Retry
              </button>
            ) : null}
            {!readOnly && (outgoingStatus === "failed" || outgoingStatus === "unconfirmed") && outgoingRowId && rowActions.dismissOutgoing ? (
              <button type="button" className="lens-chat-user-resend-btn" onClick={() => void rowActions.dismissOutgoing?.(outgoingRowId)}>
                Dismiss
              </button>
            ) : null}
          </div>
        ) : null}
        {sendAgainError ? (
          <div className="lens-chat-user-delivery-error" role="alert">
            {sendAgainError}
          </div>
        ) : null}
      </ChatMessageItem>
    </div>
  );
}

function ChannelMessageSocial({
  accessory,
  author,
  content,
  nexus,
  streaming,
}: {
  accessory: ReactNode;
  author: NexusAuthorDetails | null;
  content: string;
  nexus: NexusRowDetails;
  streaming: boolean;
}) {
  const rowActions = useContext(ChatRowActionsContext);
  const producerId = nexus.producerMessageId;
  const tools = useContext(ConversationTools);
  const root = useRef<HTMLDivElement>(null);
  const rowKey = () => root.current?.closest(`[${CHAT_ROW_ATTRIBUTE}]`)?.getAttribute(CHAT_ROW_ATTRIBUTE);
  const excerpt = messageOwnText(parseReplyMessage(stripNexusAttachmentBlock(content)).body);
  const openReplies = producerId && tools?.showReplies ? () => {
    const key = rowKey();
    tools.showReplies?.({ id: producerId, author: author?.name ?? nexus.author, text: excerpt,
      count: nexus.replies?.count ?? 0, reply: canReply && key ? () => reply(key) : undefined });
  } : undefined;
  const hasActions = rowActions !== INERT_CHAT_ROW_ACTIONS && !streaming;
  const canReply = hasActions && nexus.mode === "thread" &&
    rowActions.messageAction === "reply" && Boolean(producerId && nexus.target);
  const canQuote = hasActions && nexus.mode === "dm" && rowActions.messageAction === "quote";
  const [reacted, setReacted] = useState(false);
  const [copied, setCopied] = useState(false);
  const copyMessage = async () => {
    await copyTextToClipboard(content);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1400);
  };
  const reply = (rowId: string | null | undefined) => {
    if (!canReply || !producerId) return;
    if (!rowId) return;
    rowActions.replyToRow(rowId, {
      messageId: producerId,
      author: author?.name ?? nexus.author,
      authorKind: author?.kind === "human" ? "human" : "agent",
      excerpt,
    });
  };
  const handleQuote = (event: MouseEvent<HTMLButtonElement>) => {
    const rowId = event.currentTarget
      .closest(`[${CHAT_ROW_ATTRIBUTE}]`)
      ?.getAttribute(CHAT_ROW_ATTRIBUTE);
    if (rowId && canQuote) {
      rowActions.quoteRow(rowId);
    }
  };
  return (
    <div className="nxw-content" ref={root}>
      {nexus.mode === "thread" && nexus.replies ? (
        <ReplyIndicator replies={nexus.replies} open={openReplies} />
      ) : null}
      {reacted ? (
        <div className="nxw-reactbar">
          <span className="nxw-react">
            <span>✓</span> 1
          </span>
        </div>
      ) : null}
      <div className="nxw-actions" data-has-voice={accessory ? "true" : undefined}>
        {accessory}
        {canReply ? <button
          type="button"
          className="nxw-act"
          data-nx-reply={author?.name ?? ""}
          title="Reply"
          aria-label="Reply to message"
          onClick={() => reply(rowKey())}
        >
          <CornerUpLeft className="nxw-act-icon" aria-hidden="true" />
        </button> : null}
        {canQuote ? (
          <button
            type="button"
            className="nxw-act"
            data-nx-quote={nexus.messageId}
            title="Quote"
            aria-label="Quote message"
            onClick={handleQuote}
          >
            <Quote className="nxw-act-icon" aria-hidden="true" />
          </button>
        ) : null}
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
          data-nx-react={author?.name ?? ""}
          title="Add reaction"
          aria-label="Add reaction"
          onClick={() => setReacted((value) => !value)}
        >
          +
        </button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button type="button" className="nxw-act" data-nx-more="1" title="More actions" aria-label="More actions">⋯</button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {canReply && <DropdownMenuItem onSelect={() => reply(rowKey())}>Reply</DropdownMenuItem>}
            {canQuote && <DropdownMenuItem onSelect={() => { const key = rowKey(); if (key) rowActions.quoteRow(key); }}>Quote</DropdownMenuItem>}
            {nexus.replies && openReplies && <DropdownMenuItem onSelect={openReplies}>View replies</DropdownMenuItem>}
            <DropdownMenuItem onSelect={() => void copyMessage()}>Copy message</DropdownMenuItem>
            {tools?.brief && <DropdownMenuItem onSelect={tools.brief}>Open thread brief</DropdownMenuItem>}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
  );
}

function ReplyIndicator({
  replies, open,
}: {
  open?: () => void;
  replies: NexusReplyDetails;
}) {
  const Tag = open ? "button" : "div";
  return (
    <Tag className="nxw-replies" onClick={open} type={open ? "button" : undefined}>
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
    </Tag>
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
  producerMessageId: string | null;
  mode: ConversationMode | null;
  target: string;
  replies: NexusReplyDetails | null;
};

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
  const messageId = stringValue(nexus.messageId);
  const producerMessageId = stringValue(nexus.producerMessageId);
  return {
    author: author?.name ?? "",
    messageId: messageId ?? "",
    producerMessageId: producerMessageId === messageId ? producerMessageId : null,
    mode: conversationModeValue(nexus.mode),
    target: stringValue(nexus.target) ?? "",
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

function conversationModeValue(value: unknown): ConversationMode | null {
  return value === "thread" || value === "session" || value === "dm" ? value : null;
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
