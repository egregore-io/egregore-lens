import { useMemo, useState } from "react";
import { ChevronRight, Minus } from "lucide-react";
import {
  Button,
  IconButton,
} from "@/ui/design/primitives";
import { AssistantMarkdown } from "./xmlRenderers";

import { PRODUCT_NAME } from "@/lib/branding";

const OPAQUE_REASONING_COPY = [
  `${PRODUCT_NAME} is thinking`,
  `${PRODUCT_NAME} is deep in thought`,
  `${PRODUCT_NAME} is working through it`,
  `${PRODUCT_NAME} is holding an encrypted thought`,
];

export function ProviderReasoningTurn({
  content,
  layoutWidth,
}: {
  content: string;
  layoutWidth?: number;
}) {
  const [minimized, setMinimized] = useState(content.length > 900);
  const charCount = content.length.toLocaleString();

  if (minimized) {
    return (
      <div className="lens-chat-turn lens-chat-turn-provider-reasoning flex w-full min-w-0 justify-start">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="inline-flex h-8 max-w-full items-center gap-2 rounded-full border border-sky-400/25 bg-sky-400/5 px-3 text-xs text-sky-100 shadow-sm transition hover:border-sky-300/60"
          onClick={() => setMinimized(false)}
          title="Show model reasoning"
        >
          <ReasoningGlyph />
          <span className="font-medium">Model reasoning</span>
          <span className="text-muted-foreground">{charCount} chars</span>
          <ChevronRight className="size-3 shrink-0" />
        </Button>
      </div>
    );
  }

  return (
    <div className="lens-chat-turn lens-chat-turn-provider-reasoning group flex w-full min-w-0 justify-start">
      <div className="max-w-[min(82%,50rem)] rounded-2xl border border-sky-400/25 bg-sky-400/[0.07] px-4 py-3 text-sm leading-6 text-sky-50 shadow-[0_0_24px_rgba(14,165,233,0.10)]">
        <div className="mb-3 flex items-center gap-2 text-xs font-semibold text-sky-200">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <ReasoningGlyph />
            <span>Model reasoning</span>
          </div>
          <span className="font-mono text-[10px] font-normal text-sky-100/55">
            {charCount} chars
          </span>
          <IconButton
            type="button"
            variant="ghost"
            size="icon-xs"
            className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition hover:bg-sky-400/10 hover:text-sky-100"
            onClick={() => setMinimized(true)}
            title="Minimize model reasoning"
          >
            <Minus className="size-3.5" />
          </IconButton>
        </div>
        <div className="markdown-body min-w-0 text-sky-50/95">
          <AssistantMarkdown content={content} layoutWidth={layoutWidth} />
        </div>
      </div>
    </div>
  );
}

export function OpaqueProviderReasoningTurn(_props: {
  content: string;
  layoutWidth?: number;
  role: string;
}) {
  const phrase = useMemo(
    () => OPAQUE_REASONING_COPY[Math.floor(Math.random() * OPAQUE_REASONING_COPY.length)],
    [],
  );
  return (
    <div className="lens-chat-turn lens-chat-turn-provider-reasoning-opaque flex w-full min-w-0 justify-start">
      <div className="inline-flex h-8 max-w-full items-center gap-2 rounded-full border border-sky-400/20 bg-sky-400/[0.04] px-3 text-xs text-sky-100 shadow-sm">
        <ReasoningGlyph pulse />
        <span className="font-medium">{phrase}</span>
        <span className="text-muted-foreground">encrypted</span>
      </div>
    </div>
  );
}

function ReasoningGlyph({ pulse = false }: { pulse?: boolean }) {
  return (
    <span
      className={`inline-flex size-5 shrink-0 items-center justify-center rounded-full border border-sky-400/30 bg-sky-400/10 ${
        pulse ? "animate-pulse" : ""
      }`}
    >
      <span className="size-1.5 rounded-full bg-sky-200" />
    </span>
  );
}
