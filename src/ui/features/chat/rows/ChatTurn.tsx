import { CopySign } from "@/ui/design/motion/CopyWords";
import { Swaps } from "@/ui/design/motion/Swaps";
import { beginsNow, readyWords, WordFade } from "@/ui/design/motion/wordFade";
import { withoutLookedAt } from "@/lib/lookedAt";
import {
  useMessageAccessory,
  ChatMessageItem,
  chatItemAuthorFromMetadata,
} from "./ChatMessageItem";
import { memo, useContext, useLayoutEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { Ellipsis, Pencil, Quote, Undo2 } from "lucide-react";
import { RetryConfirmation } from "../RetryConfirmation";
import { DeliveryDoubleCheck } from "./DeliveryDoubleCheck";
import { humanErrorMessage } from "@/lib/humanErrors";
import { IconButton, Spinner } from "@/ui/design/primitives";
import type { ChatKind, ChatRenderKind, ChatXmlKind } from "@/lib/types";
import {
  getSpecialChatRowRenderer,
  resolveChatRenderRoute,
} from "../rendering/chatRenderRegistry";
import {
  AssistantMarkdown,
  isPositivelySettledMarkdown,
  type AssistantMarkdownComponents,
} from "../rendering/xmlRenderers";
import { ChatImageThumbnail } from "@/ui/features/chat/attachments/ChatImageThumbnail";
import {
  imageMediaRefsFromMetadata,
  type ChatImageMediaRef,
} from "@/ui/features/chat/attachments/chatImageMedia";
import {
  mediaGalleryImage,
  useChatImageGalleryOpener,
} from "@/ui/features/chat/attachments/chatGalleryImages";
import {
  NexusAttachmentCards,
  parseNexusAttachmentRefs,
  stripNexusAttachmentBlock,
  type NexusAttachmentRef,
} from "@/ui/features/chat/attachments/NexusAttachmentBlock";
import { ChatMessageReplyHeader, ChatMessageSegments } from "../quotes/ChatQuoteCards";
import {
  listItemAnswerProof,
  listItemRowProof,
  layoutQuotedMessage,
  type ChatMessageSegment,
} from "../quotes/chatQuotes";
import {
  ChatRowActionsContext,
  INERT_CHAT_ROW_ACTIONS,
  parseReplyMessage,
  type ParsedChatReply,
} from "../quotes/chatReplies";
import { CHAT_ROW_ATTRIBUTE } from "../quotes/messageSelection";
import {
  LIST_ITEM_REPLY_COMPONENTS,
  ListItemReplyBlock,
  ListItemReplyScope,
} from "../quotes/ListItemReply";
import { ChatFileSourceAgentContext, chatRowSourceAgent } from "@/ui/workbench/routing/openChatFile";
import { ReferenceBudget } from "@/ui/features/references/ReferenceBudget";
import { ReferenceText } from "@/ui/features/references/ReferenceLink";
import { OperatorChatTranscript } from "../rendering/operatorCodeRun";
import "./rows.css";
import "./phoneChat.css";
import { usePhonePreview } from "@/lib/phoneHistory";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { PhoneSheet } from "@/ui/design/primitives/PhoneSheet";

// User turns render as right-aligned filled bubbles; assistant turns
// render as plain markdown-shaped text on the left. Memoized so streamed
// tokens don't force every prior turn to re-render.
interface Props {
  role: string;
  content: string;
  timestamp?: number | null;
  metadata?: Record<string, unknown>;
  auxiliarySurface?: string | null;
  chatKind?: ChatKind | null;
  renderKind?: ChatRenderKind | null;
  xmlKind?: ChatXmlKind | null;
  layoutWidth?: number;
  // True for the live token-streamed assistant row. Used to suppress
  // turn actions while the text is still changing.
  streaming?: boolean;
  /** Stays the same for as long as this is the same piece of the chat. */
  rowId?: string;
  preview?: boolean;
  /** Draws a part of the agent's text; `draw` is how this row draws plain text. */
  drawText?: (text: string, draw: (text: string) => ReactNode) => ReactNode;
  /** Between the text and the buttons. */
  below?: ReactNode;
  terminalStatus?: "error" | null;
  terminalError?: string | null;
  reasoningDurationMs?: number | null;
  panelDragging?: boolean;
  assistantMarkdownComponents?: AssistantMarkdownComponents;
  assistantMarkdownTransform?: (content: string) => string;
  rewindDisabled?: boolean;
  rewindDisabledReason?: string;
  branchDisabled?: boolean;
  branchDisabledReason?: string;
  messageOrdinal?: number;
  messageId?: string;
  onBranch?: () => Promise<void>;
  onEdit?: () => Promise<void>;
  onUndo?: () => Promise<void>;
  onBranchFromMessage?: (messageOrdinal: number, messageId: string) => Promise<void>;
  onEditFromMessage?: (messageOrdinal: number, messageId: string, content: string) => Promise<void>;
  onUndoFromMessage?: (messageOrdinal: number) => Promise<void>;
}

function ChatTurnImpl({
  role,
  content,
  timestamp,
  metadata,
  auxiliarySurface,
  chatKind,
  renderKind,
  xmlKind,
  layoutWidth,
  streaming,
  rowId,
  preview,
  drawText,
  below,
  terminalStatus,
  terminalError,
  reasoningDurationMs,
  panelDragging: _panelDragging,
  assistantMarkdownComponents,
  assistantMarkdownTransform,
  rewindDisabled = false,
  rewindDisabledReason,
  branchDisabled = rewindDisabled,
  branchDisabledReason,
  messageOrdinal,
  messageId,
  onBranch,
  onEdit,
  onUndo,
  onBranchFromMessage,
  onEditFromMessage,
  onUndoFromMessage,
}: Props) {
  const branchAction = streaming
    ? undefined
    : (onBranch ??
      (onBranchFromMessage && messageOrdinal !== undefined && messageId !== undefined
        ? () => onBranchFromMessage(messageOrdinal, messageId)
        : undefined));
  const editAction = streaming
    ? undefined
    : (onEdit ??
      (onEditFromMessage && messageOrdinal !== undefined && messageId !== undefined
        ? () => onEditFromMessage(messageOrdinal, messageId, content)
        : undefined));
  const undoAction = streaming
    ? undefined
    : (onUndo ??
      (onUndoFromMessage && messageOrdinal !== undefined
        ? () => onUndoFromMessage(messageOrdinal)
        : undefined));
  const isPeerConversationCopy =
    chatKind === "peer_chat" &&
    (renderKind === "user_message" || renderKind === "assistant_message");
  const route = resolveChatRenderRoute({
    role,
    content,
    auxiliarySurface,
    renderKind,
    xmlKind,
  });
  const SpecialRenderer = getSpecialChatRowRenderer({
    role,
    content,
    auxiliarySurface,
    renderKind: route.renderKind,
    xmlKind: route.xmlKind,
  });
  const rowActions = useContext(ChatRowActionsContext);
  const operatorTranscript = useContext(OperatorChatTranscript);
  const operatorCodeRun =
    role === "assistant" && !isPeerConversationCopy && !auxiliarySurface &&
    !streaming && terminalStatus !== "error" ? operatorTranscript : null;
  const canQuote = rowActions !== INERT_CHAT_ROW_ACTIONS && rowActions.messageAction === "quote" && !streaming;
  const resolveClickedRowId = (event: MouseEvent<HTMLElement>): string | null =>
    event.currentTarget.closest(`[${CHAT_ROW_ATTRIBUTE}]`)?.getAttribute(CHAT_ROW_ATTRIBUTE) ?? null;
  const quoteAction = canQuote
    ? (event: MouseEvent<HTMLElement>) => {
        const rowId = resolveClickedRowId(event);
        if (rowId) rowActions.quoteRow(rowId);
      }
    : undefined;

  const attachmentRefs = parseNexusAttachmentRefs(content);
  // Leading whole-message Reply header renders separately above any Quote cards.
  const { reply, body: afterReply } = parseReplyMessage(
    stripNexusAttachmentBlock(content),
  );
  // Every Lens quote renders as its own quote card, in place, with the
  // author's words between them in order.
  const { segments, body: visibleContent, leadingQuotesOnly } = layoutQuotedMessage(afterReply);
  const author = chatItemAuthorFromMetadata(metadata);
  const controls = useMessageAccessory(visibleContent,
    !SpecialRenderer && !streaming && role === "assistant" &&
    (!metadata?.author || author?.kind === "agent"), role, author?.kind);
  // An assistant row always draws its body, empty or not (a live row starts empty).
  const assistantSegments: ChatMessageSegment[] = segments.some((segment) => segment.kind === "text")
    ? segments
    : [...segments, { kind: "text", text: "" }];
  // An agent's settled message in its own session lane may offer a reply per
  // authored block (chatQuotes.listItemRowProof); anything unproved renders as
  // before. Its text is complete, so it is parsed as written, section by
  // section, which is how the reply overrides find each item's source.
  const replyRow = role === "assistant" && !streaming && !SpecialRenderer && leadingQuotesOnly
    ? listItemRowProof({ role, metadata, streaming })
    : null;
  const replyProof = replyRow ? listItemAnswerProof({ role, metadata, streaming }) : null;
  if (SpecialRenderer) {
    return (
      <SpecialRenderer
        role={role}
        content={content}
        layoutWidth={layoutWidth}
        streaming={streaming}
        reasoningDurationMs={reasoningDurationMs}
        metadata={metadata}
        timestamp={timestamp ?? undefined}
      />
    );
  }
  const accessory = controls?.action;
  if (role === "user") {
    const outgoing = metadata?.outgoingStatus;
    const outgoingStatus = outgoing === "sending" || outgoing === "sent" || outgoing === "in_context" ||
      outgoing === "delivered" || outgoing === "unconfirmed" || outgoing === "failed" ? outgoing : undefined;
    const outgoingWaiting = metadata?.outgoingWaiting === "compacting" || metadata?.outgoingWaiting === "busy" ||
      metadata?.outgoingWaiting === "harness_queued" || metadata?.outgoingWaiting === "peer"
      ? metadata.outgoingWaiting
      : undefined;
    const outgoingTier = typeof metadata?.outgoingTier === "string" ? metadata.outgoingTier : undefined;
    const deliveryStatus =
      metadata?.deliveryStatus === "not_delivered" ? "not_delivered" : undefined;
    const reason = deliveryStatus ? metadata?.deliveryReason : metadata?.outgoingReason;
    const deliveryReason = typeof reason === "string" ? reason.trim() || undefined : undefined;
    const deliveryRecipient = deliveryStatus && typeof metadata?.deliveryRecipient === "string"
      ? metadata.deliveryRecipient.trim() || undefined
      : undefined;
    const retryId = typeof metadata?.outgoingRowId === "string" ? metadata.outgoingRowId : null;
    const retryAction = !deliveryStatus && (outgoingStatus === "failed" || outgoingStatus === "unconfirmed") &&
      metadata?.outgoingRetryable === true && retryId && rowActions.retryOutgoing
        ? () => Promise.resolve(rowActions.retryOutgoing!(retryId))
        : undefined;
    const dismissAction = !deliveryStatus &&
      (outgoingStatus === "failed" || outgoingStatus === "unconfirmed") &&
      retryId && rowActions.dismissOutgoing
        ? () => Promise.resolve(rowActions.dismissOutgoing!(retryId))
        : undefined;
    const resendAction =
      deliveryStatus === "not_delivered" && rowActions.resendMessage
        ? () => Promise.resolve(rowActions.resendMessage!(content))
        : undefined;
    return (
      <ChatMessageItem layout="bubble-end" author={author}>
        <UserBubble
          content={visibleContent}
          reply={reply}
          segments={segments}
          nexusAttachmentRefs={attachmentRefs}
          mediaRefs={imageMediaRefsFromMetadata(metadata)}
          timestamp={timestamp}
          peerConversationCopy={isPeerConversationCopy}
          deliveryStatus={deliveryStatus}
          deliveryReason={deliveryReason}
          deliveryRecipient={deliveryRecipient}
          outgoingStatus={outgoingStatus}
          outgoingWaiting={outgoingWaiting}
          outgoingTier={outgoingTier}
          rewindDisabled={rewindDisabled}
          rewindDisabledReason={rewindDisabledReason}
          editDisabled={branchDisabled}
          editDisabledReason={branchDisabledReason}
          onQuote={quoteAction}
          onCopy={() => copyTextToClipboard(withoutLookedAt(content))}
          onEdit={editAction}
          resendKey={retryAction || resendAction
            ? JSON.stringify([retryId, messageId, messageOrdinal, deliveryRecipient, deliveryStatus, outgoingStatus, content])
            : undefined}
          onResend={retryAction ?? resendAction}
          onDismiss={dismissAction}
          retryInPlace={Boolean(retryAction) && outgoingStatus === "failed"}
        />
      </ChatMessageItem>
    );
  }
  const tagsAsWritten = drawText ? true : undefined;
  // A row can hold several pieces of plain text, with cards between them.
  let piece = 0;
  const drawPlain = (text: string) => {
    const transformed = assistantMarkdownTransform ? assistantMarkdownTransform(text) : text;
    return (
      <SegmentText streaming={streaming === true || metadata?.markdownSettled === false} id={rowId && `${rowId}/${piece++}`} began={timestamp}>
        {streaming ? (
          <StreamingAssistantText
            components={assistantMarkdownComponents}
            content={transformed}
            unknownTagsAsText={tagsAsWritten}
          />
        ) : replyRow ? (
          <ListItemReplyScope
            paragraph={assistantMarkdownComponents?.p ?? controls?.paragraphs?.p}
            messageId={replyProof?.messageId ?? ""}
            original={content}
            visible={transformed}
          >
            <AssistantMarkdown
              BlockComponent={ListItemReplyBlock}
              operatorCodeRun={operatorCodeRun}
              components={{ ...controls?.paragraphs, ...assistantMarkdownComponents, ...LIST_ITEM_REPLY_COMPONENTS }}
              content={transformed}
              layoutWidth={layoutWidth}
              parseIncompleteMarkdown={false}
              unknownTagsAsText={tagsAsWritten}
            />
          </ListItemReplyScope>
        ) : (
          <AssistantMarkdown
            operatorCodeRun={operatorCodeRun}
            components={controls?.paragraphs ? { ...controls.paragraphs, ...assistantMarkdownComponents } : assistantMarkdownComponents}
            content={transformed}
            layoutWidth={layoutWidth}
            mode={isPositivelySettledMarkdown(metadata) ? "static" : undefined}
            parseIncompleteMarkdown={!isPositivelySettledMarkdown(metadata)}
            unknownTagsAsText={tagsAsWritten}
          />
        )}
      </SegmentText>
    );
  };
  return (
    <ChatMessageItem
      layout="bubble-start"
      author={author}
      className={`lens-chat-turn lens-chat-turn-assistant u-stack u-gap-1 ${
        isPeerConversationCopy ? "lens-chat-turn-peer-context" : ""
      }`}
      actions={preview ? (
        // Reserve the settled controls' height without exposing any actions.
        <div className="lens-chat-action-row" />
      ) : (
        <TurnActionRow
          accessory={accessory}
          timestamp={timestamp}
          disabled={rewindDisabled}
          disabledReason={rewindDisabledReason}
          branchDisabled={branchDisabled}
          branchDisabledReason={branchDisabledReason}
          onQuote={quoteAction}
          onCopy={() => copyTextToClipboard(withoutLookedAt(content))}
          onBranch={branchAction}
          onUndo={undoAction}
        />
      )}
    >
      <ChatFileSourceAgentContext.Provider value={chatRowSourceAgent(role, metadata)}>
      <div
        data-terminal-status={terminalStatus ?? undefined}
        className="u-stack u-gap-1"
      >
      <ChatMessageReplyHeader reply={reply} />
      <ChatMessageSegments
        segments={assistantSegments}
        renderText={(whole) => (drawText ? drawText(whole, drawPlain) : drawPlain(whole))}
      />
      <NexusAttachmentCards attachments={attachmentRefs} />
      {terminalStatus === "error" ? (
        <div
          className="lens-chat-assistant-status"
          data-status="error"
          title={terminalError ?? undefined}
        >
          Response incomplete
        </div>
      ) : null}
      {below}
      </div>
      </ChatFileSourceAgentContext.Provider>
    </ChatMessageItem>
  );
}



function sameMetadataValue(a: unknown, b: unknown, depth = 0): boolean {
  if (Object.is(a, b)) return true;
  if (depth >= 5 || a === null || b === null || typeof a !== "object" || typeof b !== "object") {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!sameMetadataValue(a[i], b[i], depth + 1)) return false;
    }
    return true;
  }
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA);
  const keysB = Object.keys(objB);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(objB, key)) return false;
    if (!sameMetadataValue(objA[key], objB[key], depth + 1)) return false;
  }
  return true;
}

function areChatTurnPropsEqual(prev: Props, next: Props): boolean {
  return (
    prev.role === next.role &&
    prev.content === next.content &&
    prev.timestamp === next.timestamp &&
    sameMetadataValue(prev.metadata, next.metadata) &&
    prev.auxiliarySurface === next.auxiliarySurface &&
    prev.chatKind === next.chatKind &&
    prev.renderKind === next.renderKind &&
    prev.xmlKind === next.xmlKind &&
    prev.layoutWidth === next.layoutWidth &&
    prev.streaming === next.streaming &&
    prev.rowId === next.rowId &&
    prev.preview === next.preview &&
    prev.drawText === next.drawText &&
    prev.below === next.below &&
    prev.terminalStatus === next.terminalStatus &&
    prev.terminalError === next.terminalError &&
    prev.reasoningDurationMs === next.reasoningDurationMs &&
    prev.panelDragging === next.panelDragging &&
    prev.assistantMarkdownComponents === next.assistantMarkdownComponents &&
    prev.assistantMarkdownTransform === next.assistantMarkdownTransform &&
    prev.rewindDisabled === next.rewindDisabled &&
    prev.rewindDisabledReason === next.rewindDisabledReason &&
    prev.branchDisabled === next.branchDisabled &&
    prev.branchDisabledReason === next.branchDisabledReason &&
    prev.messageOrdinal === next.messageOrdinal &&
    prev.messageId === next.messageId &&
    prev.onBranch === next.onBranch &&
    prev.onEdit === next.onEdit &&
    prev.onUndo === next.onUndo &&
    prev.onBranchFromMessage === next.onBranchFromMessage &&
    prev.onEditFromMessage === next.onEditFromMessage &&
    prev.onUndoFromMessage === next.onUndoFromMessage
  );
}

// One chat row is one reference budget, shared by every Markdown instance
// inside it (its notices, quotes and body): the first REFERENCE_LINK_LIMIT
// references in document order are live, the rest plain text.
function ChatTurnRow(props: Props) {
  return (
    <ReferenceBudget>
      <ChatTurnImpl {...props} />
    </ReferenceBudget>
  );
}

export const ChatTurn = memo(ChatTurnRow, areChatTurnPropsEqual);

function ForkSigil({ className = "" }: { className?: string }) {
  return (
    <svg
      aria-hidden="true"
      className={className}
      xmlns="http://www.w3.org/2000/svg"
      fill="currentColor"
      viewBox="0 0 20 20"
    >
      <path d="M15.8 11.535c.367 0 .665.298.665.665v5a.665.665 0 0 1-.665.665h-5a.665.665 0 1 1 0-1.33h3.394l-3.565-3.564a.666.666 0 0 1 .942-.942l3.564 3.565V12.2c0-.367.298-.665.665-.665Zm0-9.4c.367 0 .665.298.665.665v5a.665.665 0 0 1-1.33 0V4.405l-5.128 5.128c-.323.324-.558.565-.842.74a2.668 2.668 0 0 1-.771.319c-.324.078-.662.073-1.12.073H1.93a.665.665 0 1 1 0-1.33h5.345c.52 0 .673-.005.809-.037.136-.033.266-.086.385-.16.12-.072.23-.177.598-.545l5.128-5.128H10.8a.665.665 0 0 1 0-1.33h5Z" />
    </svg>
  );
}

/** The words of an answer. While it is written the new ones fade in, and the last of them still do when it is done. */
function SegmentText({ streaming, id, began, children }: { streaming: boolean; id?: string; began?: number | null; children: ReactNode }) {
  const place = useRef<HTMLDivElement>(null);
  const fade = useRef<WordFade | null>(null);
  const fresh = useRef<boolean>();
  useLayoutEffect(() => {
    fresh.current ??= beginsNow(id, began);
    if (streaming && place.current) fade.current ??= new WordFade(place.current, fresh.current);
    fade.current?.set(streaming);
    if (!streaming && place.current) readyWords(place.current);
  }, [streaming]);
  useLayoutEffect(() => () => {
    fade.current?.stop();
    fade.current = null;
  }, []);
  return <div ref={place} className="lens-chat-assistant-bounds markdown-body lens-chat-segment-text">{children}</div>;
}

function StreamingAssistantText({
  components,
  content,
  unknownTagsAsText,
}: {
  components?: AssistantMarkdownComponents;
  content: string;
  unknownTagsAsText?: boolean;
}) {
  // Live rows render through the SAME markdown pipeline as committed turns,
  // so tables/lists/code paint while streaming. A table still snaps in only
  // once its |---| delimiter row arrives — that's markdown grammar (the
  // parser can't know pipes are a table until then), not a pipeline delay.
  return (
    <div className="streaming-markdown u-min-w-0">
      <AssistantMarkdown components={components} content={content} unknownTagsAsText={unknownTagsAsText} />
    </div>
  );
}

function UserBubble({
  plainBody,
  accessory,
  content,
  reply,
  segments,
  nexusAttachmentRefs,
  mediaRefs,
  timestamp,
  rewindDisabled,
  rewindDisabledReason,
  editDisabled,
  editDisabledReason,
  peerConversationCopy = false,
  deliveryStatus,
  deliveryReason,
  deliveryRecipient,
  outgoingStatus,
  outgoingWaiting,
  outgoingTier,
  onQuote,
  onCopy,
  onEdit,
  resendKey,
  onResend,
  onDismiss,
  retryInPlace = false,
}: {
  accessory?: ReactNode;
  plainBody?: ReactNode;
  content: string;
  reply?: ParsedChatReply | null;
  segments: readonly ChatMessageSegment[];
  nexusAttachmentRefs: readonly NexusAttachmentRef[];
  mediaRefs: ChatImageMediaRef[];
  timestamp?: number | null;
  rewindDisabled: boolean;
  rewindDisabledReason?: string;
  editDisabled?: boolean;
  editDisabledReason?: string;
  peerConversationCopy?: boolean;
  deliveryStatus?: "not_delivered";
  deliveryReason?: string;
  /** Who a Not delivered message did not reach, when known. */
  deliveryRecipient?: string;
  outgoingStatus?: "sending" | "sent" | "in_context" | "delivered" | "unconfirmed" | "failed";
  /** `peer`: held for an away remote machine; `harness_queued`: admitted into harness TUI queue. */
  outgoingWaiting?: "busy" | "compacting" | "harness_queued" | "peer";
  outgoingTier?: string;
  onQuote?: (event: MouseEvent<HTMLElement>) => void;
  onCopy?: () => Promise<void>;
  onEdit?: () => Promise<void>;
  resendKey?: string;
  onResend?: () => Promise<void>;
  onDismiss?: () => Promise<void>;
  retryInPlace?: boolean;
}) {
  const status = deliveryStatus ?? outgoingStatus;
  const peerWaiting = status === "sent" && outgoingWaiting === "peer";
  const waitingLabel = status === "sent" && outgoingWaiting === "compacting"
    ? "Compacting…"
    : status === "sent" && outgoingWaiting === "harness_queued"
      ? "Queued in harness"
    : status === "sent" && outgoingWaiting === "busy"
      ? "Waiting for agent…"
      : peerWaiting
        ? sentenceCase(deliveryReason || "Waiting for the remote machine")
        : undefined;
  const statusIsCheckmark = !waitingLabel && (status === "sent" || status === "in_context");
  const statusAriaLabel = waitingLabel
    ? undefined
    : status === "in_context"
      ? "In context"
      : status === "sent"
        ? (outgoingTier === "proxy" ? "Model received" : "Sent")
        : undefined;
  const stoppedAfterSend = status === "not_delivered"
    && (deliveryReason === "Interrupted before reply" || deliveryReason === "Cancelled before reply");
  const statusLabel = waitingLabel
    ? waitingLabel
    : status === "sending" ? "Sending…"
    : stoppedAfterSend ? deliveryReason
    : status === "not_delivered" && deliveryRecipient ? `Not delivered to ${deliveryRecipient}`
    : status === "not_delivered" || status === "failed" ? "Not delivered"
    : status === "unconfirmed" ? "Delivery unconfirmed"
    : status === "delivered" ? "Delivered"
    : status === "in_context" ? <DeliveryDoubleCheck />
    : "✓";
  const isUndeliveredStatus =
    status === "not_delivered" || status === "failed" || status === "unconfirmed";
  const undeliveredDate = isUndeliveredStatus ? formatPriorDayDateTime(timestamp) : null;
  const statusTooltip = deliveryReason
    ? humanErrorMessage(deliveryReason, "")
    : status === "in_context"
      ? `In context${outgoingTier ? ` · confirmed by ${outgoingTier}` : ""}`
      : outgoingTier
        ? `Confirmed by ${outgoingTier}`
        : status === "sent"
          ? "Sent"
          : undefined;
  const [resending, setResending] = useState(false);
  const [resendError, setResendError] = useState<string | null>(null);
  const handleResend = onResend
    ? async () => {
        if (resending) return;
        setResending(true);
        setResendError(null);
        try {
          await onResend();
        } catch (error) {
          setResendError(
            humanErrorMessage(error, "Could not resend message."),
          );
        } finally {
          setResending(false);
        }
      }
    : undefined;
  const bubble = (
    <div
      className="lens-chat-user-bubble"
      data-delivery-status={deliveryStatus}
    >
      <ChatMessageReplyHeader reply={reply} />
      <ChatMessageSegments
        segments={segments}
        renderText={(text, index) =>
          text ? (
            <div className="lens-chat-user-text">
              {plainBody && index === 0 && text === content ? plainBody : <ReferenceText text={text} />}
            </div>
          ) : null}
      />
      <NexusAttachmentCards attachments={nexusAttachmentRefs} />
      {mediaRefs.length > 0 ? <UserMediaGrid mediaRefs={mediaRefs} /> : null}
    </div>
  );
  return (
    <div
      className={`lens-chat-turn lens-chat-turn-user u-stack u-gap-1 ${
        peerConversationCopy ? "lens-chat-turn-peer-context" : ""
      }`}
      data-has-voice={accessory ? "true" : undefined}
    >
      <div className="lens-chat-user-column">
        {bubble}
        {status ? (
          <div
            className="lens-chat-user-delivery-status"
            data-delivery-status={status}
            role="status"
            aria-label={statusAriaLabel}
            title={statusTooltip}
          >
            <span className={statusIsCheckmark ? "lens-chat-user-delivery-check" : "lens-chat-user-delivery-label"}>
              <Swaps name={`${status}/${waitingLabel ?? ""}`} way="fades" at="end">{statusLabel}</Swaps>
              {undeliveredDate ? ` · ${undeliveredDate}` : ""}
              {!statusIsCheckmark && !peerWaiting && !stoppedAfterSend && deliveryReason ? ` · ${humanErrorMessage(deliveryReason, "")}` : ""}
            </span>
            {handleResend && resendKey ? (
              <RetryConfirmation
                attemptKey={resendKey}
                timestamp={timestamp}
                content={content}
                disabled={resending}
                onRetry={handleResend}
              >
                {(requestRetry) => (
                  <button
                    type="button"
                    className="lens-chat-user-resend-btn"
                    disabled={resending}
                    onClick={requestRetry}
                  >
                    {resending ? (retryInPlace ? "Retrying…" : "Resending…") : (retryInPlace ? "Retry" : "Resend")}
                  </button>
                )}
              </RetryConfirmation>
            ) : null}
            {onDismiss ? (
              <button
                type="button"
                className="lens-chat-user-resend-btn"
                disabled={resending}
                onClick={() => void onDismiss()}
              >
                Dismiss
              </button>
            ) : null}
          </div>
        ) : null}
        {resendError ? (
          <div className="lens-chat-user-delivery-error" role="alert">
            {resendError}
          </div>
        ) : null}
      </div>
      <div className="lens-chat-user-actions">
        <TurnActionRow
          accessory={accessory}
          timestamp={timestamp}
          disabled={rewindDisabled}
          disabledReason={rewindDisabledReason}
          editDisabled={editDisabled}
          editDisabledReason={editDisabledReason}
          onQuote={onQuote}
          onCopy={onCopy}
          onEdit={onEdit}
          align="end"
        />
      </div>
    </div>
  );
}

function UserMediaGrid({ mediaRefs }: { mediaRefs: ChatImageMediaRef[] }) {
  const openGallery = useChatImageGalleryOpener();
  return (
    <div className="lens-chat-user-media-grid" aria-label="Attached images">
      {mediaRefs.map((ref, index) => (
        <figure
          className="lens-chat-user-media-card"
          key={ref.id ?? ref.componentId ?? ref.src ?? ref.localPath ?? index}
        >
          <button
            aria-label={`Open attachment ${ref.label}`}
            className="lens-chat-user-media-open"
            onClick={(event) =>
              openGallery(
                event.currentTarget,
                (rowId) => mediaRefs.map((media, at) => mediaGalleryImage(rowId, media, at)),
                index,
              )}
            type="button"
          >
            <ChatImageThumbnail image={ref} />
          </button>
          <figcaption className="lens-chat-user-media-label">
            {ref.label}
          </figcaption>
        </figure>
      ))}
    </div>
  );
}

function TurnActionRow({
  accessory,
  align = "start",
  timestamp,
  disabled,
  disabledReason,
  branchDisabled,
  branchDisabledReason,
  editDisabled = false,
  editDisabledReason,
  onQuote,
  onBranch,
  onCopy,
  onEdit,
  onUndo,
}: {
  accessory?: ReactNode;
  align?: "start" | "end";
  timestamp?: number | null;
  disabled: boolean;
  disabledReason?: string;
  branchDisabled?: boolean;
  branchDisabledReason?: string;
  editDisabled?: boolean;
  editDisabledReason?: string;
  onQuote?: (event: MouseEvent<HTMLElement>) => void;
  onBranch?: () => Promise<void>;
  onCopy?: () => Promise<void>;
  onEdit?: () => Promise<void>;
  onUndo?: () => Promise<void>;
}) {
  const [busyAction, setBusyAction] = useState<"undo" | "branch" | "edit" | null>(
    null,
  );
  const [copied, setCopied] = useState(false);
  const phone = usePhoneLayout();
  const [moreFrom, setMoreFrom] = useState<Element | null>(null);
  const closeMore = () => setMoreFrom(null);
  usePhonePreview(moreFrom !== null, closeMore);
  const timestampLabel = formatMessageTimestamp(timestamp);
  const branchActionDisabled = branchDisabled ?? disabled;
  if (!accessory && !onQuote && !onBranch && !onCopy && !onEdit && !onUndo && !timestampLabel) return null;

  const run = async (
    action: "undo" | "branch" | "edit",
    fn?: () => Promise<void>,
  ) => {
    const actionDisabled =
      action === "branch"
        ? branchActionDisabled
        : action === "undo"
          ? disabled
          : editDisabled;
    if (!fn || actionDisabled || busyAction) return;
    setBusyAction(action);
    try {
      await fn();
    } finally {
      setBusyAction(null);
    }
  };
  const copy = async () => {
    if (!onCopy) return;
    await onCopy();
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1400);
  };

  if (phone) {
    // Three signs one uses, and the rest by name.
    const rest = [
      { label: "Edit message", icon: <Pencil />, action: "edit" as const, fn: onEdit, off: editDisabled, why: editDisabledReason },
      { label: "Undo this turn", icon: <Undo2 />, action: "undo" as const, fn: onUndo, off: disabled, why: disabledReason },
      { label: "Branch conversation from here", icon: <ForkSigil />, action: "branch" as const, fn: onBranch, off: branchActionDisabled, why: branchDisabledReason },
    ].filter(({ fn }) => fn);
    return (
      <div className="lens-chat-action-row u-row" data-align={align} data-has-voice={accessory ? "true" : undefined}>
        {onCopy && <TurnActionButton disabled={false} title={copied ? "Copied message" : "Copy message"} onClick={() => void copy()}>
          <CopySign copied={copied} className="lens-chat-action-icon" />
        </TurnActionButton>}
        {onQuote && <TurnActionButton ariaLabel="Quote message" disabled={false} title="Quote" onClick={onQuote}>
          <Quote className="lens-chat-action-icon" />
        </TurnActionButton>}
        {accessory}
        {(rest.length > 0 || timestampLabel) && <TurnActionButton ariaLabel="More for this message" disabled={busyAction !== null} title="More"
          onClick={(event) => setMoreFrom(event.currentTarget)}>
          {busyAction ? <Spinner className="lens-chat-action-icon lens-chat-spin" /> : <Ellipsis className="lens-chat-action-icon" />}
        </TurnActionButton>}
        {moreFrom && (
          <PhoneSheet label={timestampLabel ?? "Message"} quiet from={moreFrom} onClose={closeMore}>
            <div className="lens-phone-more">
              {rest.map(({ label, icon, action, fn, off, why }) => (
                <button type="button" key={label} className="lens-phone-tool" disabled={off} onClick={() => { closeMore(); void run(action, fn); }}>
                  {icon}<span>{label}{off && why && <small>{why}</small>}</span>
                </button>
              ))}
            </div>
          </PhoneSheet>
        )}
      </div>
    );
  }

  return (
    <div className="lens-chat-action-row u-row" data-align={align} data-has-voice={accessory ? "true" : undefined}>
      {onQuote && (
        <TurnActionButton
          ariaLabel="Quote message"
          disabled={false}
          title="Quote"
          onClick={onQuote}
        >
          <Quote className="lens-chat-action-icon" />
        </TurnActionButton>
      )}
      {onUndo && (
        <TurnActionButton
          ariaLabel="Undo this turn"
          disabled={disabled || busyAction !== null}
          title={
            disabled
              ? disabledReason ?? "Stop the running turn before undoing"
              : "Rewind to the state before this turn ran"
          }
          onClick={() => run("undo", onUndo)}
        >
          {busyAction === "undo" ? (
            <Spinner className="lens-chat-action-icon lens-chat-spin" />
          ) : (
            <Undo2 className="lens-chat-action-icon" />
          )}
        </TurnActionButton>
      )}
      {onEdit && (
        <TurnActionButton
          ariaLabel="Edit message"
          disabled={editDisabled || busyAction !== null}
          title={editDisabled
            ? editDisabledReason ?? "Stop the running turn before editing this message"
            : "Edit message"}
          onClick={() => run("edit", onEdit)}
        >
          {busyAction === "edit" ? (
            <Spinner className="lens-chat-action-icon lens-chat-spin" />
          ) : (
            <Pencil className="lens-chat-action-icon" />
          )}
        </TurnActionButton>
      )}
      {onBranch && (
        <TurnActionButton
          ariaLabel="Branch conversation from here"
          disabled={branchActionDisabled || busyAction !== null}
          title={
            branchActionDisabled
              ? branchDisabledReason ??
                "Stop the running turn before branching this conversation"
              : "Branch conversation from here"
          }
          onClick={() => run("branch", onBranch)}
        >
          {busyAction === "branch" ? (
            <Spinner className="lens-chat-action-icon lens-chat-spin" />
          ) : (
            <ForkSigil className="lens-chat-action-icon" />
          )}
        </TurnActionButton>
      )}
      {onCopy && (
        <TurnActionButton
          disabled={false}
          title={copied ? "Copied message" : "Copy message"}
          onClick={() => {
            void copy();
          }}
        >
          <CopySign copied={copied} className="lens-chat-action-icon" />
        </TurnActionButton>
      )}
      {accessory}
      {timestampLabel && (
        <span className="lens-chat-timestamp">
          {timestampLabel}
        </span>
      )}
    </div>
  );
}

function sentenceCase(text: string): string {
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : text;
}

const messageTimestampFormatter = new Intl.DateTimeFormat(undefined, {
  hour: "numeric",
  minute: "2-digit",
});

const priorDayTimestampFormatter = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

const priorYearTimestampFormatter = new Intl.DateTimeFormat(undefined, {
  year: "numeric",
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

function formatPriorDayDateTime(timestamp?: number | null): string | null {
  if (
    typeof timestamp !== "number" ||
    !Number.isFinite(timestamp) ||
    timestamp <= 1e12
  ) {
    return null;
  }
  const date = new Date(timestamp);
  const now = new Date();
  if (
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  ) {
    return null;
  }
  return date.getFullYear() !== now.getFullYear()
    ? priorYearTimestampFormatter.format(date)
    : priorDayTimestampFormatter.format(date);
}

function formatMessageTimestamp(timestamp?: number | null): string | null {
  if (
    typeof timestamp !== "number" ||
    !Number.isFinite(timestamp) ||
    timestamp <= 0
  ) {
    return null;
  }
  return formatPriorDayDateTime(timestamp) ?? messageTimestampFormatter.format(new Date(timestamp));
}

function TurnActionButton({
  ariaLabel,
  children,
  disabled,
  onClick,
  title,
}: {
  ariaLabel?: string;
  children: ReactNode;
  disabled: boolean;
  onClick: (event: MouseEvent<HTMLButtonElement>) => void;
  title: string;
}) {
  return (
    <IconButton
      type="button"
      onClick={onClick}
      disabled={disabled}
      variant="ghost"
      size="icon-xs"
      className="lens-chat-action-button"
      title={title}
      aria-label={ariaLabel ?? title}
    >
      {children}
    </IconButton>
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
