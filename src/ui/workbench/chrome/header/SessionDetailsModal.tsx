import {
  useCallback,
  useEffect,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { Check, Copy, X } from "lucide-react";
import {
  Button,
  IconButton,
} from "@/ui/design/primitives";

export type SessionDetailsModalProps = {
  open: boolean;
  onClose: () => void;
  sessionId: string | null;
  sessionDirectory: string;
  sessionMeta: Record<string, unknown> | null;
  rawRequestCount: number | null;
  rawRequestsPath: string | null;
};

export function SessionDetailsModal({
  open,
  onClose,
  sessionId,
  sessionDirectory,
  sessionMeta,
  rawRequestCount,
  rawRequestsPath,
}: SessionDetailsModalProps) {
  const [copiedSessionId, setCopiedSessionId] = useState(false);

  useEffect(() => {
    if (!open) setCopiedSessionId(false);
  }, [open]);

  const copySessionId = useCallback(() => {
    if (!sessionId) return;
    void copyTextToClipboard(sessionId).then(() => {
      setCopiedSessionId(true);
      window.setTimeout(() => setCopiedSessionId(false), 1400);
    });
  }, [sessionId]);

  useEffect(() => {
    if (!open) return;

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") onClose();
    }

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose, open]);

  if (!open || typeof document === "undefined") return null;

  const visibleSessionMetaEntries = sessionMeta
    ? Object.entries(sessionMeta)
        .filter(([key]) => !isHiddenSessionDetailMetaKey(key))
        .sort(([left], [right]) => left.localeCompare(right))
    : [];
  const rawRequestsMetaPath =
    rawRequestsPath ??
    stringFromSessionMeta(sessionMeta, "raw_requests_path") ??
    stringFromSessionMeta(sessionMeta, "provider_requests_path");

  return createPortal(
    <div
      aria-labelledby="session-details-title"
      aria-modal="true"
      className="lens-modal-overlay fixed inset-0 z-[100] flex items-center justify-center px-4"
      role="dialog"
      onMouseDown={onClose}
    >
      <div
        className="lens-modal-panel flex max-h-[82vh] w-full max-w-2xl flex-col border border-border bg-popover p-4 text-sm text-popover-foreground"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="flex shrink-0 items-center justify-between gap-3">
          <h2 id="session-details-title" className="font-medium">
            Session details
          </h2>
          <IconButton
            type="button"
            aria-label="Close details"
            variant="ghost"
            size="icon-sm"
            className="flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
            onClick={onClose}
          >
            <X className="size-4" />
          </IconButton>
        </div>

        <div className="mt-4 max-h-[38vh] shrink-0 overflow-auto rounded-md border border-border">
          <SessionDetailRow
            label="Session ID"
            value={sessionId ?? "No active session"}
            action={
              sessionId ? (
                <IconButton
                  type="button"
                  aria-label="Copy session ID"
                  title="Copy session ID"
                  variant="outline"
                  size="icon-sm"
                  className="flex size-7 shrink-0 items-center justify-center rounded-md border border-border/80 text-muted-foreground hover:bg-accent hover:text-foreground"
                  onClick={copySessionId}
                >
                  {copiedSessionId ? (
                    <Check className="size-3.5" />
                  ) : (
                    <Copy className="size-3.5" />
                  )}
                </IconButton>
              ) : null
            }
          />
          <SessionDetailRow label="Directory" value={sessionDirectory} />
          <SessionDetailRow
            label="AI outbound requests"
            value={formatSessionMetaValue(
              sessionMeta?.outbound_ai_request_count ?? 0,
            )}
          />
          <SessionDetailRow
            label="Provider method calls"
            value={formatSessionMetaValue(
              sessionMeta?.provider_request_count ?? 0,
            )}
          />
          <SessionDetailRow
            label="Raw request rows"
            value={rawRequestCount == null ? "-" : String(rawRequestCount)}
          />
          {rawRequestsMetaPath ? (
            <SessionDetailRow
              label="Raw requests"
              value={rawRequestsMetaPath}
            />
          ) : null}
        </div>

        <div className="mt-3 min-h-0 flex-1 overflow-auto rounded-md border border-border">
          {visibleSessionMetaEntries.length > 0 ? (
            <div className="divide-y divide-border">
              {visibleSessionMetaEntries.map(([key, value]) => (
                <SessionDetailRow key={key} label={key} value={value} />
              ))}
            </div>
          ) : (
            <div className="px-3 py-3 text-muted-foreground">
              No session meta found.
            </div>
          )}
        </div>

        <div className="mt-4 flex shrink-0 justify-end">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="rounded-md border border-border px-3 py-1.5 text-sm hover:bg-accent hover:text-foreground"
            onClick={onClose}
          >
            Close
          </Button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

function SessionDetailRow({
  label,
  value,
  action,
}: {
  label: string;
  value: unknown;
  action?: ReactNode;
}) {
  return (
    <div className="grid gap-1 px-3 py-2 sm:grid-cols-[9rem_minmax(0,1fr)] sm:gap-3">
      <div className="min-w-0 break-all text-muted-foreground">{label}</div>
      <div className="flex min-w-0 items-start gap-2">
        <div className="min-w-0 flex-1">
          <SessionDetailValue value={value} />
        </div>
        {action}
      </div>
    </div>
  );
}

function SessionDetailValue({ value }: { value: unknown }) {
  const parsed = parseCollapsibleJsonValue(value);
  if (parsed.collapsible) {
    return (
      <details className="min-w-0 rounded border border-border/70 bg-background/40">
        <summary className="cursor-pointer select-none px-2 py-1 font-mono text-xs text-muted-foreground hover:text-foreground">
          {parsed.summary}
        </summary>
        <pre className="max-h-80 overflow-auto border-t border-border/70 px-2 py-1.5 font-mono text-xs text-foreground">
          {parsed.text}
        </pre>
      </details>
    );
  }

  return (
    <div className="min-w-0 select-all whitespace-pre-wrap break-all font-mono text-xs text-foreground">
      {formatSessionMetaValue(value)}
    </div>
  );
}

function parseCollapsibleJsonValue(value: unknown): {
  collapsible: boolean;
  summary: string;
  text: string;
} {
  let parsed = value;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) {
      return { collapsible: false, summary: "", text: "" };
    }
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return { collapsible: false, summary: "", text: "" };
    }
  }

  if (Array.isArray(parsed)) {
    return {
      collapsible: true,
      summary: `Array (${parsed.length})`,
      text: JSON.stringify(parsed, null, 2),
    };
  }

  if (parsed != null && typeof parsed === "object") {
    const keys = Object.keys(parsed as Record<string, unknown>);
    return {
      collapsible: true,
      summary: `Object (${keys.length} ${keys.length === 1 ? "key" : "keys"})`,
      text: JSON.stringify(parsed, null, 2),
    };
  }

  return { collapsible: false, summary: "", text: "" };
}

function formatSessionMetaValue(value: unknown): string {
  if (value == null) return "null";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

async function copyTextToClipboard(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }

  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "true");
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.select();
  document.execCommand("copy");
  textarea.remove();
}

function stringFromSessionMeta(
  meta: Record<string, unknown> | null,
  key: string,
): string | null {
  const value = meta?.[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function isHiddenSessionDetailMetaKey(key: string): boolean {
  const normalized = key.toLowerCase();
  return (
    normalized === "instructions" ||
    normalized.endsWith("_instructions") ||
    normalized === "profile_snapshot" ||
    normalized === "profiles_snapshot"
  );
}
