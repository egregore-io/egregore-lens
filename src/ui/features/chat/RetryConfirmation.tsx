import { useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ConfirmDialog } from "@/ui/design/patterns/frames";
import { useOptionalChatIdentity } from "./chatContractContext";

type RetryProps = {
  attemptKey: string;
  timestamp?: number | null;
  content: string;
  disabled: boolean;
  onRetry: () => void;
  children: (requestRetry: () => void) => ReactNode;
};

export function RetryConfirmation({ attemptKey, ...props }: RetryProps) {
  const identity = useOptionalChatIdentity();
  // A different attempt or source visit must never inherit an open dialog.
  return (
    <RetryAttempt
      key={JSON.stringify([
        identity?.chatId, identity?.agentId, identity?.sessionId, identity?.sourceKey,
        attemptKey, props.timestamp, props.content,
      ])}
      {...props}
      onRetry={() => {
        if (props.disabled) return;
        if (identity?.sourceKeyNow && identity.sourceKeyNow() !== identity.sourceKey) return;
        props.onRetry();
      }}
    />
  );
}

function RetryAttempt({
  timestamp, content, disabled, onRetry, children,
}: Omit<RetryProps, "attemptKey">) {
  const [confirmation, setConfirmation] = useState<string | null>(null);
  const requestRetry = () => {
    if (disabled) return;
    // Check at click time. Older adapters sometimes supplied an ordinal
    // instead of a wall-clock time. Future dates are also untrusted.
    const now = Date.now();
    const dated = typeof timestamp === "number" && Number.isFinite(timestamp) &&
      timestamp > 1e12 && timestamp <= now;
    if (dated && now - timestamp <= 10 * 60_000) {
      onRetry();
      return;
    }
    const date = dated ? new Date(timestamp).toLocaleString() : "Date unknown";
    setConfirmation(`${date} — ${content || "Message with attachments"}`);
  };
  return (
    <>
      {children(requestRetry)}
      {confirmation !== null && createPortal(
        <ConfirmDialog
          open
          destructive
          title="Send this message again?"
          description={confirmation}
          confirmLabel="Send again"
          onCancel={() => setConfirmation(null)}
          onConfirm={() => {
            setConfirmation(null);
            onRetry();
          }}
        />,
        document.body,
      )}
    </>
  );
}
