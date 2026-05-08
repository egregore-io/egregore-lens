import { memo, useState, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeHighlight from "rehype-highlight";
import { PretextMarkdown } from "@/components/PretextMarkdown";
import { GitFork, Loader2, Undo2 } from "lucide-react";

// User turns render as right-aligned filled bubbles; assistant turns
// render as plain markdown-shaped text on the left. Memoized so streamed
// tokens don't force every prior turn to re-render.

interface Props {
  role: string;
  content: string;
  // True for the live token-streamed assistant row. Adds a blinking
  // caret on the trailing edge so the user can see the agent typing.
  streaming?: boolean;
  panelDragging?: boolean;
  rewindDisabled?: boolean;
  onBranch?: () => Promise<void>;
  onUndo?: () => Promise<void>;
}

function ChatTurnImpl({
  role,
  content,
  streaming,
  panelDragging: _panelDragging,
  rewindDisabled = false,
  onBranch,
  onUndo,
}: Props) {
  const branchAction = streaming ? undefined : onBranch;
  const undoAction = streaming ? undefined : onUndo;
  if (role === "user") {
    return (
      <UserBubble
        content={content}
        rewindDisabled={rewindDisabled}
        onBranch={branchAction}
        onUndo={undoAction}
      />
    );
  }
  return (
    <div className="lens-chat-turn lens-chat-turn-assistant group flex w-full min-w-0 flex-col gap-1">
      <div className="lens-chat-assistant-bounds markdown-body w-full min-w-0 text-sm leading-relaxed">
        {streaming ? (
          <StreamingAssistantText content={content} />
        ) : (
          <PretextMarkdown markdown={content} />
        )}
      </div>
      <TurnActionRow
        disabled={rewindDisabled}
        onBranch={branchAction}
        onUndo={undoAction}
      />
    </div>
  );
}

export const ChatTurn = memo(ChatTurnImpl);

function StreamingAssistantText({ content }: { content: string }) {
  return (
    <div className="streaming-markdown min-w-0">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[rehypeHighlight]}
      >
        {content}
      </ReactMarkdown>
      <span
        aria-hidden
        className="ml-0.5 inline-block h-3 w-1.5 -translate-y-px animate-pulse bg-foreground/70 align-middle"
      />
    </div>
  );
}

function UserBubble({
  content,
  rewindDisabled,
  onBranch,
  onUndo,
}: {
  content: string;
  rewindDisabled: boolean;
  onBranch?: () => Promise<void>;
  onUndo?: () => Promise<void>;
}) {
  return (
    <div className="lens-chat-turn lens-chat-turn-user group flex w-full min-w-0 flex-col items-end gap-1">
      <div className="min-w-0 w-fit max-w-[min(85%,42rem)] rounded-2xl bg-secondary px-4 py-2 text-sm leading-relaxed whitespace-pre-wrap break-words">
        {content}
      </div>
      <TurnActionRow
        disabled={rewindDisabled}
        onBranch={onBranch}
        onUndo={onUndo}
        align="end"
      />
    </div>
  );
}

function TurnActionRow({
  align = "start",
  disabled,
  onBranch,
  onUndo,
}: {
  align?: "start" | "end";
  disabled: boolean;
  onBranch?: () => Promise<void>;
  onUndo?: () => Promise<void>;
}) {
  const [busyAction, setBusyAction] = useState<"undo" | "branch" | null>(null);
  if (!onBranch && !onUndo) return null;

  const run = async (action: "undo" | "branch", fn?: () => Promise<void>) => {
    if (!fn || disabled || busyAction) return;
    setBusyAction(action);
    try {
      await fn();
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <div
      className={`flex h-6 items-center gap-1 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100 ${
        align === "end" ? "justify-end" : "justify-start"
      }`}
    >
      <TurnActionButton
        disabled={disabled || busyAction !== null || !onUndo}
        title={
          disabled
            ? "Stop the running turn before selecting an undo point"
            : "Select undo point"
        }
        onClick={() => run("undo", onUndo)}
      >
        {busyAction === "undo" ? (
          <Loader2 className="size-3 animate-spin" />
        ) : (
          <Undo2 className="size-3" />
        )}
      </TurnActionButton>
      <TurnActionButton
        disabled={disabled || busyAction !== null || !onBranch}
        title={
          disabled
            ? "Stop the running turn before branching this conversation"
            : "Branch conversation from here"
        }
        onClick={() => run("branch", onBranch)}
      >
        {busyAction === "branch" ? (
          <Loader2 className="size-3 animate-spin" />
        ) : (
          <GitFork className="size-3 rotate-90" />
        )}
      </TurnActionButton>
    </div>
  );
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
      className="flex size-6 items-center justify-center rounded-md hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-30"
      title={title}
      aria-label={title}
    >
      {children}
    </button>
  );
}
