import { memo } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeHighlight from "rehype-highlight";

// User turns render as right-aligned filled bubbles; assistant turns
// render as plain markdown-shaped text on the left. Memoized so streamed
// tokens don't force every prior turn to re-render.

interface Props {
  role: string;
  content: string;
  // True for the live token-streamed assistant row. Adds a blinking
  // caret on the trailing edge so the user can see the agent typing.
  streaming?: boolean;
}

function ChatTurnImpl({ role, content, streaming }: Props) {
  if (role === "user") {
    return (
      <div className="flex justify-end">
        <div className="max-w-[85%] whitespace-pre-wrap rounded-2xl bg-secondary px-4 py-2 text-sm leading-relaxed">
          {content}
        </div>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-1">
      <div className="markdown-body text-sm leading-relaxed">
        <ReactMarkdown
          remarkPlugins={[remarkGfm]}
          rehypePlugins={[rehypeHighlight]}
        >
          {content}
        </ReactMarkdown>
        {streaming && (
          <span
            aria-hidden
            className="ml-0.5 inline-block h-3 w-1.5 -translate-y-px animate-pulse bg-foreground/70 align-middle"
          />
        )}
      </div>
    </div>
  );
}

export const ChatTurn = memo(ChatTurnImpl);
