import { useMemo, useRef, useState } from "react";
import { Minus } from "lucide-react";
import { IconButton } from "@/ui/design/primitives";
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
  streaming = false,
  reasoningDurationMs = null,
}: {
  content: string;
  layoutWidth?: number;
  streaming?: boolean;
  reasoningDurationMs?: number | null;
}) {
  // Closed by default — reasoning is a receipt, not the content. Collapsed
  // it's a bare text line: a shimmering "Thinking" while live, then
  // "Thought for Xs" with the ≈token cost (chars/4) — clickable to expand.
  const [expanded, setExpanded] = useState(false);

  // Live duration: time from this row's first delta to its latest delta.
  // Re-renders where the content is unchanged (the text lane streaming
  // below this row) must NOT advance the clock — reasoning already ended.
  const startedAtRef = useRef(Date.now());
  const lastGrowthAtRef = useRef(Date.now());
  const prevLengthRef = useRef(content.length);
  if (content.length !== prevLengthRef.current) {
    prevLengthRef.current = content.length;
    lastGrowthAtRef.current = Date.now();
  }
  const durationMs =
    reasoningDurationMs ??
    (streaming ? lastGrowthAtRef.current - startedAtRef.current : null);

  const tokenEstimate = Math.max(1, Math.round(content.length / 4));
  const stats = `~${tokenEstimate.toLocaleString()} tokens${
    durationMs != null ? ` · ${formatReasoningDuration(durationMs)}` : ""
  }`;

  if (!expanded) {
    const label = streaming
      ? "Thinking"
      : durationMs != null
        ? `Thought for ${formatReasoningDuration(durationMs)}`
        : "Thought";
    return (
      <div
        className="lens-chat-turn lens-chat-turn-provider-reasoning lens-render-turn"
        data-align="start"
      >
        <button
          type="button"
          className="lens-render-reasoning-line u-row"
          data-shimmer={streaming ? "true" : "false"}
          onClick={() => setExpanded(true)}
          title="Show model reasoning"
        >
          <span className="lens-render-reasoning-word">{label}</span>
          {!streaming ? (
            <span className="lens-render-reasoning-line-hint">
              ~{tokenEstimate.toLocaleString()} tokens
            </span>
          ) : null}
        </button>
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
            <ReasoningGlyph pulse={streaming} />
            <span>Model reasoning</span>
          </div>
          <span className="lens-render-reasoning-count">{stats}</span>
          <IconButton
            type="button"
            variant="ghost"
            size="icon-xs"
            className="lens-render-min-btn"
            data-tone="sky"
            onClick={() => setExpanded(false)}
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

function formatReasoningDuration(ms: number): string {
  if (ms < 1000) return "<1s";
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}m ${seconds}s`;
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
