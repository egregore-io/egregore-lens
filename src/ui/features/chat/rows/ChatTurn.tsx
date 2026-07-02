import { memo, useState, type ReactNode } from "react";
import { Check, Copy, Loader2, Pencil, Undo2 } from "lucide-react";
import { IconButton } from "@/ui/design/primitives";
import type { ChatKind, ChatRenderKind, ChatXmlKind } from "@/lib/types";
import {
  getSpecialChatRowRenderer,
  resolveChatRenderRoute,
} from "../rendering/chatRenderRegistry";
import {
  AssistantMarkdown,
  type AssistantMarkdownComponents,
} from "../rendering/xmlRenderers";
import "./rows.css";

// User turns render as right-aligned filled bubbles; assistant turns
// render as plain markdown-shaped text on the left. Memoized so streamed
// tokens don't force every prior turn to re-render.
interface Props {
  role: string;
  content: string;
  timestamp?: number | null;
  auxiliarySurface?: string | null;
  chatKind?: ChatKind | null;
  renderKind?: ChatRenderKind | null;
  xmlKind?: ChatXmlKind | null;
  layoutWidth?: number;
  // True for the live token-streamed assistant row. Used to suppress
  // turn actions while the text is still changing.
  streaming?: boolean;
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
  onBranch?: () => Promise<void>;
  onEdit?: () => Promise<void>;
  onUndo?: () => Promise<void>;
}

function ChatTurnImpl({
  role,
  content,
  timestamp,
  auxiliarySurface,
  chatKind,
  renderKind,
  xmlKind,
  layoutWidth,
  streaming,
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
  onBranch,
  onEdit,
  onUndo,
}: Props) {
  const branchAction = streaming ? undefined : onBranch;
  const editAction = streaming ? undefined : onEdit;
  const undoAction = streaming ? undefined : onUndo;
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
  const renderedContent = assistantMarkdownTransform
    ? assistantMarkdownTransform(content)
    : content;
  if (SpecialRenderer) {
    return (
      <SpecialRenderer
        role={role}
        content={content}
        layoutWidth={layoutWidth}
        streaming={streaming}
        reasoningDurationMs={reasoningDurationMs}
      />
    );
  }
  if (role === "user") {
    return (
      <UserBubble
        content={content}
        timestamp={timestamp}
        peerConversationCopy={isPeerConversationCopy}
        rewindDisabled={rewindDisabled}
        rewindDisabledReason={rewindDisabledReason}
        onCopy={() => copyTextToClipboard(content)}
        onEdit={editAction}
      />
    );
  }
  return (
    <div
      className={`lens-chat-turn lens-chat-turn-assistant u-stack u-gap-1 ${
        isPeerConversationCopy ? "lens-chat-turn-peer-context" : ""
      }`}
      data-terminal-status={terminalStatus ?? undefined}
    >
      <div className="lens-chat-assistant-bounds markdown-body">
	        {streaming ? (
	          <StreamingAssistantText
              components={assistantMarkdownComponents}
              content={renderedContent}
            />
	        ) : (
	          <AssistantMarkdown
              components={assistantMarkdownComponents}
              content={renderedContent}
              layoutWidth={layoutWidth}
            />
	        )}
      </div>
      {terminalStatus === "error" ? (
        <div
          className="lens-chat-assistant-status"
          data-status="error"
          title={terminalError ?? undefined}
        >
          Response incomplete
        </div>
      ) : null}
      <TurnActionRow
        timestamp={timestamp}
        disabled={rewindDisabled}
        disabledReason={rewindDisabledReason}
        branchDisabled={branchDisabled}
        branchDisabledReason={branchDisabledReason}
        onCopy={() => copyTextToClipboard(content)}
        onBranch={branchAction}
        onUndo={undoAction}
      />
    </div>
  );
}

export const ChatTurn = memo(ChatTurnImpl);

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

function StreamingAssistantText({
  components,
  content,
}: {
  components?: AssistantMarkdownComponents;
  content: string;
}) {
  // Live rows render through the SAME markdown pipeline as committed turns,
  // so tables/lists/code paint while streaming. A table still snaps in only
  // once its |---| delimiter row arrives — that's markdown grammar (the
  // parser can't know pipes are a table until then), not a pipeline delay.
  return (
    <div className="streaming-markdown u-min-w-0">
      <AssistantMarkdown components={components} content={content} />
    </div>
  );
}

function UserBubble({
  content,
  timestamp,
  rewindDisabled,
  rewindDisabledReason,
  peerConversationCopy = false,
  onCopy,
  onEdit,
}: {
  content: string;
  timestamp?: number | null;
  rewindDisabled: boolean;
  rewindDisabledReason?: string;
  peerConversationCopy?: boolean;
  onCopy?: () => Promise<void>;
  onEdit?: () => Promise<void>;
}) {
  return (
    <div
      className={`lens-chat-turn lens-chat-turn-user u-stack u-gap-1 ${
        peerConversationCopy ? "lens-chat-turn-peer-context" : ""
      }`}
    >
      <div className="lens-chat-user-bubble u-min-w-0">
        {content}
      </div>
      <div className="lens-chat-user-actions">
        <TurnActionRow
          timestamp={timestamp}
          disabled={rewindDisabled}
          disabledReason={rewindDisabledReason}
          onCopy={onCopy}
          onEdit={onEdit}
          align="end"
        />
      </div>
    </div>
  );
}

function TurnActionRow({
  align = "start",
  timestamp,
  disabled,
  disabledReason,
  branchDisabled,
  branchDisabledReason,
  onBranch,
  onCopy,
  onEdit,
  onUndo,
}: {
  align?: "start" | "end";
  timestamp?: number | null;
  disabled: boolean;
  disabledReason?: string;
  branchDisabled?: boolean;
  branchDisabledReason?: string;
  onBranch?: () => Promise<void>;
  onCopy?: () => Promise<void>;
  onEdit?: () => Promise<void>;
  onUndo?: () => Promise<void>;
}) {
  const [busyAction, setBusyAction] = useState<"undo" | "branch" | "edit" | null>(
    null,
  );
  const [copied, setCopied] = useState(false);
  const timestampLabel = formatMessageTimestamp(timestamp);
  const branchActionDisabled = branchDisabled ?? disabled;
  if (!onBranch && !onCopy && !onEdit && !onUndo && !timestampLabel) return null;

  const run = async (
    action: "undo" | "branch" | "edit",
    fn?: () => Promise<void>,
  ) => {
    const actionDisabled =
      action === "branch"
        ? branchActionDisabled
        : action === "undo"
          ? disabled
          : false;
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

  return (
    <div className="lens-chat-action-row u-row" data-align={align}>
      {onUndo && (
        <TurnActionButton
          disabled={disabled || busyAction !== null}
          title={
            disabled
              ? disabledReason ?? "Stop the running turn before undoing"
              : "Undo to the snapshot before this message"
          }
          onClick={() => run("undo", onUndo)}
        >
          {busyAction === "undo" ? (
            <Loader2 className="lens-chat-action-icon lens-chat-spin" />
          ) : (
            <Undo2 className="lens-chat-action-icon" />
          )}
        </TurnActionButton>
      )}
      {onEdit && (
        <TurnActionButton
          disabled={busyAction !== null}
          title="Edit message"
          onClick={() => run("edit", onEdit)}
        >
          {busyAction === "edit" ? (
            <Loader2 className="lens-chat-action-icon lens-chat-spin" />
          ) : (
            <Pencil className="lens-chat-action-icon" />
          )}
        </TurnActionButton>
      )}
      {onBranch && (
        <TurnActionButton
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
            <Loader2 className="lens-chat-action-icon lens-chat-spin" />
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
          {copied ? (
            <Check className="lens-chat-action-icon" />
          ) : (
            <Copy className="lens-chat-action-icon" />
          )}
        </TurnActionButton>
      )}
      {timestampLabel && (
        <span className="lens-chat-timestamp">
          {timestampLabel}
        </span>
      )}
    </div>
  );
}

function formatMessageTimestamp(timestamp?: number | null): string | null {
  if (
    typeof timestamp !== "number" ||
    !Number.isFinite(timestamp) ||
    timestamp <= 0
  ) {
    return null;
  }
  return new Intl.DateTimeFormat(undefined, {
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(timestamp));
}

function TurnActionButton({
  children,
  disabled,
  onClick,
  title,
}: {
  children: ReactNode;
  disabled: boolean;
  onClick: () => void;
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
      aria-label={title}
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
