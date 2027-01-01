import "./extensions.css";
import { useRef, useState, type ReactNode } from "react";
import { ArrowUp, History } from "lucide-react";
import {
  IconButton,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Textarea,
} from "@/ui/design/primitives";
import { shouldSubmitComposerKey } from "@/ui/design/utils/composerKeys";
import type { ExtensionAssistantMessage } from "@/ports";
import type { ChatContract } from "@/ui/workbench/contracts";
import { captureIntoEmpty, surfaceUserActionError, useCommentVoice } from "@/ui/extensions/host";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";

export interface ExtensionAssistantComposerProps {
  chat?: ChatContract | null;
  disabled?: boolean;
  error?: string | null;
  historyAttribute?: string;
  messages?: ExtensionAssistantMessage[];
  onRefreshHistory?: () => void | Promise<void>;
  onSubmit?: (text: string) => void | Promise<void>;
  placeholder?: string;
  renderMessageContent?: (message: ExtensionAssistantMessage) => ReactNode;
  sessionId?: string | null;
  submitLabel?: string;
}

export function ExtensionAssistantComposer({
  chat = null,
  disabled = false,
  error = null,
  historyAttribute = "data-extension-assistant-history",
  messages,
  onRefreshHistory,
  onSubmit,
  placeholder,
  renderMessageContent,
  sessionId,
  submitLabel = "Send",
}: ExtensionAssistantComposerProps) {
  const [historyOpen, setHistoryOpen] = useState(false);
  const [draft, setDraft] = useState("");
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const field = useRef<HTMLTextAreaElement>(null);
  const [heard, setHeard] = useState("");
  const phone = usePhoneLayout();
  const Voice = useCommentVoice();
  const submitInFlightRef = useRef(false);
  const [submitting, setSubmitting] = useState(false);
  const historyProps = { [historyAttribute]: true };
  const resolvedMessages =
    messages ?? extensionMessagesFromChatContract(chat) ?? [];
  const resolvedSessionId = sessionId ?? chat?.core.identity.sessionId ?? null;
  const resolvedDisabled =
    disabled ||
    Boolean(chat?.core.composer.readonly) ||
    (chat ? !chat.core.lifecycle.ready : false);
  const resolvedError = error ?? chat?.core.lifecycle.bootError ?? null;
  const resolvedPlaceholder =
    placeholder ?? chat?.core.composer.placeholder ?? "Ask assistant...";
  const submit = async () => {
    const submittedDraft = draftRef.current;
    const text = submittedDraft.trim();
    if (!text || resolvedDisabled || submitInFlightRef.current) return;
    submitInFlightRef.current = true;
    setSubmitting(true);
    try {
      if (onSubmit) {
        await onSubmit(text);
      } else {
        await chat?.core.composer.submit({
          mode: chat.core.composer.mode,
          text,
        });
      }
      setDraft((current) => (current === submittedDraft ? "" : current));
    } catch (submitError) {
      surfaceUserActionError(submitError, {
        action: "extension.composer.submit",
        area: "extension-assistant",
        message: "Could not send assistant prompt.",
      });
    } finally {
      submitInFlightRef.current = false;
      setSubmitting(false);
    }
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
              messages={resolvedMessages}
              renderMessageContent={renderMessageContent}
              sessionId={resolvedSessionId}
            />
          </PopoverContent>
        </Popover>
        <Textarea
          ref={field}
          autoFocus
          disabled={resolvedDisabled}
          rows={1}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (!shouldSubmitComposerKey(event, "enter")) return;
            event.preventDefault();
            void submit();
          }}
          placeholder={heard || resolvedPlaceholder}
          className="lens-ext-composer-textarea"
        />
        {phone && Voice && !draft && !resolvedDisabled ? <Voice fallback={<></>} capture={captureIntoEmpty(() => field.current, setHeard, setDraft)} /> : null}
        <IconButton
          type="button"
          title={submitLabel}
          aria-label={submitLabel}
          disabled={resolvedDisabled || submitting || !draft.trim()}
          variant="primary"
          size="icon-sm"
          onClick={() => void submit()}
          className="lens-ext-composer-submit-btn"
        >
          <ArrowUp className="lens-board-rail-heading-glyph" style={{ width: 14, height: 14 }} />
        </IconButton>
      </div>
      {resolvedError ? (
        <div className="lens-ext-composer-error">
          {resolvedError}
        </div>
      ) : null}
    </>
  );
}

function extensionMessagesFromChatContract(
  chat: ChatContract | null,
): ExtensionAssistantMessage[] | null {
  if (!chat) return null;
  return chat.core.transcript.messages
    .flatMap((message): ExtensionAssistantMessage[] => {
      if (message.role !== "user" && message.role !== "assistant") return [];
      return [
        {
          id: message.id,
          role: message.role,
          content: message.content,
          timestamp: message.timestamp,
        },
      ];
    });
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
