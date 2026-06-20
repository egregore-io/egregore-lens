import {
  useCallback,
  useEffect,
  useState,
  type ReactNode,
} from "react";
import { Check, Copy, X } from "lucide-react";
import {
  Button,
  IconButton,
} from "@/ui/design/primitives";
import type { SessionDetailsResult } from "@/ports";
import { useSessionChromePort } from "@/stores/session/sessionChrome";
import type { OverlayRenderProps } from "@/ui/workbench/overlays/overlayRegistry";

export function SessionDetailsModal({ overlayRef, close }: OverlayRenderProps<"session-details">) {
  const { activeSessionMeta, getSessionDetails } = useSessionChromePort();
  const sessionId = overlayRef.sessionId;
  const sessionDirectory = sessionId
    ? `~/.local/share/egregore-lens/sessions/${sessionId}`
    : "No active session";

  const fallbackSessionMeta = activeSessionMeta
    ? ({ ...activeSessionMeta } as Record<string, unknown>)
    : null;

  const [sessionDetails, setSessionDetails] =
    useState<SessionDetailsResult | null>(
      fallbackSessionMeta
        ? {
            session_id: sessionId,
            directory: sessionId ? sessionDirectory : null,
            exists: false,
            meta: fallbackSessionMeta,
          }
        : null,
    );
  const [copiedSessionId, setCopiedSessionId] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setSessionDetails(
      fallbackSessionMeta
        ? {
            session_id: sessionId,
            directory: sessionId ? sessionDirectory : null,
            exists: false,
            meta: fallbackSessionMeta,
          }
        : null,
    );
    getSessionDetails(sessionId)
      .then((details) => {
        if (!cancelled) {
          setSessionDetails({
            ...details,
            meta:
              details.meta && Object.keys(details.meta).length > 0
                ? details.meta
                : fallbackSessionMeta,
          });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setSessionDetails({
            session_id: sessionId,
            directory: sessionId ? sessionDirectory : null,
            exists: false,
            meta: fallbackSessionMeta,
          });
        }
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  const displayedSessionMeta =
    sessionDetails?.meta && Object.keys(sessionDetails.meta).length > 0
      ? sessionDetails.meta
      : fallbackSessionMeta;

  const copySessionId = useCallback(() => {
    if (!sessionId) return;
    void copyTextToClipboard(sessionId).then(() => {
      setCopiedSessionId(true);
      window.setTimeout(() => setCopiedSessionId(false), 1400);
    });
  }, [sessionId]);

  const displayedSessionId = sessionDetails?.session_id ?? sessionId;
  const displayedDirectory = sessionDetails?.directory ?? sessionDirectory;
  const rawRequestsMetaPath =
    sessionDetails?.raw_requests_path ??
    stringFromSessionMeta(displayedSessionMeta, "raw_requests_path") ??
    stringFromSessionMeta(displayedSessionMeta, "provider_requests_path");

  const visibleSessionMetaEntries = displayedSessionMeta
    ? Object.entries(displayedSessionMeta)
        .filter(([key]) => !isHiddenSessionDetailMetaKey(key))
        .sort(([left], [right]) => left.localeCompare(right))
    : [];

  return (
    <div
      aria-labelledby="session-details-title"
      aria-modal="true"
      className="lens-modal-overlay lens-header-session-overlay"
      role="dialog"
      onMouseDown={close}
    >
      <div
        className="lens-modal-panel lens-header-session-panel"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="u-row u-shrink-0 u-gap-3 lens-header-session-head">
          <h2 id="session-details-title" className="lens-header-session-title">
            Session details
          </h2>
          <IconButton
            type="button"
            aria-label="Close details"
            variant="ghost"
            size="icon-sm"
            className="lens-header-session-icon-button"
            onClick={close}
          >
            <X className="lens-shell-glyph-md" />
          </IconButton>
        </div>

        <div className="lens-header-session-summary u-shrink-0">
          <SessionDetailRow
            label="Session ID"
            value={displayedSessionId ?? "No active session"}
            action={
              displayedSessionId ? (
                <IconButton
                  type="button"
                  aria-label="Copy session ID"
                  title="Copy session ID"
                  variant="outline"
                  size="icon-sm"
                  className="lens-header-session-icon-button lens-header-session-copy u-shrink-0"
                  onClick={copySessionId}
                >
                  {copiedSessionId ? (
                    <Check className="lens-shell-glyph-sm" />
                  ) : (
                    <Copy className="lens-shell-glyph-sm" />
                  )}
                </IconButton>
              ) : null
            }
          />
          <SessionDetailRow label="Directory" value={displayedDirectory} />
          <SessionDetailRow
            label="AI outbound requests"
            value={formatSessionMetaValue(
              displayedSessionMeta?.outbound_ai_request_count ?? 0,
            )}
          />
          <SessionDetailRow
            label="Provider method calls"
            value={formatSessionMetaValue(
              displayedSessionMeta?.provider_request_count ?? 0,
            )}
          />
          <SessionDetailRow
            label="Raw request rows"
            value={sessionDetails?.raw_request_count == null ? "-" : String(sessionDetails.raw_request_count)}
          />
          {rawRequestsMetaPath ? (
            <SessionDetailRow
              label="Raw requests"
              value={rawRequestsMetaPath}
            />
          ) : null}
        </div>

        <div className="lens-header-session-meta u-min-h-0 u-flex-1">
          {visibleSessionMetaEntries.length > 0 ? (
            <div className="lens-header-session-rows">
              {visibleSessionMetaEntries.map(([key, value]) => (
                <SessionDetailRow key={key} label={key} value={value} />
              ))}
            </div>
          ) : (
            <div className="lens-header-session-empty">
              No session meta found.
            </div>
          )}
        </div>

        <div className="lens-header-session-footer u-shrink-0">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="lens-header-session-close"
            onClick={close}
          >
            Close
          </Button>
        </div>
      </div>
    </div>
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
    <div className="lens-header-session-row">
      <div className="lens-header-session-label u-min-w-0">{label}</div>
      <div className="lens-header-session-value-row">
        <div className="u-min-w-0 u-flex-1">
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
      <details className="lens-header-session-json">
        <summary className="lens-header-session-json-summary">
          {parsed.summary}
        </summary>
        <pre className="lens-header-session-json-body">
          {parsed.text}
        </pre>
      </details>
    );
  }

  return (
    <div className="lens-header-session-value u-min-w-0">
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
