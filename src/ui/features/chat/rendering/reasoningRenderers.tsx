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
      <div
        className="lens-chat-turn lens-chat-turn-provider-reasoning lens-render-turn"
        data-align="start"
      >
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="lens-render-pill"
          data-tone="sky"
          onClick={() => setMinimized(false)}
          title="Show model reasoning"
        >
          <ReasoningGlyph />
          <span className="lens-render-pill-label">Model reasoning</span>
          <span className="lens-render-pill-hint">{charCount} chars</span>
          <ChevronRight className="lens-render-icon-xs" />
        </Button>
      </div>
    );
  }

  return (
    <div
      className="lens-chat-turn lens-chat-turn-provider-reasoning lens-render-turn"
      data-align="start"
    >
      <div className="lens-render-reasoning-bubble">
        <div className="lens-render-reasoning-head u-row u-gap-2">
          <div className="u-row u-flex-1 u-gap-2">
            <ReasoningGlyph />
            <span>Model reasoning</span>
          </div>
          <span className="lens-render-reasoning-count">
            {charCount} chars
          </span>
          <IconButton
            type="button"
            variant="ghost"
            size="icon-xs"
            className="lens-render-min-btn"
            data-tone="sky"
            onClick={() => setMinimized(true)}
            title="Minimize model reasoning"
          >
            <Minus className="lens-render-icon-sm" />
          </IconButton>
        </div>
        <div className="markdown-body u-min-w-0 lens-render-md" data-tone="sky">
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
    <div
      className="lens-chat-turn lens-chat-turn-provider-reasoning-opaque lens-render-turn"
      data-align="start"
    >
      <div className="lens-render-pill" data-tone="sky-soft">
        <ReasoningGlyph pulse />
        <span className="lens-render-pill-label">{phrase}</span>
        <span className="lens-render-pill-hint">encrypted</span>
      </div>
    </div>
  );
}

function ReasoningGlyph({ pulse = false }: { pulse?: boolean }) {
  return (
    <span
      className="lens-render-reasoning-glyph"
      data-pulse={pulse ? "true" : "false"}
    >
      <span className="lens-render-reasoning-dot" />
    </span>
  );
}
