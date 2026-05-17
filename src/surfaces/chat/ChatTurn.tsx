import { memo, useState, type ReactNode } from "react";
import { Check, Copy, Loader2, Pencil, Undo2 } from "lucide-react";
import type { ChatRenderKind, ChatXmlKind } from "@/lib/types";
import {
  isSpecialChatRenderKind,
  resolveChatRenderRoute,
} from "./rendering/chatRenderRegistry";
import { OverseerIngressTurn, WorkerContextCopyTurn } from "./rendering/peerRenderers";
import {
  AssistantMarkdown,
  InternalThoughtTurn,
  decodeXmlEntities,
  parseInternalThought,
  parseIntrospectiveThought,
} from "./rendering/xmlRenderers";

// User turns render as right-aligned filled bubbles; assistant turns
// render as plain markdown-shaped text on the left. Memoized so streamed
// tokens don't force every prior turn to re-render.
interface Props {
  role: string;
  content: string;
  timestamp?: number | null;
  auxiliarySurface?: string | null;
  renderKind?: ChatRenderKind | null;
  xmlKind?: ChatXmlKind | null;
  layoutWidth?: number;
  // True for the live token-streamed assistant row. Used to suppress
  // turn actions while the text is still changing.
  streaming?: boolean;
  panelDragging?: boolean;
  rewindDisabled?: boolean;
  onBranch?: () => Promise<void>;
  onEdit?: () => Promise<void>;
  onUndo?: () => Promise<void>;
}

function ChatTurnImpl({
  role,
  content,
  timestamp,
  auxiliarySurface,
  renderKind,
  xmlKind,
  layoutWidth,
  streaming,
  panelDragging: _panelDragging,
  rewindDisabled = false,
  onBranch,
  onEdit,
  onUndo,
}: Props) {
  const branchAction = streaming ? undefined : onBranch;
  const editAction = streaming ? undefined : onEdit;
  const undoAction = streaming ? undefined : onUndo;
  const route = resolveChatRenderRoute({
    role,
    content,
    auxiliarySurface,
    renderKind,
    xmlKind,
  });
  if (route.renderKind === "worker_context_copy") {
    return (
      <WorkerContextCopyTurn
        role={role}
        content={content}
        layoutWidth={layoutWidth}
      />
    );
  }
  const internalThought =
    route.renderKind === "internal_thought" ? parseInternalThought(content) : null;
  if (internalThought) {
    return (
      <InternalThoughtTurn
        collapsedCount={internalThought.collapsedCount}
        layoutWidth={layoutWidth}
        thoughts={internalThought.thoughts}
        notice={internalThought.notice}
      />
    );
  }
  const introspectiveThought =
    route.renderKind === "peer_ingress" || route.renderKind === "peer_thought"
      ? parseIntrospectiveThought(content)
      : null;
  if (introspectiveThought) {
    if (route.renderKind === "peer_ingress") {
      return (
        <OverseerIngressTurn
          layoutWidth={layoutWidth}
          thoughts={[decodeXmlEntities(content.trim())]}
        />
      );
    }
    return (
      <InternalThoughtTurn
        collapsedCount={introspectiveThought.collapsedCount}
        collapseThoughtBodies
        layoutWidth={layoutWidth}
        thoughts={introspectiveThought.thoughts}
        notice={introspectiveThought.notice}
        title="Overseer thought"
        tagName="introspective-thoughts"
      />
    );
  }
  if (isSpecialChatRenderKind(route.renderKind)) {
    return (
      <div className="lens-chat-turn lens-chat-turn-unknown-xml group flex w-full min-w-0 justify-center">
        <div className="max-w-[min(76%,46rem)] rounded-xl border border-white/15 bg-white/[0.04] px-4 py-3 text-sm leading-6 text-foreground/85">
          <AssistantMarkdown content={content} layoutWidth={layoutWidth} />
        </div>
      </div>
    );
  }
  if (role === "user") {
    return (
      <UserBubble
        content={content}
        timestamp={timestamp}
        rewindDisabled={rewindDisabled}
        onCopy={() => copyTextToClipboard(content)}
        onEdit={editAction}
      />
    );
  }
  return (
    <div className="lens-chat-turn lens-chat-turn-assistant group flex w-full min-w-0 flex-col gap-1">
      <div className="lens-chat-assistant-bounds markdown-body w-full min-w-0 leading-relaxed">
	        {streaming ? (
	          <StreamingAssistantText content={content} />
	        ) : (
	          <AssistantMarkdown content={content} layoutWidth={layoutWidth} />
	        )}
      </div>
      <TurnActionRow
        timestamp={timestamp}
        disabled={rewindDisabled}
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

function StreamingAssistantText({ content }: { content: string }) {
  return (
    <div className="streaming-markdown min-w-0 whitespace-pre-wrap break-words">
      {content}
    </div>
  );
}

function UserBubble({
  content,
  timestamp,
  rewindDisabled,
  onCopy,
  onEdit,
}: {
  content: string;
  timestamp?: number | null;
  rewindDisabled: boolean;
  onCopy?: () => Promise<void>;
  onEdit?: () => Promise<void>;
}) {
  return (
    <div className="lens-chat-turn lens-chat-turn-user group flex w-full min-w-0 flex-col items-end gap-1">
      <div className="lens-chat-user-bubble min-w-0 w-fit max-w-[min(85%,42rem)] rounded-2xl bg-secondary px-4 py-2 leading-relaxed whitespace-pre-wrap break-words">
        {content}
      </div>
      <div className="pr-2">
        <TurnActionRow
          timestamp={timestamp}
          disabled={rewindDisabled}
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
  onBranch,
  onCopy,
  onEdit,
  onUndo,
}: {
  align?: "start" | "end";
  timestamp?: number | null;
  disabled: boolean;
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
  if (!onBranch && !onCopy && !onEdit && !onUndo && !timestampLabel) return null;

  const run = async (
    action: "undo" | "branch" | "edit",
    fn?: () => Promise<void>,
  ) => {
    if (!fn || disabled || busyAction) return;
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
    <div
      className={`lens-chat-action-row flex items-center text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100 ${
        align === "end" ? "justify-end" : "justify-start"
      }`}
    >
      {onUndo && (
        <TurnActionButton
          disabled={disabled || busyAction !== null}
          title={
            disabled
              ? "Stop the running turn before selecting an undo point"
              : "Select undo point"
          }
          onClick={() => run("undo", onUndo)}
        >
          {busyAction === "undo" ? (
            <Loader2 className="lens-chat-action-icon animate-spin" />
          ) : (
            <Undo2 className="lens-chat-action-icon" />
          )}
        </TurnActionButton>
      )}
      {onEdit && (
        <TurnActionButton
          disabled={disabled || busyAction !== null}
          title={
            disabled
              ? "Stop the running turn before editing this message"
              : "Edit message in a new branch"
          }
          onClick={() => run("edit", onEdit)}
        >
          {busyAction === "edit" ? (
            <Loader2 className="lens-chat-action-icon animate-spin" />
          ) : (
            <Pencil className="lens-chat-action-icon" />
          )}
        </TurnActionButton>
      )}
      {onBranch && (
        <TurnActionButton
          disabled={disabled || busyAction !== null}
          title={
            disabled
              ? "Stop the running turn before branching this conversation"
              : "Branch conversation from here"
          }
          onClick={() => run("branch", onBranch)}
        >
          {busyAction === "branch" ? (
            <Loader2 className="lens-chat-action-icon animate-spin" />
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
        <span className="ml-1 px-1 text-[11px] leading-6 text-muted-foreground/80">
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
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="lens-chat-action-button flex items-center justify-center hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-30"
      title={title}
      aria-label={title}
    >
      {children}
    </button>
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
