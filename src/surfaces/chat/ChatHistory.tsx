import { useEffect, useLayoutEffect, useRef } from "react";
import { ScrollArea } from "@/components/ui/scroll-area";
import { useWorkspace } from "@/workspace/WorkspaceProvider";
import { ChatTurn } from "./ChatTurn";
import { ToolCallRow } from "./ToolCallRow";

// Scrollable chat transcript. Sticks to the bottom only when the user
// is already at (or near) the bottom — if they scrolled up to read,
// don't yank the viewport back down on every streamed token.
//
// Uses the shared shadcn/Radix ScrollArea. Its ref is forwarded to the
// viewport so stick-to-bottom can still read/write scrollTop directly.

export function ChatHistory({ compact = false }: { compact?: boolean }) {
  const { stream, streaming, inFlight, bootError, ready } = useWorkspace();
  const hasItems = stream.length > 0;
  const inner = compact
    ? "mx-auto flex min-h-full max-w-3xl flex-col gap-4 px-4 py-4"
    : "mx-auto flex min-h-full max-w-3xl flex-col gap-6 px-6 py-8";

  const scrollRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);

  // Detect whether the user is pinned to the bottom; flip `stickRef`
  // accordingly so manual scroll-up disables auto-stick.
  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const threshold = 64;
    stickRef.current =
      el.scrollHeight - el.scrollTop - el.clientHeight < threshold;
  };

  // Pin to bottom on every content change as long as the user hasn't
  // scrolled up. useLayoutEffect avoids a flash of intermediate scroll
  // position between paint frames.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || !stickRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [stream, streaming, inFlight]);

  // First mount: snap to the bottom of any restored history.
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, []);

  return (
    <ScrollArea ref={scrollRef} onScroll={onScroll} className="min-h-0 flex-1">
      <div className={inner}>
        {bootError && (
          <div className="rounded-md border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive">
            {bootError}
          </div>
        )}
        {!bootError && !hasItems && !inFlight && (
          <EmptyState booting={!ready} />
        )}
        {stream.map((item) =>
          item.kind === "tool_call" ? (
            <ToolCallRow key={item.id} chip={item} />
          ) : (
            <ChatTurn key={item.id} role={item.role} content={item.content} />
          ),
        )}
        {streaming && (
          <ChatTurn role="assistant" content={streaming} streaming />
        )}
        {inFlight && !streaming && <ThinkingDots />}
      </div>
    </ScrollArea>
  );
}

function EmptyState({ booting }: { booting: boolean }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-2 py-24 text-center">
      <span className="text-[10px] uppercase tracking-[0.2em] text-muted-foreground">
        New conversation
      </span>
      <p className="text-base text-foreground">
        {booting ? "Booting agent…" : "Send a message to begin."}
      </p>
    </div>
  );
}

// Pre-token thinking indicator. Shows once a turn is in flight but
// nothing has streamed yet — covers the gap between user submit and the
// first token (model latency, tool execution, etc.). Hides as soon as
// `streaming` has content; the streaming row's caret takes over.
function ThinkingDots() {
  return (
    <div className="flex items-center gap-1 text-muted-foreground" aria-label="thinking">
      <Dot delay="0ms" />
      <Dot delay="150ms" />
      <Dot delay="300ms" />
    </div>
  );
}

function Dot({ delay }: { delay: string }) {
  return (
    <span
      className="size-1.5 animate-bounce rounded-full bg-current"
      style={{ animationDelay: delay }}
    />
  );
}
