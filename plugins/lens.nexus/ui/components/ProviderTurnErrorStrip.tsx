import { WorkWord } from "@/ui/design/motion/WorkWord";
import { useState } from "react";
import { RetryConfirmation } from "@/ui/features/chat/RetryConfirmation";
import { AlertTriangle, RotateCcw, X } from "lucide-react";
import { Button, IconButton } from "@/ui/design/primitives";
import type { NexusProviderTurnFailure } from "../sessionStreamStore";

export interface ProviderTurnErrorStripProps {
  failure: NexusProviderTurnFailure | null | undefined;
  input: { attemptKey: string; timestamp: number | null; content: string } | null;
  onRetry: () => Promise<void> | void;
  onDismiss: () => void;
}

/**
 * Surfaces a mid-stream or retry-exhausted provider turn failure with the exact
 * reason and a working Retry action so a dropped provider turn never stops
 * silently.
 */
export function ProviderTurnErrorStrip({
  failure,
  input,
  onRetry,
  onDismiss,
}: ProviderTurnErrorStripProps) {
  const [retrying, setRetrying] = useState(false);
  const [retryError, setRetryError] = useState<string | null>(null);

  if (!failure) return null;

  const detail = failure.requeued
    ? `${failure.reason} · queued to re-deliver automatically on recovery`
    : failure.reason;

  const handleRetry = async () => {
    if (retrying) return;
    setRetrying(true);
    setRetryError(null);
    try {
      await onRetry();
    } catch (err) {
      setRetryError(err instanceof Error ? err.message : String(err));
    } finally {
      setRetrying(false);
    }
  };

  return (
    <div
      role="alert"
      data-provider-turn-failure="true"
      data-mid-stream={failure.midStream ? "true" : "false"}
      data-requeued={failure.requeued ? "true" : "false"}
      className="lens-composer-auxbar-row lens-provider-turn-error-strip"
      style={{
        display: "flex",
        alignItems: "center",
        gap: "8px",
        padding: "6px 10px",
        fontSize: "12px",
        borderTop: "1px solid var(--border-subtle, rgba(255,255,255,0.08))",
      }}
    >
      <AlertTriangle size={14} aria-hidden="true" style={{ flexShrink: 0 }} />
      <span style={{ flex: 1, minWidth: 0 }}>
        <strong>Turn failed:</strong> {detail}
        {retryError ? ` (Retry failed: ${retryError})` : ""}
      </span>
      {input ? (
        <RetryConfirmation
          attemptKey={input.attemptKey}
          timestamp={input.timestamp}
          content={input.content}
          disabled={retrying}
          onRetry={handleRetry}
        >
          {(requestRetry) => (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={retrying}
              onClick={requestRetry}
              aria-label="Retry failed turn"
            >
              <RotateCcw size={12} aria-hidden="true" />
              <WorkWord busy={retrying} failed={retryError} words={["Retry", "Retrying…"]} />
            </Button>
          )}
        </RetryConfirmation>
      ) : (
        <Button type="button" variant="ghost" size="xs" disabled aria-label="Retry failed turn"
          title="The original message could not be identified.">
          Retry
        </Button>
      )}
      <IconButton
        type="button"
        variant="ghost"
        size="icon-xs"
        disabled={retrying}
        onClick={onDismiss}
        aria-label="Dismiss turn failure"
        title="Dismiss"
      >
        <X size={12} aria-hidden="true" />
      </IconButton>
    </div>
  );
}
