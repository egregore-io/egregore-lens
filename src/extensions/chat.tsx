import { useState, type ReactNode } from "react";
import { History } from "lucide-react";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { ComposerInput } from "@/features/chat/composer/ComposerInput";
import type { RestoredMessage } from "@/lib/ipc";
import { cn } from "@/lib/utils";

export type ExtensionAssistantMessage = RestoredMessage;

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
  const historyProps = { [historyAttribute]: true };

  return (
    <>
      <div className="flex items-center gap-1.5 rounded-[22px] border border-border/70 bg-card/95 px-3 shadow-2xl ring-1 ring-black/35">
        <Popover
          open={historyOpen}
          onOpenChange={(open) => {
            setHistoryOpen(open);
            if (open) void onRefreshHistory?.();
          }}
        >
          <PopoverTrigger asChild>
            <button
              type="button"
              {...historyProps}
              className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
              title="Assistant history"
              aria-label="Assistant history"
            >
              <History className="size-3.5" />
            </button>
          </PopoverTrigger>
          <PopoverContent
            align="start"
            side="top"
            sideOffset={10}
            {...historyProps}
            className="w-[32rem] border-border bg-card p-0 shadow-2xl"
          >
            <ExtensionAssistantHistory
              messages={messages}
              renderMessageContent={renderMessageContent}
              sessionId={sessionId}
            />
          </PopoverContent>
        </Popover>
        <ComposerInput
          autoFocus
          disabled={disabled}
          placeholder={placeholder}
          slim
          submitLabel={submitLabel}
          onSubmit={onSubmit}
        />
      </div>
      {error ? (
        <div className="mx-4 mt-2 rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-200">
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
    <div className="max-h-[28rem] overflow-hidden rounded-md">
      <div className="border-b border-border/70 px-3 py-2">
        <div className="text-sm font-semibold">Assistant history</div>
        <div className="truncate text-xs text-muted-foreground">
          {sessionId ? `Session ${sessionId.slice(0, 8)}` : "No assistant session yet"}
        </div>
      </div>
      <div className="max-h-80 space-y-2 overflow-auto p-3">
        {visibleMessages.length === 0 ? (
          <div className="rounded-md border border-dashed border-border/70 px-3 py-8 text-center text-sm text-muted-foreground">
            No assistant history yet.
          </div>
        ) : (
          visibleMessages.map((message) => (
            <div
              key={message.id}
              className={cn(
                "rounded-md border border-border/70 px-3 py-2",
                message.role === "user" ? "bg-[#111]" : "bg-[#1d1d1d]",
              )}
            >
              <div className="mb-1 flex items-center gap-2 text-xs text-muted-foreground">
                <span className="font-medium text-foreground">
                  {message.role === "user" ? "You" : "Assistant"}
                </span>
                <span className="ml-auto">{formatExtensionMessageTime(message.timestamp)}</span>
              </div>
              <div className="whitespace-pre-wrap text-sm leading-5">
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
