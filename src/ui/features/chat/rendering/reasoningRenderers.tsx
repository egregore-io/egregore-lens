import { ChatMessageItem } from "../rows/ChatMessageItem";
import { useMemo, useRef, useState } from "react";
import {
  AssistantMarkdown,
  isPositivelySettledMarkdown,
} from "./xmlRenderers";
import { formatDuration } from "@/ui/design/utils/duration";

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
  metadata,
  streaming = false,
  reasoningDurationMs = null,
}: {
  content: string;
  layoutWidth?: number;
  metadata?: Record<string, unknown>;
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

  const label = streaming
    ? "Thinking"
    : durationMs != null
      ? `Thought for ${formatDuration(durationMs, {
          inputUnit: "milliseconds",
          subSecondLabel: "<1s",
          underMinute: "seconds",
        })}`
      : "Thought";
  const line = (
    <button
      type="button"
      className="lens-render-reasoning-line u-row"
      data-shimmer={streaming ? "true" : "false"}
      onClick={() => setExpanded(!expanded)}
      title={expanded ? "Hide model reasoning" : "Show model reasoning"}
    >
      <span className="lens-render-reasoning-word">{label}</span>
      {!streaming ? (
        <span className="lens-render-reasoning-line-hint">
          ~{tokenEstimate.toLocaleString()} tokens
        </span>
      ) : null}
    </button>
  );

  return (
    <ChatMessageItem
      layout="bubble-start"
      className="lens-chat-turn lens-chat-turn-provider-reasoning lens-render-turn"
    >
      <div className="u-stack u-min-w-0 lens-render-reasoning-open">
        {line}
        {/* Expanded body is plain muted prose — no bubble, no tint. The
            same line collapses it again. */}
        {expanded ? (
          <div className="markdown-body u-min-w-0 lens-render-md lens-render-reasoning-muted">
            <AssistantMarkdown
              content={content}
              layoutWidth={layoutWidth}
              mode={
                !streaming && isPositivelySettledMarkdown(metadata)
                  ? "static"
                  : undefined
              }
              parseIncompleteMarkdown={
                streaming || !isPositivelySettledMarkdown(metadata)
              }
            />
          </div>
        ) : null}
      </div>
    </ChatMessageItem>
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
    <ChatMessageItem
      layout="bubble-start"
      className="lens-chat-turn lens-chat-turn-provider-reasoning-opaque lens-render-turn"
    >
      <div className="lens-render-pill" data-tone="sky-soft">
        <ReasoningGlyph pulse />
        <span className="lens-render-pill-label">{phrase}</span>
        <span className="lens-render-pill-hint">encrypted</span>
      </div>
    </ChatMessageItem>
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
