import "./extensions.css";
import { useState, type ReactNode } from "react";
import { ArrowUp, History } from "lucide-react";
import {
  IconButton,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Textarea,
} from "@/ui/design/primitives";
import type { ExtensionAssistantMessage } from "@/ports";

export interface ExtensionAssistantComposerProps {
  disabled?: boolean;
  error?: string | null;
  historyAttribute?: string;
  messages: ExtensionAssistantMessage[];
  onRefreshHistory?: () => void | Promise<void>;
  onSubmit: (text: string) => void | Promise<void>;
  placeholder?: string;
  renderMessageContent?: (message: ExtensionAssistantMessage) => ReactNode;
  sessionId?: string | null;
  submitLabel?: string;
}

export function ExtensionAssistantComposer({
  disabled = false,
  error = null,
  historyAttribute = "data-extension-assistant-history",
  messages,
  onRefreshHistory,
  onSubmit,
  placeholder = "Ask assistant...",
  renderMessageContent,
  sessionId = null,
  submitLabel = "Send",
}: ExtensionAssistantComposerProps) {
  const [historyOpen, setHistoryOpen] = useState(false);
  const [draft, setDraft] = useState("");
  const historyProps = { [historyAttribute]: true };
  const submit = async () => {
    const text = draft.trim();
    if (!text || disabled) return;
    setDraft("");
    await onSubmit(text);
  };

  return (
    <>
      <div className="lens-ext-composer">
        <Popover
          open={historyOpen}
          onOpenChange={(open) => {
            setHistoryOpen(open);
            if (open) void onRefreshHistory?.();
          }}
        >
          <PopoverTrigger asChild>
            <IconButton
              type="button"
              {...historyProps}
              variant="ghost"
              size="icon-sm"
              className="lens-ext-composer-history-btn"
              title="Assistant history"
              aria-label="Assistant history"
            >
              <History className="lens-board-rail-heading-glyph" style={{ width: 14, height: 14 }} />
            </IconButton>
          </PopoverTrigger>
          <PopoverContent
            align="start"
            side="top"
            sideOffset={10}
            {...historyProps}
            className="lens-ext-history-popover"
          >
            <ExtensionAssistantHistory
              messages={messages}
              renderMessageContent={renderMessageContent}
              sessionId={sessionId}
            />
          </PopoverContent>
        </Popover>
        <Textarea
          autoFocus
          disabled={disabled}
          rows={1}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.shiftKey) return;
            event.preventDefault();
            void submit();
          }}
          placeholder={placeholder}
          className="lens-ext-composer-textarea"
        />
        <IconButton
          type="button"
          title={submitLabel}
          aria-label={submitLabel}
          disabled={disabled || !draft.trim()}
          variant="primary"
          size="icon-sm"
          onClick={() => void submit()}
          className="lens-ext-composer-submit-btn"
        >
          <ArrowUp className="lens-board-rail-heading-glyph" style={{ width: 14, height: 14 }} />
        </IconButton>
      </div>
      {error ? (
        <div className="lens-ext-composer-error">
          {error}
        </div>
      ) : null}
    </>
  );
}

export function ExtensionAssistantHistory({
  messages,
  renderMessageContent,
  sessionId,
}: {
  messages: ExtensionAssistantMessage[];
  renderMessageContent?: (message: ExtensionAssistantMessage) => ReactNode;
  sessionId?: string | null;
}) {
  const visibleMessages = messages.filter((message) => {
    const content = message.content?.trim();
    return content && (message.role === "user" || message.role === "assistant");
  });

  return (
    <div className="lens-ext-history-wrap">
      <div className="lens-ext-history-header">
        <div className="lens-ext-history-title">Assistant history</div>
        <div className="lens-ext-history-session">
          {sessionId ? `Session ${sessionId.slice(0, 8)}` : "No assistant session yet"}
        </div>
      </div>
      <div className="lens-ext-history-list">
        {visibleMessages.length === 0 ? (
          <div className="lens-ext-history-empty">
            No assistant history yet.
          </div>
        ) : (
          visibleMessages.map((message) => (
            <div
              key={message.id}
              className="lens-ext-history-message"
              data-role={message.role}
            >
              <div className="lens-ext-history-message-meta">
                <span className="lens-ext-history-message-role">
                  {message.role === "user" ? "You" : "Assistant"}
                </span>
                <span className="lens-ext-history-message-time">{formatExtensionMessageTime(message.timestamp)}</span>
              </div>
              <div className="lens-ext-history-message-body">
                {renderMessageContent?.(message) ?? message.content.trim()}
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
}

function formatExtensionMessageTime(timestamp: number) {
  if (!timestamp) return "";
  return new Date(timestamp).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}
